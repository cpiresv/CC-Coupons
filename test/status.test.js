import test from "node:test";
import assert from "node:assert/strict";
import { dayStatus, needsOpenApp } from "../src/status.js";

const account = (extra) => ({ id: "account-1", auth: "ready", error: null, last_success: "2026-12-23T09:10:00Z", balance: { cents: 1, checkedAt: "2026-12-23T09:09:00Z", error: 0 }, ...extra });
const at = (time) => new Date(`2026-12-24T${time}:00Z`);

test("The day's status separates read, not due, missed, failed and never signed in", () => {
  const read = account({ last_success: "2026-12-24T09:10:00Z", balance: { cents: 1, checkedAt: "2026-12-24T09:09:00Z", error: 0 } });
  assert.deepEqual(dayStatus(read, at("12:00")), { state: "read", readToday: true, balance: "ok" });
  assert.equal(dayStatus(account(), at("08:00")).state, "waiting");
  assert.equal(dayStatus(account(), at("09:40")).state, "waiting", "the daily check is still working");
  assert.equal(dayStatus(account(), at("11:30")).state, "waiting", "the check can wait for a quiet computer");
  assert.equal(dayStatus(account(), at("12:30")).state, "missed");
  assert.equal(dayStatus(account({ auth: "missing", last_success: null }), at("12:00")).state, "setup");
  const failed = dayStatus(account({ ...read, error: "LAYOUT_CHANGED" }), at("12:00"));
  assert.equal(failed.state, "failed");
  assert.equal(failed.readToday, true, "an earlier good read of today still counts");
});

test("The day changes at midnight in Lisbon, also in summer", () => {
  const lateRead = account({ last_success: "2026-07-10T23:30:00Z" });
  assert.equal(dayStatus(lateRead, new Date("2026-07-11T07:00:00Z")).state, "read");
  assert.equal(dayStatus(lateRead, new Date("2026-07-10T22:00:00Z")).state === "read", false);
});

test("An old balance is reported although the coupons were read", () => {
  assert.equal(dayStatus(account({ last_success: "2026-12-24T09:10:00Z" }), at("12:00")).balance, "missing");
});

test("Only problems inside the app ask the person to open it, and every failure has an action", () => {
  for (const code of ["AUTH_REQUIRED", "APP_UPDATE_REQUIRED", "APP_DECISION_REQUIRED", "ANDROID_ACCOUNT_MISMATCH"]) assert.equal(needsOpenApp(code), true, code);
  for (const code of ["LAYOUT_CHANGED", "TIMEOUT", "NETWORK_ERROR", "SOMETHING_NEW"]) {
    assert.equal(needsOpenApp(code), false, code);
    const { reason, action } = dayStatus(account({ error: code }), at("12:00"));
    assert.ok(reason && /\.$/.test(action), code);
  }
});
