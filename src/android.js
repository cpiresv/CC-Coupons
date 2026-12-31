import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { selectAccounts, dataDir } from "./config.js";
import { lisbonParts, parseDateRange } from "./dates.js";
import { CheckError } from "./extraction.js";
import { readAndroidBalance } from "./balance.js";
import { labelledAmount, readAndroidDiscount } from "./discount.js";
import { readImage } from "./image-text.js";
import {
  accountNumber, backControl, bounds as boxOf, center, clickable, couponLinks, couponsTab, dialogAction, findDialog,
  label, layoutNodes, noCoupons, profileButton, signedOut, storeTabs, termsScreen, upcomingCoupons, visible,
} from "./screens.js";
import { captureScreen, personalWords, screenName } from "./failures.js";

export { layoutNodes };

const execute = promisify(execFile);
const app = "pt.continente.ContinenteTelemovel";
const activity = `${app}/.MainActivity`;
const dedicatedPorts = { "account-1": 5558, "account-2": 5560, "account-3": 5556, "account-4": 5562 };
const identitiesPath = path.join(dataDir, "android", "account-identities.json");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The android command reports some failures on stdout, others on stderr.
const output = (error) => `${error.cause?.stderr ?? ""}\n${error.cause?.stdout ?? ""}`;
const missingTarget = (error) => error.code === "ANDROID_UNAVAILABLE" && /No matching elements/.test(output(error));

const sessionEnvironment = async () => (await execute("systemctl", ["--user", "show-environment"], { timeout: 5000 })).stdout;

/**
 * The X display that the emulator needs for the host GPU, or null for software rendering, which can crash the emulator.
 * At boot the server starts before the desktop session, so its own environment can lack a display that exists by now.
 */
export async function emulatorDisplay({ own = process.env.DISPLAY, session = sessionEnvironment, exists = existsSync } = {}) {
  const reachable = (display) => {
    const number = display?.match(/^:(\d+)(?:\.\d+)?$/)?.[1];
    return !!number && exists(`/tmp/.X11-unix/X${number}`);
  };
  if (reachable(own)) return own;
  const published = (await session().catch(() => "")).match(/^DISPLAY=(.+)$/m)?.[1];
  return reachable(published) ? published : null;
}

export function androidTarget(accountId, sharedUsers = process.env.ANDROID_SHARED_USERS) {
  const dedicatedPort = dedicatedPorts[accountId];
  if (!Number.isInteger(dedicatedPort)) throw new CheckError("INVALID_ACCOUNT");
  const users = sharedUsers ? sharedUsers.split(",") : [];
  const user = users[Number(accountId.at(-1)) - 1];
  if (sharedUsers && (![3, 4].includes(users.length) || !user || new Set(users).size !== users.length ||
      users.some(id => !/^(?:0|[1-9]\d{0,8})$/.test(id))))
    throw new CheckError("ANDROID_SETUP_REQUIRED");
  const port = sharedUsers ? 5572 : dedicatedPort;
  const device = sharedUsers ? "shared" : accountId;
  return {
    port: String(port), serial: `emulator-${port}`,
    avd: `cc_coupons_${device.replaceAll("-", "_")}`,
    profile: path.join(dataDir, "android", `${device}.avd`),
    ...(sharedUsers && { user }),
  };
}

export async function selectAndroidUser(adb, id) {
  const users = await adb(["shell", "pm", "list", "users"]);
  if (![...users.matchAll(/^\s*UserInfo\{(\d+):/gm)].some(([, user]) => user === id))
    throw new CheckError("ANDROID_SETUP_REQUIRED");
  const isCurrent = async () => (await adb(["shell", "am", "get-current-user"], 5000)).trim() === id;
  if (!await isCurrent()) await adb(["shell", "am", "switch-user", id]);
  const until = Date.now() + 45000;
  while (Date.now() < until) {
    if (await isCurrent()) {
      await adb(["shell", "wm", "dismiss-keyguard"]);
      const state = await adb(["shell", "am", "get-started-user-state", id], 5000).catch(() => "");
      if (state.trim() === "RUNNING_UNLOCKED")
        return { id, async assertCurrent() {
          if (!await isCurrent()) throw new CheckError("ANDROID_DEVICE_MISMATCH");
        } };
    }
    await pause(500);
  }
  throw new CheckError("TIMEOUT");
}

const couponDetail = (nodes) => nodes.some((n) => /-CouponDetail\w*$/.test(n["resource-id"] || "") || ["CouponDetail", "Detalhe do cupão"].includes(label(n)));
const isDateRange = (text) => { try { return !!parseDateRange(text); } catch { return false; } };

export function parseAndroidCoupon(nodes, brand) {
  // The observed ID identifies a field. If the app renames it, one visible text with the exact format can replace it.
  const field = (suffix, matches) => {
    const found = nodes.filter((n) => n["resource-id"]?.endsWith(suffix));
    if (found.length === 1) return label(found[0]).trim();
    const texts = found.length ? [] : [...new Set(nodes.filter((n) => visible(n) && matches(n)).map((n) => label(n).trim()))];
    if (texts.length !== 1) throw new CheckError("LAYOUT_CHANGED");
    return texts[0];
  };
  try {
    if (!couponDetail(nodes)) throw Error();
    const code = field("-VoucherCode", (n) => /^Código:\s*\d+$/u.test(label(n).trim())).match(/^Código:\s*(\d+)$/u)?.[1];
    const description = field("-ConditionsContainer", (n) => /-(?:Conditions|Condicoes|Descri)\w*$/i.test(n["resource-id"] || "") && label(n).trim()).replace(/\s+/g, " ");
    const imageLabel = field("-Image", (n) => /^Desconto \d+(?:[.,]\d+)?\s*(?:%|€)? em Cartão na marca /iu.test(label(n)));
    const amount = imageLabel.match(/^Desconto (\d+(?:[.,]\d+)?)\s*(%|€) em Cartão na marca /iu);
    const missingUnit = /^Desconto \d+(?:[.,]\d+)? em Cartão na marca .+$/iu.test(imageLabel);
    const dates = parseDateRange(field("-Date", (n) => isDateRange(label(n))));
    if (!code || !description || (!amount && !missingUnit) || !brand?.trim()) throw Error();
    const discount = amount ? amount[1].replace(".", ",") + (amount[2] === "%" ? "%" : " €") : null;
    const minimum = description.match(/(?:COMPRA|ABASTECIMENTO) SUPERIOR A (\d+(?:[,.]\d+)?)\s*(€|EUR|L)(?=\s|[.,]|$)/u);
    return {
      key: `${brand}:${code}:${dates.startDate}`, code, brand,
      title: description, description, ...dates, discount,
      discountSource: discount ? "android-accessibility" : null, imageUrl: null,
      minimumPurchase: minimum ? `Superior a ${minimum[1]} ${minimum[2] === "EUR" ? "€" : minimum[2]}` : null,
      activationRequired: null, activated: null, used: null,
    };
  } catch {
    throw new CheckError("LAYOUT_CHANGED");
  }
}

function carouselPosition(nodes, expected, opened) {
  // Without a carousel, the unique coupon codes still prove that every list entry was read.
  if (!nodes.some((n) => /^splide\d+-slide\d+$/.test(n["resource-id"] || ""))) return opened;
  const slides = nodes.filter((n) => /^splide\d+-slide\d+$/.test(n["resource-id"] || "") && !n.hidden && !n["off-screen"]);
  if (slides.length !== 1) return null;
  const slide = slides[0];
  const position = label(slide).match(/^(\d+) of (\d+)$/);
  if (position) return Number(position[2]) === expected ? Number(position[1]) : null;
  // shortcut: unlabeled slides rely on the store list total, use the carousel total if it becomes accessible again.
  if (label(slide) || !nodes.some((n) => n["resource-id"] === "VouchersList")) return null;
  return Number(slide["resource-id"].match(/-slide(\d+)$/)[1]);
}

// The nearest coupon of the carousel that was not read yet, to the right when both sides are equally near.
function nextUnread(read, position, total) {
  for (let distance = 1; distance < total; distance++)
    for (const next of [position + distance, position - distance])
      if (next >= 1 && next <= total && !read.has(next)) return next;
}

function carouselSwipe(nodes, forward) {
  const box = boxOf(nodes.find((n) => /^splide\d+-slide\d+$/.test(n["resource-id"] || "") && visible(n)));
  if (!box) return null;
  const [left, top, right, bottom] = box, y = Math.round((top + bottom) / 2);
  const [near, far] = [.1, .9].map((part) => Math.round(left + (right - left) * part));
  return forward ? [far, y, near, y] : [near, y, far, y];
}

export function couponTapRange([, top, , bottom], cardTop) {
  if (![top, bottom, cardTop].every(Number.isFinite) || cardTop <= top || cardTop >= bottom)
    throw new CheckError("LAYOUT_CHANGED");
  const margin = (bottom - top) * .05;
  return [top + margin, cardTop - margin];
}

export function couponBackPoint(node) {
  if (!node?.["resource-id"]?.endsWith("-Back") || label(node) !== "Voltar página anterior" || node.hidden || node["off-screen"])
    return null;
  const point = node.center?.match(/^\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
  const bounds = node.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
  if (!point || !bounds || ![...point, ...bounds].every(Number.isSafeInteger)) return null;
  const [x, y] = point, [left, top, right, bottom] = bounds;
  return x > left && x < right && y > top && y < bottom ? point : null;
}

export function couponNavigationSwipe(nodes, id) {
  const node = nodes.find((n) => n["resource-id"] === id);
  const bounds = (n) => n?.bounds?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/)?.slice(1).map(Number);
  const content = bounds(nodes.find((n) => n["resource-id"] === "b1-Content") ||
    nodes.find((n) => /^b\d+-Content$/.test(n["resource-id"] || "") && n.interactions?.includes("SCROLLABLE") && !n.hidden));
  if (!node || !content || content[2] <= content[0]) throw new CheckError("LAYOUT_CHANGED");
  const [left, top, right, bottom] = content;
  const [safeTop, safeBottom] = couponTapRange(content, bounds(nodes.find((n) => n["resource-id"] === "UseCardLink") ||
    nodes.find((n) => clickable(n) && label(n) === "Usar Cartão"))?.[1]);
  const center = (n) => n?.center?.match(/^\[(-?\d+),(-?\d+)\]$/)?.slice(1).map(Number) || [];
  const [x, y] = center(node);
  const tabs = storeTabs(nodes);
  const storeTab = tabs.includes(node);
  const details = couponLinks(nodes);
  const row = nodes.find((n) => /InsigniaList$/.test(n["resource-id"] || ""));
  const rowBounds = bounds(row);
  const rowY = center(row)[1];
  // Reveal the store row vertically before swiping within its horizontal viewport.
  if (storeTab && rowBounds && visible(row) && rowY > safeTop && rowY < safeBottom) {
    const start = Math.max(left, rowBounds[0]), end = Math.min(right, rowBounds[2]);
    if (end <= start) throw new CheckError("LAYOUT_CHANGED");
    const inset = (end - start) * .05;
    const reachable = (n) => {
      const [nx, ny] = center(n);
      return visible(n) && nx > start + inset && nx < end - inset && ny > safeTop && ny < safeBottom;
    };
    if (reachable(node)) return null;
    const firstVisible = tabs.findIndex(reachable);
    if (firstVisible < 0) throw new CheckError("LAYOUT_CHANGED");
    const towardsLeft = x <= start + inset || tabs.indexOf(node) < firstVisible;
    return [start + (end - start) * (towardsLeft ? .2 : .8), rowY,
      start + (end - start) * (towardsLeft ? .8 : .2), rowY].map(Math.round);
  }
  if (!storeTab && visible(node) && y > safeTop && y < safeBottom) return null;
  const links = nodes.filter((n) => tabs.includes(n) || details.includes(n));
  const firstVisible = links.findIndex((n) => n.bounds && visible(n));
  const up = storeTab || y <= safeTop || (firstVisible >= 0 && links.indexOf(node) < firstVisible);
  const swipeX = left + (right - left) * .7;
  return [swipeX, top + (bottom - top) * (up ? .35 : .65),
    swipeX, top + (bottom - top) * (up ? .65 : .35)].map(Math.round);
}

const sameControl = (node) => (candidate) => node["resource-id"] ? candidate["resource-id"] === node["resource-id"]
  : !candidate["resource-id"] && clickable(candidate) && label(candidate) === label(node);

async function navigate(device, nodes, node, predicate) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // A tap on the position just read is fast. After a failure the Android reader looks the control up again.
      await device.tap(node, nodes, { direct: attempt === 0 });
      return await device.waitFor(predicate, { timeout: 15000 });
    }
    catch (error) {
      if ((error.code !== "LAYOUT_CHANGED" && !missingTarget(error)) || attempt === 2) throw error;
      const target = sameControl(node);
      if (error.code === "LAYOUT_CHANGED" && await device.dismissChristmasPromotion?.())
        nodes = await device.waitFor(ns => predicate(ns) || ns.some(target), { timeout: 15000 });
      else nodes = await device.read();
      if (predicate(nodes)) return nodes;
      node = nodes.find(target);
      if (!node) return device.waitFor(predicate);
    }
  }
}

const normalizeBrandLabel = value => value.toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim();

// Uses the app's own Back button, or the Back key when that button is missing.
async function goBack(device, nodes, predicate) {
  const back = backControl(nodes);
  if (back) return navigate(device, nodes, back, predicate);
  if (!device.back) throw new CheckError("LAYOUT_CHANGED");
  await device.back();
  return device.waitFor(predicate, { timeout: 15000 });
}

export async function collectAndroidCoupons(device, onProgress = () => {}, { confirmedDiscount = () => null } = {}) {
  let nodes = await device.waitFor((ns) => !!couponsTab(ns));
  nodes = await navigate(device, nodes, couponsTab(nodes), (ns) => storeTabs(ns).length > 0);
  const brands = storeTabs(nodes).map(label);
  const brandKeys = new Set(brands.map(normalizeBrandLabel));
  if (!brands.length || brands.length > 30 || brandKeys.size !== brands.length || brandKeys.has(""))
    throw new CheckError("LAYOUT_CHANGED");
  const coupons = [];
  for (const brand of brands) {
    onProgress({ stage: "coupons", brand });
    const brandKey = normalizeBrandLabel(brand);
    const tab = storeTabs(nodes).find((n) => label(n) === brand);
    if (!tab) throw new CheckError("LAYOUT_CHANGED");
    let emptySince, upcomingSince, upcomingTexts;
    // The first store can be open already. Any other store must replace the list of the store before it.
    const previousTexts = brand === brands[0] ? "" : upcomingCoupons(nodes).texts;
    nodes = await navigate(device, nodes, tab, (ns) => {
      const links = couponLinks(ns);
      // An empty list can appear while the coupons load. It never replaces the saved coupons.
      if (!links.length && noCoupons(ns)) {
        emptySince ??= Date.now();
        if (Date.now() - emptySince >= 10000) throw new CheckError("UNVERIFIED_EMPTY_STATE");
      } else emptySince = undefined;
      // Upcoming coupons can appear before the current ones, so a list with only upcoming coupons must stay unchanged.
      // Every coupon still has to name this store when it opens.
      const upcoming = upcomingCoupons(ns);
      if (upcoming.only && upcoming.texts !== previousTexts) {
        if (upcoming.texts !== upcomingTexts) [upcomingSince, upcomingTexts] = [Date.now(), upcoming.texts];
        return Date.now() - upcomingSince >= 8000;
      }
      upcomingTexts = undefined;
      return links.length > 0 && ns.some((n) => {
        const description = normalizeBrandLabel(label(n));
        return description.startsWith("desconto ") && description.includes(`na marca ${brandKey}`);
      });
    });
    const expected = new Set(couponLinks(nodes).map((n) => n["resource-id"])).size;
    if (!expected || expected > 100) throw new CheckError("UNVERIFIED_EMPTY_STATE");
    onProgress({ stage: "coupons", brand, read: 0, total: expected });
    const listReady = (ns) => (storeTabs(ns).length > 0 || ns.some((n) => n["resource-id"] === "InsigniaList" || label(n) === "CouponsList")) &&
      couponLinks(ns).length === expected;
    let read = new Map(), coupon, position;
    const detailReady = (opened) => {
      let missingBackSince;
      return (ns) => {
        try {
          position = carouselPosition(ns, expected, opened);
          if (!position || position > expected) return false;
          if (!backControl(ns)) {
            // The Back key replaces a missing button only after the screen had time to finish.
            missingBackSince ??= Date.now();
            if (!device.back || Date.now() - missingBackSince < 8000) return false;
          }
          const insignia = ns.find((n) => n["resource-id"]?.endsWith("-InsigniaImage"));
          coupon = parseAndroidCoupon(ns, brand);
          const store = insignia ? label(insignia) : ns.map(label).find((text) => /^Desconto .* em Cartão na marca /iu.test(text))?.replace(/^.* na marca /iu, "");
          return !!store && normalizeBrandLabel(store).startsWith(brandKey);
        } catch { return false; }
      };
    };
    const save = async () => {
      if (!coupon.discount) {
        coupon.discount = confirmedDiscount(coupon, labelledAmount(nodes)) ?? await readAndroidDiscount(device, nodes);
        coupon.discountSource = "android-image";
      }
      read.set(position, coupon);
      onProgress({ stage: "coupons", brand, read: read.size, total: expected });
    };
    let swiping = !!device.swipe;
    for (let index = 0; index < expected && read.size < expected; index++) {
      const links = couponLinks(nodes);
      if (links.length !== expected) throw new CheckError("LAYOUT_CHANGED");
      nodes = await navigate(device, nodes, links[index], detailReady(index + 1));
      await save();
      if (swiping && expected > 1) {
        // The open coupon sits in a carousel with the others of this store, in the app's own order.
        try {
          for (let moves = 0; read.size < expected; moves++) {
            const from = position, next = nextUnread(read, from, expected);
            const swipe = carouselSwipe(nodes, next > from);
            if (!swipe || moves > expected + 2) throw new CheckError("LAYOUT_CHANGED");
            // One coupon per swipe. The carousel takes a faster swipe as a flick and can skip a coupon,
            // and a short one can fall back to the same coupon when the computer is busy.
            for (let step = Math.abs(next - from); step; step--) await device.swipe(swipe, 1000);
            const ready = detailReady();
            let unmoved = 0;
            // The same position twice means that the swipe had no effect, so the next move repeats it.
            // The same coupon under another number means that the screen is still changing.
            nodes = await device.waitFor((ns) => ready(ns) && (position === from ? ++unmoved > 1
              : read.has(position) || ![...read.values()].some((other) => other.key === coupon.key)), { timeout: 10000 });
            if (!read.has(position)) await save();
          }
        } catch (error) {
          if (error.code !== "LAYOUT_CHANGED") throw error;
          // Open every coupon from the list instead, and trust nothing that was read by swiping.
          device.note?.("swiping failed, opening the coupons one by one");
          swiping = false;
          read = new Map();
          index = -1;
          // The last screen read can be outdated now. A popup in the way is closed here, or ends the check.
          nodes = await device.waitFor((ns) => listReady(ns) || couponDetail(ns), { timeout: 15000 });
        }
      }
      // The list is only needed to open another coupon or another store.
      if ((read.size < expected || brand !== brands.at(-1)) && !listReady(nodes)) nodes = await goBack(device, nodes, listReady);
    }
    if (read.size !== expected) throw new CheckError("DUPLICATE_COUPONS");
    coupons.push(...read.values());
  }
  if (new Set(coupons.map((c) => c.key)).size !== coupons.length)
    throw new CheckError("DUPLICATE_COUPONS");
  return coupons;
}

const layoutError = (code, detail) => Object.assign(new CheckError(code), { detail });

// Handles at most one popup per screen read. Limits keep a popup that never closes from becoming a loop.
function popupCloser(device, onlyKnown) {
  const firstSeen = new Map(), closed = new Map();
  let total = 0, backs = 0;
  return async (nodes) => {
    const dialog = findDialog(nodes, { onlyKnown });
    if (!dialog) return false;
    const action = dialogAction(dialog);
    if (action.kind === "tap") {
      const count = (closed.get(dialog.key) || 0) + 1;
      if (count > 2 || ++total > 4) throw layoutError("LAYOUT_CHANGED", "a popup stayed open after it was closed");
      closed.set(dialog.key, count);
      try { await device.tap(action.node, nodes); }
      catch (error) { if (!missingTarget(error)) throw error; }
    } else {
      // Let the dialog finish drawing. Its close button can appear after its text.
      if (!firstSeen.has(dialog.key)) firstSeen.set(dialog.key, Date.now());
      if (Date.now() - firstSeen.get(dialog.key) < 3000) {
        await pause(500);
        return true;
      }
      if (action.kind === "loading") return false;
      if (action.kind === "stop") throw layoutError(action.code, action.reason);
      if (!device.back || ++backs > 1) throw layoutError("LAYOUT_CHANGED", "a popup has no safe close control");
      await device.back();
    }
    device.onPopup?.({ popup: dialog.key, action: action.reason });
    await pause(500);
    return true;
  };
}

export async function waitForAndroid(device, predicate, { timeout = 45000, manualLogin = false, keepPopups = false } = {}) {
  let until = Date.now() + timeout;
  let readError, updateDeadline, networkRetries = 0, signedOutSince;
  const closePopup = popupCloser(device, manualLogin || keepPopups);
  while (Date.now() < until) {
    let nodes;
    try {
      nodes = await device.read();
      readError = undefined;
    } catch (error) {
      if (error.code !== "TIMEOUT" && !(error.code === "ANDROID_UNAVAILABLE" &&
          /Could not obtain layout root/.test(output(error)))) throw error;
      readError = error;
      await pause(500);
      continue;
    }
    if (nodes.some(n => /ESTAMOS A ATUALIZAR A SUA APLICAÇÃO/iu.test(label(n)) && !n.hidden && !n["off-screen"])) {
      updateDeadline ??= Date.now() + 300000;
      until = Math.max(until, updateDeadline);
      readError = new CheckError("TIMEOUT");
      await pause(500);
      continue;
    }
    const offlinePage = nodes.some((n) => label(n) === "Sem ligação à internet") ||
      (nodes.some((n) => label(n) === "Ocorreu um erro!") && nodes.some((n) => label(n).startsWith("Mesmo sem ligação")));
    if (offlinePage || nodes.some((n) => /Code:\s*\((?:CECE001|OEAE001)\)/i.test(label(n)) && /connection has timed out|Não estamos a conseguir estabelecer ligação/i.test(label(n)))) {
      readError = new CheckError("NETWORK_ERROR");
      const retry = nodes.find((n) => label(n) === "Tentar Novamente" && !n.hidden && !n["off-screen"]);
      if (!retry || networkRetries++ >= 2) throw readError;
      try { await device.tap(retry, nodes); }
      catch (error) { if (!missingTarget(error)) throw error; }
      continue;
    }
    // A popup leaves the covered controls in the accessibility tree, so it goes before the readiness check.
    if (await closePopup(nodes)) continue;
    if (predicate(nodes)) return nodes;
    if (!manualLogin && (signedOut(nodes) || termsScreen(nodes))) {
      // A valid session can pass through the login page while the app opens.
      signedOutSince ??= Date.now();
      if (Date.now() - signedOutSince >= 3000)
        throw new CheckError(termsScreen(nodes) ? "APP_DECISION_REQUIRED" : "AUTH_REQUIRED");
    } else signedOutSince = undefined;
    await pause(500);
  }
  throw readError || new CheckError("LAYOUT_CHANGED");
}

const appInFront = ns => ns.some(n => n["resource-id"]?.startsWith(`${app}:id/`));
const calendarScreen = ns => ns.some(n => visible(n) && n["resource-id"] === "ChristmasCalendar");
const home = ns => !!couponsTab(ns);
const adventHome = ns => home(ns) && !calendarScreen(ns);
const bannerContainer = n => visible(n) && n["resource-id"]?.endsWith("-XmasContent");
const adventBanner = n => bannerContainer(n) &&
  n.children?.some(child => visible(child) && child.interactions?.includes("CLICKABLE") &&
    /^Natal Cartão Contin?ente - Descobrir o prémio$/u.test(label(child)));

export function androidAccountFingerprint(nodes) {
  const number = accountNumber(nodes);
  return number && createHash("sha256").update(number).digest("hex");
}

// The app can open on the calendar at launch, and it can ignore Back while the calendar loads.
async function leaveCalendar(device, nodes, left) {
  for (const step of ["in-app back", "back key", "restart", "in-app back", "back key"]) {
    const back = backControl(nodes);
    if (step === "restart") await device.restartApp();
    else if (step === "in-app back" && back) {
      try { await device.tap(back, nodes); }
      catch (error) { if (!missingTarget(error)) throw error; }
    }
    else await device.back();
    try {
      nodes = await device.waitFor(ns => left(ns) || (step === "restart" && calendarScreen(ns)),
        { timeout: step === "restart" ? 90000 : 15000 });
      if (left(nodes)) return nodes;
    } catch (error) {
      if (error.code !== "LAYOUT_CHANGED") throw error;
      nodes = await device.read();
    }
  }
  throw new CheckError("LAYOUT_CHANGED");
}

const homeOrCalendar = ns => !!profileButton(ns) || calendarScreen(ns);

export async function readAndroidAccountFingerprint(device) {
  let nodes;
  try { nodes = await device.waitFor(homeOrCalendar, { timeout: 90000 }); }
  catch (error) {
    // A cold start can stay on a black screen. One restart recovers it.
    if (error.code !== "LAYOUT_CHANGED") throw error;
    await device.restartApp();
    nodes = await device.waitFor(homeOrCalendar, { timeout: 90000 });
  }
  if (calendarScreen(nodes)) nodes = await leaveCalendar(device, nodes, ns => !!profileButton(ns) && !calendarScreen(ns));
  const profile = await navigate(device, nodes, profileButton(nodes), ns => !!androidAccountFingerprint(ns));
  const fingerprint = androidAccountFingerprint(profile);
  await goBack(device, profile, homeOrCalendar);
  return fingerprint;
}

async function readAndroidIdentities() {
  try {
    const identities = JSON.parse(await readFile(identitiesPath, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "{}";
    }));
    if (!identities || typeof identities !== "object" || Array.isArray(identities)) throw Error();
    const entries = Object.entries(identities);
    if (entries.some(([id, value]) => !Object.hasOwn(dedicatedPorts, id) || typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) ||
        new Set(Object.values(identities)).size !== entries.length) throw Error();
    return identities;
  } catch { throw new CheckError("ANDROID_SETUP_REQUIRED"); }
}

async function saveAndroidIdentity(identities, id, fingerprint) {
  const updated = { ...identities, [id]: fingerprint };
  if (new Set(Object.values(updated)).size !== Object.keys(updated).length)
    throw new CheckError("ANDROID_ACCOUNT_MISMATCH");
  const temporary = await mkdtemp(path.join(path.dirname(identitiesPath), ".identities-"));
  try {
    const staged = path.join(temporary, "identities.json");
    await writeFile(staged, JSON.stringify(updated) + "\n", { mode: 0o600 });
    await rename(staged, identitiesPath);
  } finally { await rm(temporary, { recursive: true, force: true }); }
  identities[id] = fingerprint;
}

export async function recordAndroidIdentities(accountId, onAccount = () => {}) {
  const identities = await readAndroidIdentities();
  for (const { id } of selectAccounts(accountId)) {
    onAccount(id);
    for (let attempt = 0; ; attempt++) {
      let device;
      try {
        device = await openAndroid(id, { sharedUsers: "" });
        const fingerprint = await readAndroidAccountFingerprint(device);
        await saveAndroidIdentity(identities, id, fingerprint);
        break;
      } catch (error) {
        if (attempt === 2 || !["NETWORK_ERROR", "TIMEOUT", "ANDROID_UNAVAILABLE"].includes(error.code)) throw error;
      } finally { await device?.close(); }
    }
  }
}

function adventDay(now) {
  const { year, month, day } = lisbonParts(now);
  return year === "2026" && month === "12" && Number(day) <= 24 ? Number(day) : null;
}

export async function prepareAdventCalendar(device, now) {
  if (!adventDay(now)) return;
  const unique = (ns, predicate) => {
    const matches = ns.filter(n => visible(n) && predicate(n));
    if (matches.length !== 1) throw new CheckError("LAYOUT_CHANGED");
    return matches[0];
  };
  // The home carousel loads after the coupon link. Once claimed, it renders hidden.
  let homeSince;
  let nodes = await device.waitFor(ns => {
    if (calendarScreen(ns)) return true;
    if (!home(ns)) { homeSince = undefined; return false; }
    homeSince ??= Date.now();
    return ns.some(adventBanner) || ns.some(n => n.hidden && n["resource-id"]?.endsWith("-GamingCarousel")) ||
      Date.now() - homeSince >= 15000;
  }, { timeout: 90000 });
  if (!calendarScreen(nodes)) {
    if (!nodes.some(bannerContainer)) return;
    await device.tap(unique(nodes, adventBanner), nodes);
  }
  const award = n => n["resource-id"]?.endsWith("-AwardTitleHolder") && label(n).trim();
  const close = n => n["resource-id"]?.endsWith("-CloseXmasPrize2");
  const rewardScreen = ns => calendarScreen(ns) && ns.some(n => visible(n) && award(n)) &&
    ns.some(n => visible(n) && close(n));
  nodes = await device.waitFor(ns => rewardScreen(ns) || (calendarScreen(ns) &&
    ns.some(n => visible(n) && label(n) === "Toque no dia de hoje para receber o seu presente")));
  if (!rewardScreen(nodes)) {
    const day = adventDay(now);
    if (!day) throw new CheckError("LAYOUT_CHANGED");
    const door = unique(nodes, n => n["resource-id"]?.endsWith(`-House${day}`) &&
      n.interactions?.includes("CLICKABLE") && label(n).startsWith("ChristmasCalendar?"));
    await device.tap(door, nodes);
    try { nodes = await device.waitFor(rewardScreen); }
    catch (error) {
      if (error.code !== "LAYOUT_CHANGED") throw error;
      nodes = await device.read();
      if (!rewardScreen(nodes)) {
        // A blank popup can cover the calendar. While the app is in front, a restart recovers it.
        if (!calendarScreen(nodes) && !adventHome(nodes) && !appInFront(nodes)) throw error;
        throw new CheckError("ADVENT_REWARD_UNCONFIRMED");
      }
    }
  }
  const title = label(unique(nodes, award));
  await device.tap(unique(nodes, close), nodes);
  await device.waitFor(adventHome);
  return title;
}

async function reopenHomeAfterAdvent(device) {
  await device.restartApp();
  const nodes = await device.waitFor(ns => adventHome(ns) || calendarScreen(ns), { timeout: 90000 });
  if (calendarScreen(nodes)) await leaveCalendar(device, nodes, adventHome);
}

export async function readWithAdventCalendar(device, readAccount, { onReward = () => {}, onUnconfirmed = () => {}, now } = {}) {
  if (!adventDay(now)) return readAccount(device);
  let rewardUnconfirmed = false;
  const reader = { ...device, waitFor(predicate, options) {
    return device.waitFor(nodes => {
      if (calendarScreen(nodes) || (!rewardUnconfirmed && home(nodes) && nodes.some(adventBanner)))
        throw new CheckError("ADVENT_CALENDAR");
      return predicate(nodes);
    }, options);
  } };
  for (let attempt = 0; ; attempt++) {
    if (!rewardUnconfirmed) {
      try {
        const reward = await prepareAdventCalendar(device, now);
        if (reward) onReward(reward);
      } catch (error) {
        if (error.code !== "ADVENT_REWARD_UNCONFIRMED") throw error;
        rewardUnconfirmed = true;
        onUnconfirmed();
      }
    }
    // Reset the app if a blank reward popup covers the calendar.
    if (rewardUnconfirmed) await reopenHomeAfterAdvent(device);
    try { return await readAccount(reader); }
    catch (error) {
      // Claiming a late popup returns to Home and changes the list. Restart the read there.
      if (error.code !== "ADVENT_CALENDAR" || attempt > 0) throw error;
    }
  }
}

/** The controls for one signed-in app. `adb`, `android` and `readLayout` reach the device. */
export function androidDevice({ adb, android, readLayout, capture, activeUser, serial, dismissChristmasPromotion }) {
  const userArgs = ["--user", activeUser.id];
  const names = new Set();
  let lastTree, lastName;
  // The last steps before a failure, with control IDs and screen names only.
  const steps = [];
  const note = (text) => { steps.push([Date.now(), text]); if (steps.length > 25) steps.shift(); };
  const tapPoint = (point) => adb(["shell", "input", "touchscreen", "tap", ...point.map(String)]);
  const device = {
    source: "android", capture, dismissChristmasPromotion,
    async restartApp() {
      await activeUser.assertCurrent();
      note("start app");
      await adb(["shell", "am", "force-stop", ...userArgs, app]);
      await activeUser.assertCurrent();
      await adb(["shell", "am", "start", ...userArgs, "-n", activity]);
    },
    async back() {
      await activeUser.assertCurrent();
      note("back key");
      await adb(["shell", "input", "keyevent", "KEYCODE_BACK"]);
    },
    async read() {
      await activeUser.assertCurrent();
      const tree = await readLayout();
      await activeUser.assertCurrent();
      const nodes = layoutNodes(tree);
      lastTree = tree;
      for (const name of personalWords(nodes)) names.add(name);
      const name = screenName(nodes);
      if (name !== lastName) note(`screen: ${lastName = name}`);
      return nodes;
    },
    onPopup: (event) => console.log(JSON.stringify({ event: "popup_closed", user: activeUser.id, ...event })),
    /** The last screen the reader saw, without personal data. */
    lastScreen: () => lastTree && captureScreen(lastTree, names),
    lastSteps: () => steps.map(([at, text]) => `-${Math.round((Date.now() - at) / 1000)}s ${text}`).join("\n"),
    note,
    appVersion: async () => (await adb(["shell", "dumpsys", "package", app])).match(/versionName=(\S+)/)?.[1] || null,
    waitFor: (predicate, options) => waitForAndroid(device, predicate, options),
    async swipe([x1, y1, x2, y2], ms) {
      await activeUser.assertCurrent();
      note("swipe");
      await adb(["shell", "input", "touchscreen", "swipe", ...[x1, y1, x2, y2, ms].map(String)]);
    },
    async tap(node, nodes, { direct = false } = {}) {
      await activeUser.assertCurrent();
      // Close buttons often have no ID, so the closer's own choice is tapped by its position.
      const dialog = node && nodes && findDialog(nodes);
      note(`tap ${(node?.["resource-id"] || "control without ID").replace(/\d{6,}/g, "0")}`);
      if (dialog && dialogAction(dialog).node === node) return tapPoint(center(node));
      if (node && !node["resource-id"] && clickable(node) && visible(node) && boxOf(node)) return tapPoint(center(node));
      if (!node || !/^[\w:/-]+$/.test(node["resource-id"] || "")) throw new CheckError("LAYOUT_CHANGED");
      const id = node["resource-id"];
      const isListLink = (candidates) => [...storeTabs(candidates), ...couponLinks(candidates)].some((n) => n["resource-id"] === id);
      const listLink = isListLink(nodes || [node]);
      // Only inside the coupon list. The app opens promotions over its home screen, with buttons where the tabs are.
      // Reported positions can lag behind scrolling and layout, so both of these end the direct tap below.
      direct &&= !!nodes && listLink;
      for (let attempt = 0; listLink || node.hidden || node["off-screen"]; attempt++) {
        if (attempt >= 20 || !listLink) throw new CheckError("LAYOUT_CHANGED");
        nodes ||= await device.read();
        let swipe;
        try { swipe = couponNavigationSwipe(nodes, id); }
        catch (error) {
          if (error.code !== "LAYOUT_CHANGED") throw error;
          // List entries can appear before their container has finished laying out.
          nodes = await device.read();
          direct = false;
          swipe = couponNavigationSwipe(nodes, id);
        }
        if (!swipe) break;
        await activeUser.assertCurrent();
        await adb(["shell", "input", "touchscreen", "swipe", ...swipe.map(String), "1000"]);
        nodes = undefined;
        direct = false;
      }
      await activeUser.assertCurrent();
      const point = couponBackPoint(nodes?.find((n) => n["resource-id"] === id));
      if (point) return tapPoint(point);
      if (direct && boxOf(node)) return tapPoint(center(node));
      await android(["input", `--device=${serial}`, "tap", "--wait=10000", `id=/^${id.replaceAll("/", "\\/")}$/`]);
    },
  };
  return device;
}

export async function openAndroid(accountId, { headed = false, sharedUsers, onFailure } = {}) {
  const { port, serial, avd, profile, user } = androidTarget(accountId, sharedUsers);
  const identities = user && await readAndroidIdentities();
  const expected = identities?.[accountId];
  const enrolling = headed && accountId === "account-4" &&
    ["account-1", "account-2", "account-3"].every(id => identities?.[id]);
  if (user && !expected && !enrolling) throw new CheckError("ANDROID_SETUP_REQUIRED");
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), "Android/Sdk");
  const adbPath = path.join(sdk, "platform-tools/adb");
  const cli = path.join(sdk, "cmdline-tools/latest/bin/android");
  const emulator = path.join(sdk, "emulator/emulator");
  const directory = path.join(dataDir, "android");
  const env = { ...process.env, ANDROID_HOME: sdk, ADB_MDNS: "0" };
  if (![adbPath, cli, emulator].every(existsSync)) throw new CheckError("ANDROID_SETUP_REQUIRED");
  let definition;
  try { definition = await readFile(path.join(process.env.ANDROID_AVD_HOME || path.join(os.homedir(), ".android/avd"), `${avd}.ini`), "utf8"); } catch { throw new CheckError("ANDROID_SETUP_REQUIRED"); }
  if (path.resolve(definition.match(/^path=(.+)$/m)?.[1] || "/") !== profile)
    throw new CheckError("ANDROID_DEVICE_MISMATCH");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(path.join(directory, `.check-${accountId}-`));
  let child, device, owned = false, verified = false, sequence = 0;
  const run = async (program, args, timeout = 30000) => {
    try { return (await execute(program, args, { env, timeout, maxBuffer: 2 * 1024 * 1024 })).stdout; }
    catch (error) {
      const failure = new CheckError(error.killed ? "TIMEOUT" : "ANDROID_UNAVAILABLE");
      failure.cause = error;
      throw failure;
    }
  };
  const adb = (args, timeout) => run(adbPath, ["-s", serial, ...args], timeout);
  const android = (args) => run(cli, ["--no-metrics", `--sdk=${sdk}`, ...args]);
  const isListed = async () => (await run(adbPath, ["devices"], 5000))
    .split("\n").some(line => line.startsWith(`${serial}\t`));
  const close = async () => {
    if (owned) {
      if (verified) {
        await adb(["shell", "sync"]).catch(() => {});
        await adb(["emu", "kill"]).catch(() => {});
      }
      else child?.kill("SIGTERM");
      const until = Date.now() + 20000;
      while (Date.now() < until) {
        const exited = child.exitCode !== null || child.signalCode !== null;
        if (exited && (!verified || !await isListed().catch(() => true))) break;
        await pause(250);
      }
    }
    await rm(temporary, { recursive: true, force: true });
  };
  try {
    const isOpen = await isListed();
    if (isOpen && (headed || user)) throw new CheckError("ANDROID_DEVICE_BUSY");
    if (!isOpen) {
      const display = await emulatorDisplay();
      const log = await open(path.join(directory, `${accountId}-emulator.log`), "a", 0o600);
      try {
        // Separate virtual networks avoid shared Wi-Fi conflicts between accounts.
        child = spawn(emulator, ["-avd", avd, "-port", port, "-gpu", display ? "host" : "swiftshader_indirect", "-feature", "-WiFiPacketStream", "-no-metrics", "-crash-report-mode", "never", "-no-snapshot", ...(!headed ? ["-no-window"] : []), "-no-audio", "-no-boot-anim", "-camera-back", "none", "-camera-front", "none", "-timezone", "Europe/Lisbon"], { env: { ...env, ...(display && { DISPLAY: display }) }, stdio: ["ignore", log.fd, log.fd] });
        await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
        owned = true;
      } finally { await log.close(); }
    }
    const until = Date.now() + 120000;
    while (true) {
      if (owned && (child.exitCode !== null || child.signalCode !== null)) throw new CheckError("ANDROID_UNAVAILABLE");
      const ready = await adb(["shell", "getprop", "sys.boot_completed"], 5000).catch(() => "");
      if (ready.trim() === "1") break;
      if (Date.now() >= until) throw new CheckError("TIMEOUT");
      await pause(1000);
    }
    if ((await adb(["emu", "avd", "name"])).split(/\r?\n/)[0] !== avd)
      throw new CheckError("ANDROID_DEVICE_MISMATCH");
    verified = true;
    await adb(["shell", "input", "keyevent", "KEYCODE_WAKEUP"]);
    await adb(["shell", "svc", "power", "stayon", "true"]);
    const activeUser = await selectAndroidUser(adb, user ?? "0");
    if (!(await adb(["shell", "pm", "list", "packages", "--user", activeUser.id, app])).split(/\r?\n/).includes(`package:${app}`))
      throw new CheckError("ANDROID_SETUP_REQUIRED");
    const capture = async () => {
      await activeUser.assertCurrent();
      const { stdout } = await execute(adbPath, ["-s", serial, "exec-out", "screencap", "-p"], { env, encoding: "buffer", timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
      await activeUser.assertCurrent();
      return stdout;
    };
    device = androidDevice({
      adb, android, activeUser, serial, capture,
      async readLayout() {
        const filename = path.join(temporary, `${++sequence}.json`);
        await android(["layout", "--no-idle", "--full", `--device=${serial}`, `--output=${filename}`]);
        const raw = await readFile(filename, "utf8");
        if (raw.length > 10 * 1024 * 1024) throw new CheckError("LAYOUT_CHANGED");
        return JSON.parse(raw);
      },
      async dismissChristmasPromotion() {
        // The navigation stalled. Look for the campaign's visible close button.
        const filename = path.join(temporary, `${++sequence}.png`);
        let point;
        try {
          await writeFile(filename, await capture(), { mode: 0o600 });
          point = await readImage("promotion-close", [filename], 30000);
        } catch { return false; }
        if (!point) return false;
        await activeUser.assertCurrent();
        device.note("tap close button found in the picture");
        await adb(["shell", "input", "touchscreen", "tap", ...point.map(String)]);
        return true;
      },
    });
    device.close = close;
    await device.restartApp();
    if (user) {
      device.verifyAccount = async () => {
        const fingerprint = await readAndroidAccountFingerprint(device);
        if (!expected) await saveAndroidIdentity(identities, accountId, fingerprint);
        else if (fingerprint !== expected)
          throw new CheckError("ANDROID_ACCOUNT_MISMATCH");
      };
      if (!headed) await device.verifyAccount();
    }
    return device;
  } catch (error) {
    const failure = error instanceof CheckError ? error : new CheckError("ANDROID_UNAVAILABLE");
    if (device && !headed) await recordAndroidError(accountId, device, failure, "error", { stage: "opening" }, onFailure);
    else onFailure?.({ code: failure.code, detail: null, stage: "opening", step: null, appVersion: null, screen: null });
    await close();
    throw failure;
  }
}

async function recordAndroidError(accountId, device, error, suffix, step, onFailure) {
  // The text history has no personal data. The screenshot does, so only the last two stay in the private folder.
  onFailure?.({
    code: error.code ?? error.name, detail: [error.detail, device.lastSteps?.()].filter(Boolean).join("\n") || null, stage: step.stage,
    step: [step.brand, step.total && `${step.read}/${step.total}`].filter(Boolean).join(" ") || null,
    appVersion: await device.appVersion?.().catch(() => null) ?? null,
    screen: device.lastScreen?.() ?? null,
  });
  const filename = path.join(dataDir, "android", `${accountId}-last-${suffix}`);
  // A second try fails on its own. Keep the evidence of the first one.
  for (const type of ["json", "png"])
    await rename(`${filename}.${type}`, path.join(dataDir, "android", `${accountId}-previous-${suffix}.${type}`)).catch(() => {});
  await writeFile(`${filename}.json`, JSON.stringify({
    at: new Date().toISOString(),
    code: error.code ?? error.name,
    stage: step.stage,
    stack: error.stack,
    detail: error.cause?.stderr ?? error.stderr ?? error.detail,
  }), { mode: 0o600 }).catch(() => {});
  try {
    await writeFile(`${filename}.png`, await device.capture(), { mode: 0o600 });
  } catch {}
}

export async function checkAndroid(accountId, onBalance = () => {}, onProgress = () => {}, {
  onFailure, confirmedDiscount, open = openAndroid, readBalance = readAndroidBalance,
} = {}) {
  let step = { stage: "opening" };
  const progress = (update) => { step = update; onProgress(update); };
  const device = await open(accountId, { onFailure }).catch((error) => {
    onBalance(null);
    throw error;
  });
  let reportedBalance = false;
  const readAccount = async reader => {
    progress({ stage: "balance" });
    let balance = null;
    try { balance = await readBalance(reader); }
    catch (error) {
      if (error.code === "ADVENT_CALENDAR") throw error;
      await recordAndroidError(accountId, device, error, "balance-error", step, onFailure);
    }
    reportedBalance = true;
    onBalance(balance);
    progress({ stage: "coupons" });
    return collectAndroidCoupons(reader, progress, { confirmedDiscount });
  };
  try {
    step = { stage: "advent" };
    return await readWithAdventCalendar(device, readAccount, {
      onReward: reward => console.log(JSON.stringify({ event: "advent_reward", account: accountId, reward })),
      onUnconfirmed: () => console.log(JSON.stringify({ event: "advent_reward_unconfirmed", account: accountId })),
    });
  } catch (error) {
    if (!reportedBalance) onBalance(null);
    await recordAndroidError(accountId, device, error, "error", step, onFailure);
    throw error;
  }
  finally { await device.close(); }
}

export async function authenticateAndroid(accountId, onReady = () => {}) {
  const device = await openAndroid(accountId, { headed: true });
  try {
    onReady();
    const ready = device.verifyAccount
      ? ns => homeOrCalendar(ns) &&
          ns.some(n => visible(n) && /-(CouponsLink|coupons_label)$/.test(n["resource-id"] ?? "") && label(n) === "Cupões")
      : ns => ns.some(n => /-CouponsLink$/.test(n["resource-id"] || ""));
    await device.waitFor(ready, { timeout: 15 * 60 * 1000, manualLogin: true });
    await device.verifyAccount?.();
  } finally { await device.close(); }
}
