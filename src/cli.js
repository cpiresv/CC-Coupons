import { openStore } from "./storage.js";
import { selectAccounts } from "./config.js";
import { authenticate, importChrome } from "./auth.js";
import { runChecks, safeCode } from "./monitor.js";
import { acquireLock } from "./lock.js";
import { authenticateAndroid, recordAndroidIdentities } from "./android.js";
import { CheckError } from "./extraction.js";

const [command, id = "all"] = process.argv.slice(2);
const db = openStore();
try {
  selectAccounts(id);
  if (command === "check") {
    const results = await runChecks(db, id);
    if (results.some((r) => !r.ok)) process.exitCode = 1;
  } else if (command === "android-identities") {
    const release = acquireLock(db);
    try { await recordAndroidIdentities(id, accountId => console.log(`Recording identity for ${accountId}.`)); }
    finally { release(); }
    console.log("Recorded the selected Continente account fingerprints.");
  } else if (["login", "import-chrome"].includes(command)) {
    if (command === "import-chrome" && id === "all")
      throw new Error("Import one account at a time");
    if (command === "import-chrome" && selectAccounts(id).some((a) => a.source === "android"))
      throw new CheckError("ANDROID_ACCOUNT");
    const release = acquireLock(db);
    try {
      for (const account of selectAccounts(id)) {
        if (command === "login" && account.source === "android")
          await authenticateAndroid(account.id, () => console.log(`${account.name}: sign in to Cartão Continente in the Android emulator. Complete any SMS there.`));
        else if (command === "login")
          await authenticate(account.id, () =>
            console.log(
              `${account.name}: complete manual login and SMS in the separate browser. It closes automatically after success.`,
            ),
          );
        else await importChrome(account.id);
        db.prepare("UPDATE accounts SET auth='ready' WHERE id=?").run(
          account.id,
        );
        console.log(`${account.name}: session saved locally.`);
      }
    } finally {
      release();
    }
    const results = await runChecks(db, id);
    if (results.some((r) => !r.ok)) process.exitCode = 1;
  } else {
    console.error(
      "Usage: npm run check|login|import-chrome -- account-1|account-2|account-3|all. To record the three Android identities, use node src/cli.js android-identities.",
    );
    process.exitCode = 2;
  }
} catch (e) {
  console.error(
    e.code === "BUSY"
      ? "A check or login is already running."
      : e.code === "ANDROID_ACCOUNT"
        ? "This account uses the Android app. Use npm run login with the account ID instead of importing Chrome."
      : e.code === "ANDROID_DEVICE_BUSY"
        ? "The Android emulator is already open. Close it before starting this operation."
      : e.code === "ANDROID_SETUP_REQUIRED"
        ? "Check the Android SDK, device setup, and official Cartão Continente installation. See README.md."
      : e.code === "ANDROID_ACCOUNT_MISMATCH"
        ? "The Cartão Continente account in the app differs from the recorded account. Check the login for this Android user."
      : safeCode(e) === "MANUAL_VERIFICATION"
        ? "Continente requires browser verification. The session was saved. Complete any verification shown on the website; another SMS login may not resolve this block."
        : `Operation failed: ${safeCode(e)}. No passwords or SMS codes are stored.`,
  );
  process.exitCode = 1;
} finally {
  db.close();
}
