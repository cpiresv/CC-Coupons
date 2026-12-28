import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const directory = mkdtempSync(path.join(os.tmpdir(), "cc-monitor-"));
process.env.DATA_DIR = directory;
after(() => rmSync(directory, { recursive: true, force: true }));

let checkAndroid;
let flushNotifications;
mock.module("../src/android.js", {
  namedExports: { checkAndroid: (...args) => checkAndroid(...args) },
});
mock.module("../src/notifications.js", {
  namedExports: { flushNotifications: (...args) => flushNotifications(...args) },
});
const { runChecks } = await import("../src/monitor.js");
const { runScheduledChecks } = await import("../src/schedule.js");
const { openStore, saveSnapshot, saveBalance, dashboardData } = await import("../src/storage.js");
const { acquireLock, isBusy } = await import("../src/lock.js");
const { CheckError, normalizeCoupon } = await import("../src/extraction.js");
const ids = ["account-1", "account-2", "account-3"];
const coupon = normalizeCoupon({
  date: "de 26 de Outubro a 8 de Novembro de 2026",
  description: "NUMA COMPRA SUPERIOR A 20€ NO CONTINENTE",
  code: "Código: 10000001",
  image: "https://appcartao.cdn.mc.pt/continente_5E.png",
}, "Continente");

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("Timed out waiting for check progress");
}

test("accounts run one at a time, retain failed data, and notify once after cleanup", async () => {
  const db = openStore(":memory:");
  saveSnapshot(db, "account-2", [coupon]);
  const gates = new Map(ids.map(id => [id, Promise.withResolvers()]));
  const started = [];
  const active = new Set();
  const progress = new Map(ids.map(id => [id, []]));
  let flushes = 0;
  checkAndroid = async (id, _onBalance, onProgress) => {
    assert.equal(active.size, 0);
    started.push(id);
    active.add(id);
    onProgress({ stage: "coupons", brand: "Continente", read: 0, total: 1 });
    try {
      return await gates.get(id).promise;
    } finally {
      active.delete(id);
    }
  };
  flushNotifications = async () => {
    assert.equal(active.size, 0);
    assert.equal(isBusy(db), true);
    flushes++;
  };
  const run = runChecks(db, "all", {
    scheduledDay: "2026-11-05",
    onProgress: (id, step) => progress.get(id).push(step),
  });
  try {
    await until(() => started.length === 1);
    assert.deepEqual(started, ["account-1"]);
    await assert.rejects(runChecks(db), { code: "BUSY" });
    gates.get("account-1").resolve([coupon]);
    await until(() => started.length === 2);
    assert.deepEqual(started, ["account-1", "account-2"]);
    assert.equal(isBusy(db), true);
    assert.equal(flushes, 0);
    gates.get("account-2").reject(new CheckError("AUTH_REQUIRED"));
    await until(() => started.length === 3);
    assert.deepEqual(started, ids);
    gates.get("account-3").resolve([coupon]);
    const results = await run;
    assert.deepEqual(results, [
      { accountId: "account-1", ok: true, count: 1, changes: 1 },
      { accountId: "account-2", ok: false, code: "AUTH_REQUIRED" },
      { accountId: "account-3", ok: true, count: 1, changes: 1 },
    ]);
    assert.deepEqual(progress.get("account-3"), [
      { stage: "opening" }, { stage: "coupons", brand: "Continente", read: 0, total: 1 },
      { stage: "saving" }, { stage: "done", count: 1 },
    ]);
    assert.deepEqual(progress.get("account-2").at(-1), { stage: "failed" });
    assert.equal(db.prepare("SELECT present FROM coupons WHERE account_id='account-2'").get().present, 1);
    assert.equal(flushes, 1);
    assert.equal(isBusy(db), false);
    assert.deepEqual(await runChecks(db, "all", { scheduledDay: "2026-11-05" }), []);
    assert.equal(started.length, 3);
    assert.equal(flushes, 1);
    assert.equal(isBusy(db), false);
  } finally {
    for (const gate of gates.values()) gate.resolve([coupon]);
    await run.catch(() => {});
    db.close();
  }
});

test("unexpected worker failure keeps the lock until the other accounts finish", async () => {
  const db = openStore(":memory:");
  const failed = Promise.withResolvers();
  db.function("failure_seen", () => { failed.resolve(); return 1; });
  db.exec(`CREATE TRIGGER fail_account_1 BEFORE UPDATE ON accounts
    WHEN NEW.id='account-1' BEGIN
      SELECT failure_seen();
      SELECT RAISE(ABORT, 'simulated storage failure');
    END`);
  const gates = new Map(ids.map(id => [id, Promise.withResolvers()]));
  const started = [];
  checkAndroid = id => {
    started.push(id);
    return gates.get(id).promise;
  };
  let flushes = 0;
  flushNotifications = async () => { flushes++; };
  const run = runChecks(db);
  const rejected = assert.rejects(run, /simulated storage failure/);
  try {
    await until(() => started.length === 1);
    gates.get("account-1").reject(new CheckError("DISCOUNT_UNCONFIRMED"));
    await failed.promise;
    await until(() => started.length === 2);
    assert.equal(isBusy(db), true);
    await assert.rejects(runChecks(db), { code: "BUSY" });
    gates.get("account-2").resolve([coupon]);
    await until(() => started.length === 3);
    gates.get("account-3").resolve([coupon]);
    await rejected;
    assert.equal(db.prepare("SELECT count(*) AS n FROM accounts WHERE auth='ready'").get().n, 2);
    assert.equal(flushes, 0);
    assert.equal(isBusy(db), false);
  } finally {
    for (const gate of gates.values()) gate.resolve([coupon]);
    await run.catch(() => {});
    db.close();
  }
});

test("a selected account does not start the other devices", async () => {
  const db = openStore(":memory:");
  const started = [];
  checkAndroid = async id => { started.push(id); return [coupon]; };
  flushNotifications = async () => {};
  try {
    const results = await runChecks(db, "account-2");
    assert.deepEqual(started, ["account-2"]);
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.equal(isBusy(db), false);
  } finally {
    db.close();
  }
});

test("a temporary Android control failure retries without manual login", async (t) => {
  const db = openStore(":memory:");
  const firstAttempt = Promise.withResolvers();
  let attempts = 0;
  checkAndroid = async () => {
    if (++attempts === 1) {
      firstAttempt.resolve();
      throw new CheckError("ANDROID_UNAVAILABLE");
    }
    return [coupon];
  };
  flushNotifications = async () => {};
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = runChecks(db, "account-2");
  try {
    await firstAttempt.promise;
    await new Promise(setImmediate);
    t.mock.timers.tick(5000);
    const results = await run;
    assert.equal(attempts, 2);
    assert.equal(results[0].ok, true);
    assert.equal(db.prepare("SELECT failures FROM accounts WHERE id='account-2'").get().failures, 0);
    assert.equal(isBusy(db), false);
  } finally {
    t.mock.timers.reset();
    db.close();
  }
});

test("the scheduled check retries a busy lock and still runs only once per day", async (t) => {
  const db = openStore(":memory:");
  const release = acquireLock(db);
  const started = [];
  checkAndroid = async id => { started.push(id); return [coupon]; };
  flushNotifications = async () => {};
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = runScheduledChecks(db, { quiet: () => true });
  run.catch(() => {});
  try {
    await new Promise(setImmediate);
    release();
    t.mock.timers.tick(59_999);
    assert.deepEqual(started, []);
    t.mock.timers.tick(1);
    assert.equal((await run).length, 3);
    assert.deepEqual(started, ids);
    assert.deepEqual(await runScheduledChecks(db), []);
  } finally {
    release();
    t.mock.timers.reset();
    db.close();
  }
});

test("Daily checks save balances independently from coupon success, and manual checks refresh them too", async () => {
  const db = openStore(":memory:");
  const checkedAt = new Date().toISOString();
  saveBalance(db, "account-2", { cents: 1234, checkedAt: "2026-11-05T09:00:00.000Z" });
  saveBalance(db, "account-3", { cents: 10000, checkedAt: "2026-11-05T09:00:00.000Z" });
  checkAndroid = async (id, onBalance) => {
    onBalance(id === "account-2" ? null : { cents: id === "account-1" ? 0 : 9876, checkedAt });
    if (id === "account-3") throw new CheckError("LAYOUT_CHANGED");
    return [coupon];
  };
  const balanceAlerts = [];
  flushNotifications = async (store) => {
    balanceAlerts.push(store.prepare("SELECT COUNT(*) AS count FROM outbox WHERE id LIKE 'balance:%'").get().count);
  };
  try {
    const results = await runChecks(db, "all", { scheduledDay: "2026-11-06" });
    assert.deepEqual(results.map(result => result.ok), [true, true, false]);
    const balances = dashboardData(db).accounts.map(a => ({ ...a.balance }));
    assert.deepEqual(balances, [
      { cents: 0, checkedAt, error: 0 },
      { cents: 1234, checkedAt: "2026-11-05T09:00:00.000Z", error: 1 },
      { cents: 9876, checkedAt, error: 0 },
    ]);
    checkAndroid = async (_id, onBalance) => { onBalance({ cents: 5678, checkedAt }); return [coupon]; };
    await runChecks(db, "account-2");
    assert.equal(dashboardData(db).accounts[1].balance.cents, 5678);
    assert.equal(dashboardData(db).accounts[1].balance.error, 0);
    assert.deepEqual(balanceAlerts, [1, 2]);
  } finally { db.close(); }
});

test("a changed screen gets one clean retry after the other accounts, and only the final result counts as a failure", async () => {
  const db = openStore(":memory:");
  const started = [];
  const broken = { "account-1": ["LAYOUT_CHANGED"], "account-2": ["LAYOUT_CHANGED", "LAYOUT_CHANGED"], "account-3": ["AUTH_REQUIRED"] };
  checkAndroid = async (id, _onBalance, _onProgress, { onFailure }) => {
    started.push(id);
    const code = broken[id].shift();
    if (!code) return [coupon];
    onFailure({ code, stage: "coupons", step: "Galp 1/2", appVersion: "9.9.9", screen: "[]" });
    throw new CheckError(code);
  };
  flushNotifications = async () => {};
  try {
    const results = await runChecks(db);
    assert.deepEqual(started, [...ids, "account-1", "account-2"]);
    assert.deepEqual(results.map(result => result.code ?? "ok"), ["ok", "LAYOUT_CHANGED", "AUTH_REQUIRED"]);
    const { accounts, failures } = dashboardData(db);
    assert.deepEqual(accounts.map(account => account.failures), [0, 1, 1]);
    assert.deepEqual(failures.map(({ accountId, recovered }) => [accountId, recovered]),
      [["account-2", false], ["account-3", false], ["account-2", false], ["account-1", true]]);
    assert.equal(failures[0].step, "Galp 1/2");
    assert.equal(failures[0].screen, undefined);
  } finally { db.close(); }
});

test("One notice names the accounts that were not read, what is missing and the day of the saved data", async () => {
  const db = openStore(":memory:");
  const lastGoodDay = new Date("2026-11-05T09:00:00.000Z");
  const checkedAt = new Date().toISOString();
  const today = new Intl.DateTimeFormat("pt-PT", { day: "2-digit", month: "2-digit", timeZone: "Europe/Lisbon" }).format(new Date());
  saveSnapshot(db, "account-1", [coupon], lastGoodDay);
  saveBalance(db, "account-1", { cents: 100, checkedAt: "2026-11-04T09:00:00.000Z" });
  saveBalance(db, "account-2", { cents: 200, checkedAt: lastGoodDay.toISOString() });
  const missing = { "account-1": ["coupons", "balance"], "account-2": ["balance"], "account-3": ["coupons", "balance"] };
  checkAndroid = async (id, onBalance) => {
    onBalance(missing[id]?.includes("balance") ? null : { cents: 300, checkedAt });
    if (missing[id]?.includes("coupons")) throw new CheckError("DISCOUNT_UNCONFIRMED");
    return [coupon];
  };
  flushNotifications = async () => {};
  const notices = () => db.prepare("SELECT message FROM outbox WHERE id LIKE 'unread:%' ORDER BY rowid").all().map((row) => row.message);
  try {
    const names = Object.fromEntries(db.prepare("SELECT id,name FROM accounts").all().map(({ id, name }) => [id, name]));
    await runChecks(db);
    assert.deepEqual(notices(), [[
      `Não foi possível ler tudo na verificação de ${today}. Falta:`,
      `${names["account-1"]}: cupões (dados de 05/11) e saldo (dados de 04/11)`,
      `${names["account-2"]}: saldo (dados de 05/11)`,
      `${names["account-3"]}: cupões e saldo (ainda sem dados)`,
      "Até à próxima leitura, contam os dados do último dia lido.",
    ].join("\n")]);
    for (const id of Object.keys(missing)) delete missing[id];
    await runChecks(db);
    assert.equal(notices().length, 1);
  } finally { db.close(); }
});

test("the scheduled check waits for a quiet computer, but at most until two hours after its time", async (t) => {
  flushNotifications = async () => {};
  const waitUntil = async (calmAt) => {
    const db = openStore(":memory:");
    let startedAt;
    checkAndroid = async () => { startedAt ??= new Date().toISOString().slice(11, 16); return [coupon]; };
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-26T09:00:00Z") });
    try {
      let finished = false;
      const run = runScheduledChecks(db, { quiet: () => new Date().toISOString().slice(11, 16) >= calmAt }).finally(() => { finished = true; });
      while (!finished) {
        t.mock.timers.tick(60_000);
        // Real time for the log file, because the timers are simulated.
        for (const from = performance.now(); performance.now() - from < 3;) await new Promise(setImmediate);
      }
      assert.equal((await run).length, 3);
      // A day that was already checked does not wait.
      assert.deepEqual(await runScheduledChecks(db, { quiet: () => assert.fail("asked again") }), []);
      return startedAt;
    } finally { t.mock.timers.reset(); db.close(); }
  };
  const before = await waitUntil("09:30");
  assert.ok(before >= "09:30" && before <= "09:33", before);
  const latest = await waitUntil("23:00");
  assert.ok(latest >= "11:00" && latest <= "11:03", latest);
});
