import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { androidAccountFingerprint, androidTarget, collectAndroidCoupons, couponBackPoint, couponNavigationSwipe, couponTapRange, emulatorDisplay, layoutNodes, parseAndroidCoupon, readAndroidAccountFingerprint, selectAndroidUser, waitForAndroid } from "../src/android.js";
import { readImage } from "../src/image-text.js";
import { openStore, saveSnapshot, dashboardData } from "../src/storage.js";
import { CheckError } from "../src/extraction.js";

test("Every Android account has separate device storage and port; Account 3 retains its existing target", () => {
  const targets = [1, 2, 3, 4].map((id) => androidTarget(`account-${id}`, ""));
  for (const key of ["port", "serial", "avd", "profile"])
    assert.equal(new Set(targets.map((target) => target[key])).size, 4);
  assert.equal(targets[2].serial, "emulator-5556");
  assert.equal(targets[2].avd, "cc_coupons_account_3");
  assert.ok(targets.every((target, i) => target.profile.endsWith(`/android/account-${i + 1}.avd`)));
  for (const invalid of [undefined, "all", "account-5", "../account-3", "constructor", "__proto__"])
    assert.throws(() => androidTarget(invalid), { code: "INVALID_ACCOUNT" });
});

test("Shared Android accounts use one device with three or four distinct users", () => {
  const targets = [1, 2, 3].map(id => androidTarget(`account-${id}`, "0,10,11"));
  const { user, ...device } = targets[2];
  assert.equal(device.serial, "emulator-5572");
  assert.equal(device.avd, "cc_coupons_shared");
  assert.ok(device.profile.endsWith("/android/shared.avd"));
  assert.equal(user, "11");
  assert.deepEqual(targets.map(target => target.user), ["0", "10", "11"]);
  for (const { user, ...target } of targets) assert.deepEqual(target, device);
  const fourTargets = [1, 2, 3, 4].map(id => androidTarget(`account-${id}`, "0,10,11,12"));
  assert.deepEqual(fourTargets.slice(0, 3), targets);
  assert.deepEqual(fourTargets[3], { ...device, user: "12" });
  assert.throws(() => androidTarget("account-4", "0,10,11"), { code: "ANDROID_SETUP_REQUIRED" });
  for (const invalid of ["0,1", "0,10,10", "0,10,010", "0,ten,11", "0,10,11,10", "0,10,11,12,13"])
    assert.throws(() => androidTarget("account-1", invalid), { code: "ANDROID_SETUP_REQUIRED" });
});

test("Enabling Account 4 adds it to check selection and dashboard storage", () => {
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { selectAccounts } from "./src/config.js";
    import { dashboardData, openStore } from "./src/storage.js";
    const db = openStore(":memory:");
    console.log(JSON.stringify({
      selected: selectAccounts("account-4"),
      all: selectAccounts().map(account => account.id),
      dashboard: dashboardData(db).accounts.map(account => account.id),
    }));
    db.close();
  `], { env: { ...process.env, ACCOUNT_4_ENABLED: "true", ACCOUNT_4_NAME: "Conta 4" }, encoding: "utf8" });
  const ids = ["account-1", "account-2", "account-3", "account-4"];
  assert.deepEqual(JSON.parse(result), {
    selected: [{ id: "account-4", name: "Conta 4", source: "android" }],
    all: ids,
    dashboard: ids,
  });
});

test("Shared Android switches to the assigned user and rejects an unexpected foreground user", async () => {
  let current = "0";
  let dismissed = false;
  const adb = async ([shell, service, command, id]) => {
    assert.equal(shell, "shell");
    if (service === "pm" && command === "list")
      return "Users:\r\n\tUserInfo{0:Owner:4c13} running\r\n\tUserInfo{12:cc-coupons-account-1:400}\r\n";
    if (command === "get-current-user") return `${current}\r\n`;
    if (command === "switch-user") current = id;
    else if (command === "dismiss-keyguard") dismissed = true;
    else if (command === "get-started-user-state") {
      assert.equal(id, "12");
      assert.equal(dismissed, true);
      return "RUNNING_UNLOCKED\r\n";
    } else assert.fail(command);
  };
  await assert.rejects(selectAndroidUser(adb, "13"), { code: "ANDROID_SETUP_REQUIRED" });
  const active = await selectAndroidUser(adb, "12");
  assert.equal(active.id, "12");
  await active.assertCurrent();
  current = "0";
  await assert.rejects(active.assertCurrent(), { code: "ANDROID_DEVICE_MISMATCH" });
});

const node = (id, text, extra = {}) => ({ "resource-id": id, text, ...extra });

test("Android identity requires a unique account number in the profile and returns to Home", async () => {
  const number = node(undefined, "1234567890123");
  const section = node("Client_AccountNumber", "", { children: [
    node("b5-Accountnumber", "", { children: [number] }),
  ] });
  const avatar = node("UserAvatar_Homepage", "");
  const back = node("b2-b1-Back", "Voltar página anterior");
  const expected = createHash("sha256").update(number.text).digest("hex");
  assert.equal(androidAccountFingerprint([section, number]), expected);
  assert.equal(androidAccountFingerprint([number]), null);
  assert.equal(androidAccountFingerprint([section, section]), null);
  assert.equal(androidAccountFingerprint([{ ...section, hidden: true }]), null);
  assert.equal(androidAccountFingerprint([{ ...section, children: [number, number] }]), null);
  let screen = [node("ChristmasCalendar", "")];
  const tapped = [];
  const device = {
    async back() { screen = [avatar]; },
    async waitFor(predicate) {
      assert.ok(predicate(screen));
      return screen;
    },
    async tap(target) {
      tapped.push(target);
      screen = target === avatar ? [section, back] : [avatar];
    },
  };
  assert.equal(await readAndroidAccountFingerprint(device), expected);
  assert.deepEqual(tapped, [avatar, back]);
});

test("A calendar that opens at launch is left before identity verification, even when Back is ignored", async t => {
  const number = node(undefined, "1234567890123");
  const section = node("Client_AccountNumber", "", { children: [number] });
  const avatar = node("UserAvatar_Homepage", "");
  const profileBack = node("b2-b1-Back", "Voltar página anterior");
  const calendarBack = node("b2-b1-b1-Back", "Voltar página anterior");
  const launchCalendar = [node("ChristmasCalendar", ""), calendarBack];
  const expected = createHash("sha256").update(number.text).digest("hex");
  const scenario = (leaveOn) => {
    let screen = launchCalendar;
    const steps = [];
    const device = {
      read: async () => screen,
      async waitFor(predicate) {
        if (!predicate(screen)) throw new CheckError("LAYOUT_CHANGED");
        return screen;
      },
      async back() {
        steps.push("key");
        if (leaveOn === "key") screen = [avatar];
      },
      async restartApp() {
        steps.push("restart");
        screen = leaveOn === "restart" ? [avatar] : launchCalendar;
      },
      async tap(target) {
        if (target === calendarBack) {
          steps.push("in-app");
          if (leaveOn === "in-app") screen = [avatar];
        } else if (target === avatar) screen = [section, profileBack];
        else if (target === profileBack) screen = [avatar];
        else assert.fail("Unexpected control");
      },
    };
    return { device, steps };
  };
  for (const [leaveOn, steps] of [
    ["in-app", ["in-app"]],
    ["key", ["in-app", "key"]],
    ["restart", ["in-app", "key", "restart"]],
  ]) {
    await t.test(`Leaves through ${leaveOn}`, async () => {
      const run = scenario(leaveOn);
      assert.equal(await readAndroidAccountFingerprint(run.device), expected);
      assert.deepEqual(run.steps, steps);
    });
  }
  await t.test("A calendar that never closes still fails", async () => {
    const run = scenario("never");
    await assert.rejects(readAndroidAccountFingerprint(run.device), { code: "LAYOUT_CHANGED" });
    assert.deepEqual(run.steps, ["in-app", "key", "restart", "in-app", "key"]);
  });
});

test("A launch that never shows Home or the calendar restarts the app once before identity verification", async () => {
  const number = node(undefined, "1234567890123");
  const section = node("Client_AccountNumber", "", { children: [number] });
  const avatar = node("UserAvatar_Homepage", "");
  const back = node("b2-b1-Back", "Voltar página anterior");
  let screen = [];
  let restarts = 0;
  const device = {
    read: async () => screen,
    async waitFor(predicate) {
      if (!predicate(screen)) throw new CheckError("LAYOUT_CHANGED");
      return screen;
    },
    async restartApp() { restarts++; screen = [avatar]; },
    async tap(target) { screen = target === avatar ? [section, back] : [avatar]; },
  };
  assert.equal(await readAndroidAccountFingerprint(device), createHash("sha256").update(number.text).digest("hex"));
  assert.equal(restarts, 1);
});

test("The exclusive coupon popup closes before account identity verification", async () => {
  const avatar = node("UserAvatar_Homepage", "");
  const number = node(undefined, "1234567890123");
  const section = node("Client_AccountNumber", "", { children: [number] });
  const back = node("b2-b1-Back", "Voltar página anterior");
  const close = node(undefined, "", { "content-desc": "Fechar", interactions: ["CLICKABLE", "FOCUSABLE"], bounds: "[897,364][947,435]" });
  const unrelatedClose = { ...close };
  const popup = node("b36-PopupVouchers_", "", { bounds: "[0,0][1080,2400]",
    children: [node("b36-b2-stack", "", { children: [close, node(undefined, "NOVO CUPÃO EXCLUSIVO APP!")] })],
  });
  const home = [avatar];
  let screen = [...layoutNodes([popup]), avatar, unrelatedClose];
  const tapped = [];
  const device = {
    read: async () => screen,
    waitFor: (predicate, options) => waitForAndroid(device, predicate, options),
    async tap(target) {
      tapped.push(target);
      if (target === close || target === back) screen = home;
      else if (target === avatar && screen === home) screen = [section, back];
      else assert.fail("A control behind the voucher popup must not be tapped");
    },
  };
  assert.equal(await readAndroidAccountFingerprint(device), createHash("sha256").update(number.text).digest("hex"));
  assert.deepEqual(tapped, [close, avatar, back]);

  screen = [...layoutNodes([popup]), avatar];
  tapped.length = 0;
  device.tap = async target => tapped.push(target);
  await assert.rejects(waitForAndroid(device, () => true), { code: "LAYOUT_CHANGED" });
  assert.deepEqual(tapped, [close, close]);

  const title = node(undefined, "NOVO CUPÃO EXCLUSIVO APP!");
  for (const children of [[title, close, { ...close, bounds: "[100,900][300,1000]" }], [title, { ...close, hidden: true }]]) {
    screen = [avatar, unrelatedClose, ...layoutNodes([{ ...popup, children }])];
    device.tap = async () => assert.fail("A close control outside the popup or an ambiguous control must not be tapped");
    await assert.rejects(waitForAndroid(device, () => true), { code: "LAYOUT_CHANGED" });
  }
});

test("Readiness waits recover temporary reader failures without restarting Android", async () => {
  const rootError = Object.assign(new CheckError("ANDROID_UNAVAILABLE"), { cause: { stderr: "Could not obtain layout root\n" } });
  const screen = [node("b30-CouponsLink", "Cupões")];
  const reads = [new CheckError("TIMEOUT"), rootError, screen];
  const device = { async read() {
    const result = reads.shift();
    if (result instanceof Error) throw result;
    return result;
  } };
  assert.deepEqual(await waitForAndroid(device, ns => ns === screen), screen);
  assert.equal(reads.length, 0);
  await assert.rejects(waitForAndroid({ read: async () => { throw rootError; } }, () => false, { timeout: 50 }), { code: "ANDROID_UNAVAILABLE" });
  await assert.rejects(waitForAndroid({ read: async () => { throw new CheckError("ANDROID_DEVICE_MISMATCH"); } }, () => false), { code: "ANDROID_DEVICE_MISMATCH" });
  await assert.rejects(waitForAndroid({ read: async () => [node("login", "Iniciar sessão")] }, () => false), { code: "AUTH_REQUIRED" });
  await assert.rejects(waitForAndroid({ read: async () => [] }, () => false, { timeout: 50 }), { code: "LAYOUT_CHANGED" });
});

test("Observed connection-error dialogs retry in the app, with a fixed limit", async () => {
  const screen = [node("b30-CouponsLink", "Cupões")];
  const retry = node("android:id/button1", "Tentar Novamente");
  let dialog = [node("android:id/message", "Code:(CECE001) The connection has timed out"), retry];
  let taps = 0;
  const device = {
    read: async () => taps ? screen : [...dialog, ...screen],
    tap: async n => { assert.equal(n, retry); taps++; },
  };
  assert.deepEqual(await waitForAndroid(device, ns => ns.some(n => n.text === "Cupões")), screen);
  assert.equal(taps, 1);
  taps = 0;
  device.read = async () => dialog;
  await assert.rejects(waitForAndroid(device, () => false), { code: "NETWORK_ERROR" });
  assert.equal(taps, 2);
  taps = 0;
  dialog = [node("android:id/message", "Não estamos a conseguir estabelecer ligação, por favor, tente mais tarde. Code:(OEAE001)"), retry];
  device.read = async () => taps ? screen : dialog;
  assert.deepEqual(await waitForAndroid(device, ns => ns === screen), screen);
  assert.equal(taps, 1);
  const offlinePage = [node("error", "Ocorreu um erro!"), node("message", "Mesmo sem ligação pode associar o seu Cartão Continente à sua compra"), retry];
  taps = 0;
  device.read = async () => taps === 0 ? dialog : taps === 1 ? offlinePage : screen;
  assert.deepEqual(await waitForAndroid(device, ns => ns === screen), screen);
  assert.equal(taps, 2);
  taps = 0;
  device.read = async () => offlinePage;
  await assert.rejects(waitForAndroid(device, () => false), { code: "NETWORK_ERROR" });
  assert.equal(taps, 2);

  const offlineRetry = node("b1-Retry_Btn", "Tentar Novamente");
  const noInternetPage = [
    node("b1-Title_Div", "Sem ligação à internet"),
    offlineRetry,
  ];
  taps = 0;
  device.read = async () => taps ? screen : noInternetPage;
  device.tap = async n => {
    assert.equal(n, offlineRetry);
    taps++;
    throw Object.assign(new CheckError("ANDROID_UNAVAILABLE"), { cause: { stderr: "No matching elements\n" } });
  };
  assert.deepEqual(await waitForAndroid(device, ns => ns === screen), screen);
  assert.equal(taps, 1);

  taps = 0;
  device.read = async () => noInternetPage;
  await assert.rejects(waitForAndroid(device, () => false), { code: "NETWORK_ERROR" });
  assert.equal(taps, 2);
});

test("An observed app update gets a bounded wait and cannot make covered controls count as ready", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const home = [node("b30-CouponsLink", "Cupões")];
  const updating = [...home, node("update", "ESTAMOS A ATUALIZAR A SUA APLICAÇÃO"), node("wait", "POR FAVOR AGUARDE.")];
  let reads = 0;
  const device = { read: async () => ++reads === 1 ? updating : home };
  const result = waitForAndroid(device, ns => ns === home, { timeout: 50 });
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.equal(await result, home);

  device.read = async () => updating;
  const failure = assert.rejects(waitForAndroid(device, () => assert.fail("Update screen is not ready")), { code: "TIMEOUT" });
  await Promise.resolve();
  t.mock.timers.tick(300001);
  await failure;
});

test("Rating popups close before covered controls count as ready, without submitting a rating", async () => {
  const screen = [node("b30-CouponsLink", "Cupões")];
  const title = node("b34-b11-b1-b1-Title", "AJUDE-NOS A MELHORAR");
  const close = { "content-desc": "fechar avaliação", interactions: ["CLICKABLE", "FOCUSABLE"], bounds: "[889,420][1010,551]" };
  const dialog = children => layoutNodes([{ class: "android.app.AlertDialog", bounds: "[52,401][1026,1997]", children }]);
  const popup = [...screen, ...dialog([title, close, node("b34-b11-b1-b1-Buttons", "Avaliar")])];
  let taps = 0, predicates = 0;
  const device = {
    read: async () => taps ? screen : popup,
    tap: async (n, nodes) => { assert.equal(n, close); assert.equal(nodes, popup); taps++; },
  };
  const ready = ns => { predicates++; return ns.some(n => n.text === "Cupões"); };
  assert.equal(await waitForAndroid(device, ready), screen);
  assert.equal(taps, 1);
  assert.equal(predicates, 1);

  taps = 0; predicates = 0;
  device.read = async () => popup;
  await assert.rejects(waitForAndroid(device, ready), { code: "LAYOUT_CHANGED" });
  assert.equal(taps, 2);
  assert.equal(predicates, 0);

  for (const controls of [[], [close, { ...close, bounds: "[100,420][200,551]" }], [{ ...close, interactions: [] }]]) {
    device.read = async () => [...screen, ...dialog([title, ...controls])];
    device.tap = async () => assert.fail("An absent or ambiguous close control must not be tapped");
    await assert.rejects(waitForAndroid(device, ready), { code: "LAYOUT_CHANGED" });
  }

  const hiddenPopup = [...screen, ...dialog([title, close]).map(n => ({ ...n, hidden: true }))];
  device.read = async () => hiddenPopup;
  assert.equal(await waitForAndroid(device, ready), hiddenPopup);
  const unrelated = [...screen, node("other-Title", "Another dialog"), close];
  device.read = async () => unrelated;
  assert.equal(await waitForAndroid(device, ready), unrelated);

  taps = 0;
  device.read = async () => taps ? screen : popup;
  device.tap = async () => {
    taps++;
    throw Object.assign(new CheckError("ANDROID_UNAVAILABLE"), { cause: { stderr: "No matching elements\n" } });
  };
  assert.equal(await waitForAndroid(device, ready), screen);
  assert.equal(taps, 1);
});

test("Coupon navigation rejects clipped links but permits the last item above fixed controls", () => {
  const range = couponTapRange([0, 252, 1082, 2402], 1981);
  const safe = (y) => y > range[0] && y < range[1];
  assert.equal(safe(281), false);
  assert.equal(safe(145), false);
  assert.equal(safe(391), true);
  assert.equal(safe(1780), true);
  assert.equal(safe(2045), false);
  for (const invalid of [undefined, NaN, 252, 2402])
    assert.throws(() => couponTapRange([0, 252, 1082, 2402], invalid), { code: "LAYOUT_CHANGED" });
});

test("Direct taps require the visible Back button with a valid position inside its bounds", () => {
  const geometry = { bounds: "[0,144][118,262]", center: "[59,203]" };
  const back = node("b3-Back", "Voltar página anterior", geometry);
  assert.deepEqual(couponBackPoint(back), [59, 203]);
  for (const extra of [
    { hidden: true }, { "off-screen": true }, { bounds: undefined }, { center: undefined },
    { center: "[0,203]" }, { center: "[119,203]" }, { center: "[59,263]" },
    { center: "[-1,203]" }, { center: "[NaN,203]" }, { bounds: "[118,144][0,262]" },
  ]) assert.equal(couponBackPoint({ ...back, ...extra }), null);
  for (const id of ["l3-2_0-seeDetail", "l1-1_0-SelectInsigniaLink2", "b30-CouponsLink", "UseCardLink", "SelectCouponCheckbox", "Activate", "Archive", "android:id/button1"])
    assert.equal(couponBackPoint({ ...back, "resource-id": id }), null);
  assert.equal(couponBackPoint({ ...back, text: "Another action" }), null);
  assert.equal(couponBackPoint(undefined), null);
});

const brands = ["Continente", "Galp", "Wells", "Pizza Hut", "Taco Bell", "KFC", "Pans & Company"];
function storeRow(offset = 0, scrollY = 0) {
  const geometry = (left, top, right, bottom) => {
    left = Math.max(44, left); right = Math.min(973, right); top = Math.max(252, top);
    return right <= left || bottom <= top ? { hidden: true, "off-screen": true }
      : { bounds: `[${left},${top}][${right},${bottom}]`, center: `[${Math.round((left + right) / 2)},${Math.round((top + bottom) / 2)}]` };
  };
  return [
    node("b1-Content", "", { bounds: "[0,252][1082,2402]" }),
    node("UseCardLink", "", { bounds: "[299,1981][782,2110]" }),
    node("InsigniaList", "", geometry(44, 262 - scrollY, 973, 504 - scrollY)),
    ...brands.map((brand, i) => node(`l1-1_${i}-SelectInsigniaLink2`, brand,
      geometry(44 + i * 231 - offset, 262 - scrollY, 228 + i * 231 - offset, 504 - scrollY))),
  ];
}

test("Store navigation reveals hidden and clipped tabs in both directions, after revealing the row", () => {
  const first = "l1-1_0-SelectInsigniaLink2", last = "l1-1_6-SelectInsigniaLink2";
  assert.equal(couponNavigationSwipe(storeRow(), first), null);
  const right = couponNavigationSwipe(storeRow(), last);
  assert.ok(right[0] > right[2] && right[1] === right[3]);
  assert.ok(right[0] < 973 && right[2] > 44 && right[1] > 359 && right[1] < 504);
  const left = couponNavigationSwipe(storeRow(641), first);
  assert.ok(left[0] < left[2] && left[1] === left[3]);
  assert.equal(couponNavigationSwipe(storeRow(641), last), null);
  // A partially clipped tab has coordinates but still needs a horizontal swipe.
  const clipped = "l1-1_4-SelectInsigniaLink2";
  assert.equal(storeRow().find((n) => n["resource-id"] === clipped).hidden, undefined);
  assert.ok(couponNavigationSwipe(storeRow(), clipped)[0] > couponNavigationSwipe(storeRow(), clipped)[2]);
  const vertical = couponNavigationSwipe(storeRow(0, 400), last);
  assert.ok(vertical[0] === vertical[2] && vertical[1] < vertical[3]);
  for (const invalid of [[], storeRow().filter((n) => n["resource-id"] !== "UseCardLink"), storeRow(5000)])
    assert.throws(() => couponNavigationSwipe(invalid, last), { code: "LAYOUT_CHANGED" });
  for (const [y, direction] of [[281, 1], [1780, 0], [2045, -1]]) {
    const swipe = couponNavigationSwipe([...storeRow(), node("l3-2_0-seeDetail", "", { center: `[500,${y}]` })], "l3-2_0-seeDetail");
    if (!direction) assert.equal(swipe, null);
    else assert.equal(Math.sign(swipe[3] - swipe[1]), direction);
  }
});

function detail(index, total, { code = "10000001", brand = "Continente", insignia = brand, discount = "10 %", date = "de 26 de outubro a 8 de novembro de 2026", description = "NUMA COMPRA NO CONTINENTE", unlabeled = false } = {}) {
  return [
    unlabeled ? node("l1-13_0-CouponDetail_WB") : node("", "CouponDetail"),
    node(`splide9-slide${index}`, unlabeled ? undefined : `${index} of ${total}`, { bounds: "[63,399][1021,1976]" }),
    ...(unlabeled ? [node("VouchersList")] : []),
    node("l1-13_0-InsigniaImage", insignia),
    node("l1-13_0-b8-Image", `Desconto ${discount} em Cartão na marca ${insignia}`),
    node("l1-13_0-b9-ConditionsContainer", description),
    node("l1-13_0-b6-Date", date),
    node("l1-13_0-VoucherCode", `Código: ${code}`),
    node("b3-Back", "Voltar página anterior"),
  ];
}

test("Android details supply exact codes, future discounts and dates without inventing images or activation", () => {
  const coupon = parseAndroidCoupon(detail(2, 9, {
    code: "10000002", discount: "35 %", date: "de 9 a 19 de novembro de 2026",
    description: "EM REFRIGERANTES DA MARCA CONTINENTE",
  }), "Continente");
  assert.equal(coupon.discount, "35%");
  assert.equal(coupon.startDate, "2026-11-09");
  assert.equal(coupon.endDate, "2026-11-19");
  assert.equal(coupon.key, "Continente:10000002:2026-11-09");
  assert.equal(coupon.imageUrl, null);
  assert.equal(coupon.activated, null);
  assert.equal(coupon.used, null);
  assert.equal(parseAndroidCoupon(detail(1, 1, { brand: "Galp", discount: "0.1 €" }), "Galp").discount, "0,1 €");
  assert.equal(parseAndroidCoupon(detail(1, 1, { brand: "Pizza Hut", description: "5EUR NUMA COMPRA SUPERIOR A 20EUR NA PIZZA HUT." }), "Pizza Hut").minimumPurchase, "Superior a 20 €");
  const missingUnit = detail(1, 1).map(n => n["resource-id"]?.endsWith("-Image")
    ? { ...n, text: "DESCONTO 15.00000000 EM CARTão NA MARCA Wells Ótica" } : n);
  assert.equal(parseAndroidCoupon(missingUnit, "Wells").discount, null);
  assert.equal(parseAndroidCoupon(missingUnit, "Wells").discountSource, null);
  assert.throws(() => parseAndroidCoupon(missingUnit.filter(n => !n["resource-id"]?.endsWith("-Date")), "Wells"), { code: "LAYOUT_CHANGED" });
  for (const suffix of ["-VoucherCode", "-ConditionsContainer", "-Image", "-Date"])
    assert.throws(() => parseAndroidCoupon(detail(1, 1).filter((n) => !n["resource-id"].endsWith(suffix)), "Continente"), { code: "LAYOUT_CHANGED" });
  assert.throws(() => parseAndroidCoupon(detail(1, 1, { date: "de 32 a 34 de novembro de 2026" }), "Continente"), { code: "LAYOUT_CHANGED" });
  assert.throws(() => layoutNodes({ stale: true }), { code: "LAYOUT_CHANGED" });
  assert.equal(layoutNodes([{ content: [{ children: detail(1, 1) }] }]).length, 10);
});

function fakeDevice({ duplicate = false, wrongTotal = false, ignoredTap = false, partialDetail = false, reordered = false, ignoredBacks = 0, overflowStores = false, unlabeled = false,
  secondOffer = { code: "20000001", brand: "Galp", discount: "0.1 €" } } = {}) {
  const stores = overflowStores ? brands : ["Continente", secondOffer.brand];
  const offers = [
    [{ code: "10000001" }, { code: duplicate ? "10000001" : "10000002", discount: "35 %", ...(duplicate ? {} : { date: "de 9 a 19 de novembro de 2026" }) }],
    [secondOffer],
    ...(overflowStores ? brands.slice(2).map((brand, i) => [{ code: String(30000001 + i), brand }]) : []),
  ];
  let screen = "home", store = 0, index = 0, offset = 0, scrollY = 0;
  const taps = [], swipes = [];
  const read = () => screen === "home" ? [node("b30-CouponsLink", "Cupões")]
    : screen === "details" ? detail(reordered ? offers[store].length - index : index + 1, wrongTotal ? 99 : offers[store].length, { ...offers[store][index], unlabeled })
      : [unlabeled ? node("InsigniaList") : node("", "CouponsList"), ...(overflowStores ? storeRow(offset, scrollY) : stores.map((s, i) => node(`l1-1_${i}-SelectInsigniaLink2`, s))),
        node("", `Desconto 10 % em Cartão na marca ${offers[store][0].insignia ?? stores[store]}`),
        ...offers[store].map((_, i) => node(`l3-2_${i}-seeDetail`, "Saiba mais"))];
  return {
    taps, swipes, read: async () => read(),
    async waitFor(predicate) {
      const ns = read();
      if (partialDetail && screen === "details") {
        assert.equal(predicate(ns.filter((n) => !n["resource-id"].endsWith("-Date"))), false);
        assert.equal(predicate(ns.map((n) => n["resource-id"].endsWith("-Back") ? { ...n, hidden: true, "off-screen": true } : n)), false);
      }
      if (!predicate(ns)) throw new CheckError("LAYOUT_CHANGED");
      return ns;
    },
    async tap(n, snapshot) {
      assert.ok(snapshot.includes(n), "Navigation must reuse the latest verified screen");
      assert.ok(n); const id = n["resource-id"]; taps.push(id);
      if (id.endsWith("-Back") && ignoredBacks-- > 0) return;
      if (id.endsWith("-CouponsLink") || id.endsWith("-Back")) {
        screen = "list";
        if (id.endsWith("-Back")) scrollY = 400;
      }
      else if (id.endsWith("-SelectInsigniaLink2")) {
        if (overflowStores) for (let attempt = 0; ; attempt++) {
          assert.ok(attempt < 20, "Store navigation must converge");
          const swipe = couponNavigationSwipe(read(), id);
          if (!swipe) break;
          swipes.push(swipe);
          offset = Math.max(0, Math.min(641, offset + swipe[0] - swipe[2]));
          scrollY = Math.max(0, scrollY + swipe[1] - swipe[3]);
        }
        store = stores.indexOf(n.text); screen = "list";
      }
      else if (id.endsWith("-seeDetail")) { index = ignoredTap ? 0 : Number(id.match(/_(\d+)-seeDetail$/)[1]); screen = "details"; }
      else assert.fail(`Unexpected action ${id}`);
    },
  };
}

test("Collection matches the Sol tab to the SOL Natal coupon badge", async () => {
  const secondOffer = {
    code: "18508574", brand: "Sol", insignia: "SOL Natal", discount: "15 %",
    date: "de 3 a 20 de dezembro de 2026",
  };
  const coupons = await collectAndroidCoupons(fakeDevice({ secondOffer }));
  assert.ok(coupons.some(coupon => coupon.key === "Sol:18508574:2026-12-03" && coupon.discount === "15%"));
});

test("Collection uses an earlier confirmation of the same coupon instead of its image", async () => {
  const asked = [];
  const coupons = await collectAndroidCoupons(fakeDevice({ secondOffer: { code: "20000002", brand: "Wells", discount: "10.00000000" } }), undefined, {
    confirmedDiscount: (coupon, amount) => { asked.push([coupon.code, amount]); return "10%"; },
  });
  assert.deepEqual(asked, [["20000002", "10.00000000"]]);
  const { discount, discountSource } = coupons.find(({ code }) => code === "20000002");
  assert.deepEqual([discount, discountSource], ["10%", "android-image"]);
});

test("Collection matches the note! tab to Note Natal in the list and details", async () => {
  const secondOffer = {
    code: "18508628", brand: "note!", insignia: "Note Natal", discount: "15 %",
    date: "de 6 a 24 de dezembro de 2026",
  };
  const coupons = await collectAndroidCoupons(fakeDevice({ secondOffer }));
  assert.ok(coupons.some(coupon => coupon.key === "note!:18508628:2026-12-06" && coupon.discount === "15%"));
});

test("Navigation handles a vanished target when the app has already changed screens, with bounded retries", async () => {
  const error = Object.assign(new CheckError("ANDROID_UNAVAILABLE"), { cause: { stderr: "No matching elements\n" } });
  const device = fakeDevice(), tap = device.tap;
  let stale = true;
  device.tap = async (...args) => {
    await tap(...args);
    if (stale) { stale = false; throw error; }
  };
  assert.equal((await collectAndroidCoupons(device)).length, 3);
  const stuck = fakeDevice();
  let attempts = 0;
  stuck.tap = async () => { attempts++; throw error; };
  await assert.rejects(collectAndroidCoupons(stuck), { code: "ANDROID_UNAVAILABLE" });
  assert.equal(attempts, 3);
  // The Linux android command reports the missing element on stdout.
  const reported = fakeDevice(), reportedTap = reported.tap;
  stale = true;
  reported.tap = async (...args) => {
    await reportedTap(...args);
    if (stale) {
      stale = false;
      throw Object.assign(new CheckError("ANDROID_UNAVAILABLE"),
        { cause: { stderr: "", stdout: '{"results":[{"action":"tap","status":"no_matches","error":"No matching elements"}]}\n' } });
    }
  };
  assert.equal((await collectAndroidCoupons(reported)).length, 3);
});

test("Coupon navigation resumes after dismissing the Christmas promotion", async () => {
  const device = fakeDevice(), tap = device.tap, wait = device.waitFor, read = device.read;
  let covered = false, closing = false, dismissals = 0;
  device.tap = async (target, snapshot) => {
    if (target["resource-id"].endsWith("-seeDetail") && !dismissals) { covered = true; return; }
    await tap(target, snapshot);
  };
  device.waitFor = async (predicate) => {
    if (covered) throw new CheckError("LAYOUT_CHANGED");
    if (closing) {
      assert.equal(predicate([]), false);
      closing = false;
    }
    return wait(predicate);
  };
  device.read = async () => closing ? [] : read();
  device.dismissChristmasPromotion = async () => {
    assert.ok(covered);
    covered = false;
    closing = true;
    dismissals++;
    return true;
  };
  assert.equal((await collectAndroidCoupons(device)).length, 3);
  assert.equal(dismissals, 1);
});

test("The emulator uses the host GPU only with a reachable X display", async () => {
  const exists = (file) => file === "/tmp/.X11-unix/X0";
  const without = async () => "LANG=pt_PT.UTF-8\n";
  assert.equal(await emulatorDisplay({ own: ":0", session: () => assert.fail("its own display is enough"), exists }), ":0");
  for (const own of ["", ":987", "remote:0"])
    assert.equal(await emulatorDisplay({ own, session: without, exists }), null);
  assert.equal(await emulatorDisplay({ own: "", session: async () => { throw Error("no systemd"); }, exists }), null);
});

test("A server started before the desktop session finds the display that the session published later", async () => {
  const session = async () => "LANG=pt_PT.UTF-8\nWAYLAND_DISPLAY=wayland-1\nDISPLAY=:0\n";
  assert.equal(await emulatorDisplay({ own: "", session, exists: () => true }), ":0");
  assert.equal(await emulatorDisplay({ own: "", session, exists: () => false }), null);
});

test("The Christmas promotion detector locates the X and ignores coupon artwork", async () => {
  const closePoint = fixture => readImage("promotion-close", [`test/fixtures/${fixture}`]);
  const [x, y] = await closePoint("christmas-promotion.png");
  assert.ok(x > 44 && x < 88 && y > 178 && y < 222);
  assert.equal(await closePoint("wells-15-captured.png"), null);
});

test("Collection discovers all seven stores and queues new coupons after navigating off-screen tabs", async () => {
  const device = fakeDevice({ overflowStores: true });
  const coupons = await collectAndroidCoupons(device);
  assert.deepEqual([...new Set(coupons.map((c) => c.brand))], brands);
  assert.equal(coupons.length, 8);
  assert.ok(device.swipes.some(([x1, y1, x2, y2]) => x1 > x2 && y1 === y2));
  assert.ok(device.swipes.some(([x1, y1, x2, y2]) => x1 === x2 && y1 < y2));
  const db = openStore(":memory:");
  try {
    saveSnapshot(db, "account-3", coupons, new Date("2026-11-05T12:00:00Z"));
    assert.equal(db.prepare("SELECT count(*) n FROM events").get().n, 8);
    assert.equal(db.prepare("SELECT count(*) n FROM outbox").get().n, 8);
    assert.equal(saveSnapshot(db, "account-3", coupons).length, 0);
  } finally { db.close(); }
});

test("Android collection opens every store's list entries and validates details before saving atomically", async () => {
  const device = fakeDevice();
  const progress = [];
  const coupons = await collectAndroidCoupons(device, step => {
    if (step.total) progress.push([step.brand, step.read, step.total]);
  });
  assert.deepEqual(progress, [
    ["Continente", 0, 2], ["Continente", 1, 2], ["Continente", 2, 2],
    ["Galp", 0, 1], ["Galp", 1, 1],
  ]);
  assert.equal(coupons.length, 3);
  assert.deepEqual(coupons.map((c) => c.brand), ["Continente", "Continente", "Galp"]);
  const db = openStore(":memory:");
  try {
    saveSnapshot(db, "account-3", coupons, new Date("2026-11-05T12:00:00Z"));
    assert.equal(saveSnapshot(db, "account-3", coupons).length, 0);
    const state = dashboardData(db, new Date("2026-11-05T12:00:00Z"));
    assert.equal(state.accounts.find((a) => a.id === "account-3").source, "android");
    assert.equal(state.accounts.find((a) => a.id === "account-3").auth, "ready");
    assert.deepEqual(state.coupons.map((c) => c.status), ["available", "upcoming", "available"]);
    assert.equal(db.prepare("SELECT count(*) n FROM events").get().n, 3);
    assert.equal(state.accounts.find((a) => a.id === "account-1").last_success, null);
  } finally { db.close(); }
  assert.ok(device.taps.every((id) => !/Check|UseCard|Archive|Like/.test(id)));
  await assert.rejects(collectAndroidCoupons(fakeDevice({ duplicate: true })), { code: "DUPLICATE_COUPONS" });
  await assert.rejects(collectAndroidCoupons(fakeDevice({ wrongTotal: true })), { code: "LAYOUT_CHANGED" });
  await assert.rejects(collectAndroidCoupons(fakeDevice({ ignoredTap: true })), { code: "DUPLICATE_COUPONS" });
  assert.equal((await collectAndroidCoupons(fakeDevice({ partialDetail: true }))).length, 3);
  assert.equal((await collectAndroidCoupons(fakeDevice({ reordered: true }))).length, 3);
  assert.equal((await collectAndroidCoupons(fakeDevice({ ignoredBacks: 2 }))).length, 3);
  await assert.rejects(collectAndroidCoupons(fakeDevice({ ignoredBacks: 3 })), { code: "LAYOUT_CHANGED" });
});

test("WebView without screen or slide labels still requires every coupon position and complete fields", async () => {
  const coupons = await collectAndroidCoupons(fakeDevice({ unlabeled: true, partialDetail: true, reordered: true }));
  assert.deepEqual(coupons.map(coupon => coupon.code), ["10000001", "10000002", "20000001"]);
  await assert.rejects(collectAndroidCoupons(fakeDevice({ unlabeled: true, ignoredTap: true })), { code: "DUPLICATE_COUPONS" });
});
