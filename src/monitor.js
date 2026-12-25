import { appendFile } from "node:fs/promises";
import path from "node:path";
import { selectAccounts, dataDir, portalUrl } from "./config.js";
import {
  openCheckProfile,
  saveSession,
  debugScreenshot,
} from "./auth.js";
import {
  extractCoupons,
  CheckError,
  withVerificationCheck,
} from "./extraction.js";
import {
  saveSnapshot,
  saveBalance,
  recordFailure,
  queueSavedExpiryReminders,
  queueUnreadNotice,
  confirmedDiscount,
} from "./storage.js";
import { acquireLock } from "./lock.js";
import { flushNotifications } from "./notifications.js";
import { checkAndroid } from "./android.js";
import { saveFailure, markRecovered } from "./failures.js";

// The app showed something unexpected. Another popup-free start often reads normally, so these get one clean retry.
const screenCodes = ["LAYOUT_CHANGED", "APP_DECISION_REQUIRED", "UNVERIFIED_EMPTY_STATE", "DUPLICATE_COUPONS"];

export async function log(event, account, code, count, source) {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    event,
    account,
    code,
    count,
    source,
  });
  console.log(line);
  await appendFile(path.join(dataDir, "checks.log"), line + "\n", {
    mode: 0o600,
  });
}
export function safeCode(error) {
  if (error instanceof CheckError) return error.code;
  if (error.name === "TimeoutError") return "TIMEOUT";
  return "CHECK_FAILED";
}
export async function runChecks(db, id = "all", { scheduledDay, onProgress = () => {}, check = checkAndroid } = {}) {
  const selected = selectAccounts(id);
  const release = acquireLock(db);
  try {
    if (scheduledDay) {
      const last = db
        .prepare("SELECT value FROM metadata WHERE key='scheduled_day'")
        .get()?.value;
      if (last && last >= scheduledDay) return [];
      db.prepare(
        "INSERT INTO metadata VALUES('scheduled_day',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(scheduledDay);
    }
    const failures = new Map(selected.map((account) => [account.id, []]));
    const checkAccount = async (account, secondTry = false) => {
      const progress = (update) => onProgress(account.id, update);
      await log("check_started", account.id, undefined, undefined, account.source);
      let succeeded = false;
      const attempts = secondTry ? 1 : 3;
      for (let attempt = 0; attempt < attempts; attempt++) {
        let profile;
        let page;
        try {
          progress({ stage: "opening" });
          let coupons;
          if (account.source === "android") {
            coupons = await check(account.id, (balance) => saveBalance(db, account.id, balance), progress,
              { onFailure: (failure) => failures.get(account.id).push(saveFailure(db, account.id, failure)),
                confirmedDiscount: (coupon, amount) => confirmedDiscount(db, coupon, amount) });
          } else {
            profile = await openCheckProfile(account.id);
            page = profile.page;
            coupons = await withVerificationCheck(page, async () => {
              const response = await page.goto(portalUrl, {
                waitUntil: "domcontentloaded",
                timeout: 45000,
              });
              if (response && !response.ok())
                throw new CheckError("NETWORK_ERROR");
              progress({ stage: "coupons" });
              return extractCoupons(page);
            });
            await saveSession(profile.context, account.id);
          }
          progress({ stage: "saving" });
          const changes = saveSnapshot(db, account.id, coupons);
          await log("check_success", account.id, undefined, coupons.length, profile?.source || account.source);
          succeeded = true;
          markRecovered(db, failures.get(account.id));
          progress({ stage: "done", count: coupons.length });
          return {
            accountId: account.id,
            ok: true,
            count: coupons.length,
            changes: changes.length,
          };
        } catch (error) {
          const code = safeCode(error);
          const retryable = [
            "TIMEOUT",
            "ANDROID_UNAVAILABLE",
            "NETWORK_ERROR",
            "SITE_UNAVAILABLE",
            "CHECK_FAILED",
          ].includes(code);
          if (!secondTry && account.source === "android" && screenCodes.includes(code)) {
            await log("check_retry_planned", account.id, code, undefined, account.source);
            progress({ stage: "second_try" });
            return { accountId: account.id, ok: false, code, secondTry: true };
          }
          if (!retryable || attempt === attempts - 1) {
            if (page) await debugScreenshot(page, account.id);
            recordFailure(db, account.id, code);
            await log("check_failed", account.id, code, undefined, profile?.source || account.source);
            progress({ stage: "failed" });
            return { accountId: account.id, ok: false, code };
          }
        } finally {
          if (profile) {
            // A failed extraction can still renew or revoke the browser session.
            if (!succeeded)
              await saveSession(profile.context, account.id).catch(() => {});
            await profile.close().catch(() => {});
          }
        }
        progress({ stage: "retrying" });
        await new Promise((resolve) =>
          setTimeout(resolve, (attempt + 1) * 5000),
        );
      }
      throw new Error("CHECK_FAILED");
    };
    const results = [];
    let firstFailure;
    for (const account of selected) {
      try {
        results.push(await checkAccount(account));
      } catch (error) {
        firstFailure ??= { error };
      }
    }
    // The retry runs last: it starts the emulator and the app again, and returns to Home. It never signs in.
    for (const [index, result] of results.entries()) {
      if (!result.secondTry) continue;
      try {
        results[index] = await checkAccount(selected.find((account) => account.id === result.accountId), true);
      } catch (error) {
        firstFailure ??= { error };
      }
    }
    if (firstFailure) throw firstFailure.error;
    queueUnreadNotice(db, results);
    queueSavedExpiryReminders(db);
    await flushNotifications(db);
    return results;
  } finally {
    release();
  }
}
