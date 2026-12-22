import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { selectAccounts, dataDir, root } from "./config.js";
import { lisbonParts, parseDateRange } from "./dates.js";
import { CheckError } from "./extraction.js";
import { readAndroidBalance } from "./balance.js";
import { readAndroidDiscount } from "./discount.js";

const execute = promisify(execFile);
const app = "pt.continente.ContinenteTelemovel";
const activity = `${app}/.MainActivity`;
const dedicatedPorts = { "account-1": 5558, "account-2": 5560, "account-3": 5556, "account-4": 5562 };
const identitiesPath = path.join(dataDir, "android", "account-identities.json");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const label = (node) => node.text || node["content-desc"] || "";
const visible = n => !n.hidden && !n["off-screen"];
const missingTarget = (error) => error.code === "ANDROID_UNAVAILABLE" &&
  /No matching elements/.test(error.cause?.stderr || "");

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

export function layoutNodes(tree) {
  if (!Array.isArray(tree)) throw new CheckError("LAYOUT_CHANGED");
  const nodes = [];
  const visit = (items, depth = 0) => {
    if (!Array.isArray(items) || depth > 100) throw new CheckError("LAYOUT_CHANGED");
    for (const node of items) {
      if (!node || typeof node !== "object" || nodes.length >= 20000)
        throw new CheckError("LAYOUT_CHANGED");
      nodes.push(node);
      for (const key of ["content", "children"])
        if (node[key]) visit(node[key], depth + 1);
    }
  };
  visit(tree);
  return nodes;
}

const isVoucherPopup = n => visible(n) && n["resource-id"]?.endsWith("-PopupVouchers_");
function voucherPopupClose(nodes) {
  const popups = nodes.filter(isVoucherPopup);
  if (popups.length !== 1) return null;
  const controls = layoutNodes(popups).filter(n =>
    visible(n) && n["content-desc"] === "Fechar" && n.interactions?.includes("CLICKABLE"));
  return controls.length === 1 ? controls[0] : null;
}

export function parseAndroidCoupon(nodes, brand) {
  const field = (suffix) => {
    const found = nodes.filter((n) => n["resource-id"]?.endsWith(suffix));
    if (found.length !== 1) throw new CheckError("LAYOUT_CHANGED");
    return label(found[0]).trim();
  };
  try {
    if (!nodes.some((n) => n["resource-id"]?.endsWith("-CouponDetail_WB") || label(n) === "CouponDetail")) throw Error();
    const code = field("-VoucherCode").match(/^Código:\s*(\d+)$/u)?.[1];
    const description = field("-ConditionsContainer").replace(/\s+/g, " ");
    const imageLabel = field("-Image");
    const amount = imageLabel.match(/^Desconto (\d+(?:[.,]\d+)?)\s*(%|€) em Cartão na marca /iu);
    const missingUnit = /^Desconto \d+(?:[.,]\d+)? em Cartão na marca .+$/iu.test(imageLabel);
    const dates = parseDateRange(field("-Date"));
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

function carouselPosition(nodes, expected) {
  const slides = nodes.filter((n) => /^splide\d+-slide\d+$/.test(n["resource-id"] || "") && !n.hidden && !n["off-screen"]);
  if (slides.length !== 1) return null;
  const slide = slides[0];
  const position = label(slide).match(/^(\d+) of (\d+)$/);
  if (position) return Number(position[2]) === expected ? Number(position[1]) : null;
  // shortcut: unlabeled slides rely on the store list total, use the carousel total if it becomes accessible again.
  if (label(slide) || !nodes.some((n) => n["resource-id"] === "VouchersList")) return null;
  return Number(slide["resource-id"].match(/-slide(\d+)$/)[1]);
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
  const content = bounds(nodes.find((n) => n["resource-id"] === "b1-Content"));
  if (!node || !content || content[2] <= content[0]) throw new CheckError("LAYOUT_CHANGED");
  const [left, top, right, bottom] = content;
  const [safeTop, safeBottom] = couponTapRange(content, bounds(nodes.find((n) => n["resource-id"] === "UseCardLink"))?.[1]);
  const center = (n) => n?.center?.match(/^\[(-?\d+),(-?\d+)\]$/)?.slice(1).map(Number) || [];
  const [x, y] = center(node);
  const visible = (n) => !n.hidden && !n["off-screen"];
  const storeTab = id.endsWith("-SelectInsigniaLink2");
  const row = nodes.find((n) => n["resource-id"] === "InsigniaList");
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
    const tabs = nodes.filter((n) => n["resource-id"]?.endsWith("-SelectInsigniaLink2"));
    const firstVisible = tabs.findIndex(reachable);
    if (firstVisible < 0) throw new CheckError("LAYOUT_CHANGED");
    const towardsLeft = x <= start + inset || tabs.indexOf(node) < firstVisible;
    return [start + (end - start) * (towardsLeft ? .2 : .8), rowY,
      start + (end - start) * (towardsLeft ? .8 : .2), rowY].map(Math.round);
  }
  if (!storeTab && visible(node) && y > safeTop && y < safeBottom) return null;
  const links = nodes.filter((n) => /-(seeDetail2?|SelectInsigniaLink2)$/.test(n["resource-id"] || ""));
  const firstVisible = links.findIndex((n) => n.bounds && visible(n));
  const up = storeTab || y <= safeTop || (firstVisible >= 0 && links.indexOf(node) < firstVisible);
  const swipeX = left + (right - left) * .7;
  return [swipeX, top + (bottom - top) * (up ? .35 : .65),
    swipeX, top + (bottom - top) * (up ? .65 : .35)].map(Math.round);
}

async function navigate(device, nodes, node, predicate) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await device.tap(node, nodes);
      return await device.waitFor(predicate, { timeout: 15000 });
    }
    catch (error) {
      if ((error.code !== "LAYOUT_CHANGED" && !missingTarget(error)) || attempt === 2) throw error;
      const id = node["resource-id"];
      const target = (candidate) => candidate["resource-id"] === id;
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

export async function collectAndroidCoupons(device, onProgress = () => {}) {
  let nodes = await device.waitFor((ns) => ns.some((n) => /-CouponsLink$/.test(n["resource-id"] || "")));
  nodes = await navigate(device, nodes, nodes.find((n) => /-CouponsLink$/.test(n["resource-id"] || "")), (ns) => ns.some((n) => /-SelectInsigniaLink2$/.test(n["resource-id"] || "")));
  const brands = nodes.filter((n) => /-SelectInsigniaLink2$/.test(n["resource-id"] || "")).map(label);
  const brandKeys = new Set(brands.map(normalizeBrandLabel));
  if (!brands.length || brands.length > 30 || brandKeys.size !== brands.length || brandKeys.has(""))
    throw new CheckError("LAYOUT_CHANGED");
  const coupons = [];
  for (const brand of brands) {
    onProgress({ stage: "coupons", brand });
    const brandKey = normalizeBrandLabel(brand);
    const tab = nodes.find((n) => /-SelectInsigniaLink2$/.test(n["resource-id"] || "") && label(n) === brand);
    if (!tab) throw new CheckError("LAYOUT_CHANGED");
    nodes = await navigate(device, nodes, tab, (ns) => ns.some((n) => /-seeDetail2?$/.test(n["resource-id"] || "")) && ns.some((n) => {
      const description = normalizeBrandLabel(label(n));
      return description.startsWith("desconto ") && description.includes(`na marca ${brandKey}`);
    }));
    const expected = new Set(nodes.filter((n) => /-seeDetail2?$/.test(n["resource-id"] || "")).map((n) => n["resource-id"])).size;
    if (!expected || expected > 100) throw new CheckError("UNVERIFIED_EMPTY_STATE");
    const positions = new Set();
    onProgress({ stage: "coupons", brand, read: 0, total: expected });
    for (let index = 0; index < expected; index++) {
      const links = nodes.filter((n) => /-seeDetail2?$/.test(n["resource-id"] || ""));
      if (links.length !== expected) throw new CheckError("LAYOUT_CHANGED");
      let coupon, position;
      nodes = await navigate(device, nodes, links[index], (ns) => {
        try {
          position = carouselPosition(ns, expected);
          if (!position || position > expected) return false;
          if (!ns.some((n) => n["resource-id"]?.endsWith("-Back") && label(n) === "Voltar página anterior" && !n.hidden && !n["off-screen"])) return false;
          const insignia = ns.find((n) => n["resource-id"]?.endsWith("-InsigniaImage"));
          if (!insignia || !normalizeBrandLabel(label(insignia)).startsWith(brandKey)) return false;
          coupon = parseAndroidCoupon(ns, brand);
          return true;
        } catch { return false; }
      });
      if (!coupon.discount) {
        coupon.discount = await readAndroidDiscount(device, nodes);
        coupon.discountSource = "android-image";
      }
      positions.add(position);
      coupons.push(coupon);
      onProgress({ stage: "coupons", brand, read: index + 1, total: expected });
      nodes = await navigate(device, nodes, nodes.find((n) => n["resource-id"]?.endsWith("-Back") && label(n) === "Voltar página anterior" && !n.hidden && !n["off-screen"]), (ns) => ns.some((n) => n["resource-id"] === "InsigniaList" || label(n) === "CouponsList") && ns.filter((n) => /-seeDetail2?$/.test(n["resource-id"] || "")).length === expected);
    }
    if (positions.size !== expected) throw new CheckError("DUPLICATE_COUPONS");
  }
  if (new Set(coupons.map((c) => c.key)).size !== coupons.length)
    throw new CheckError("DUPLICATE_COUPONS");
  return coupons;
}

export async function waitForAndroid(device, predicate, { timeout = 45000, manualLogin = false } = {}) {
  let until = Date.now() + timeout;
  let readError, updateDeadline, networkRetries = 0, ratingDismissals = 0, voucherDismissals = 0;
  while (Date.now() < until) {
    let nodes;
    try {
      nodes = await device.read();
      readError = undefined;
    } catch (error) {
      if (error.code !== "TIMEOUT" && !(error.code === "ANDROID_UNAVAILABLE" &&
          /Could not obtain layout root/.test(error.cause?.stderr || ""))) throw error;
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
    // The rating popup leaves the covered home controls in the accessibility tree.
    if (nodes.some((n) => label(n) === "AJUDE-NOS A MELHORAR" && !n.hidden && !n["off-screen"])) {
      const close = nodes.filter((n) => n["content-desc"] === "fechar avaliação" &&
        n.interactions?.includes("CLICKABLE") && !n.hidden && !n["off-screen"]);
      if (close.length !== 1 || ratingDismissals++ >= 2) throw new CheckError("LAYOUT_CHANGED");
      try { await device.tap(close[0], nodes); }
      catch (error) { if (!missingTarget(error)) throw error; }
      continue;
    }
    if (nodes.some(isVoucherPopup)) {
      const close = voucherPopupClose(nodes);
      if (!close || voucherDismissals++ >= 2) throw new CheckError("LAYOUT_CHANGED");
      await device.tap(close, nodes);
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
    if (predicate(nodes)) return nodes;
    if (!manualLogin && nodes.some((n) => /^(Iniciar sessão|Entrar|Número de telemóvel|Código SMS)$/iu.test(label(n))))
      throw new CheckError("AUTH_REQUIRED");
    await pause(500);
  }
  throw readError || new CheckError("LAYOUT_CHANGED");
}

const appInFront = ns => ns.some(n => n["resource-id"]?.startsWith(`${app}:id/`));
const calendarScreen = ns => ns.some(n => visible(n) && n["resource-id"] === "ChristmasCalendar");
const home = ns => ns.some(n => visible(n) && n["resource-id"]?.endsWith("-CouponsLink"));
const adventHome = ns => home(ns) && !calendarScreen(ns);
const accountAvatar = n => visible(n) && n["resource-id"] === "UserAvatar_Homepage";
const bannerContainer = n => visible(n) && n["resource-id"]?.endsWith("-XmasContent");
const adventBanner = n => bannerContainer(n) &&
  n.children?.some(child => visible(child) && child.interactions?.includes("CLICKABLE") &&
    /^Natal Cartão Contin?ente - Descobrir o prémio$/u.test(label(child)));

export function androidAccountFingerprint(nodes) {
  const sections = nodes.filter(n => visible(n) && n["resource-id"] === "Client_AccountNumber");
  if (sections.length !== 1) return null;
  const numbers = layoutNodes(sections[0].children ?? []).filter(n => visible(n) && /^\d{13}$/.test(label(n)));
  if (numbers.length !== 1) return null;
  return createHash("sha256").update(label(numbers[0])).digest("hex");
}

// The app can open on the calendar at launch, and it can ignore Back while the calendar loads.
async function leaveCalendar(device, nodes, left) {
  for (const step of ["in-app back", "back key", "restart", "in-app back", "back key"]) {
    const back = nodes.find(n => visible(n) && n["resource-id"]?.endsWith("-Back") && label(n) === "Voltar página anterior");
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

const homeOrCalendar = ns => ns.some(accountAvatar) || calendarScreen(ns);

export async function readAndroidAccountFingerprint(device) {
  let nodes;
  try { nodes = await device.waitFor(homeOrCalendar, { timeout: 90000 }); }
  catch (error) {
    // A cold start can stay on a black screen. One restart recovers it.
    if (error.code !== "LAYOUT_CHANGED") throw error;
    await device.restartApp();
    nodes = await device.waitFor(homeOrCalendar, { timeout: 90000 });
  }
  if (calendarScreen(nodes)) nodes = await leaveCalendar(device, nodes, ns => ns.some(accountAvatar) && !calendarScreen(ns));
  const profile = await navigate(device, nodes, nodes.find(accountAvatar), ns => !!androidAccountFingerprint(ns));
  const fingerprint = androidAccountFingerprint(profile);
  const back = profile.find(n => visible(n) && n["resource-id"]?.endsWith("-Back") && label(n) === "Voltar página anterior");
  if (!back) throw new CheckError("LAYOUT_CHANGED");
  await navigate(device, profile, back, ns => ns.some(accountAvatar) || calendarScreen(ns));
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

export async function openAndroid(accountId, { headed = false, sharedUsers } = {}) {
  const { port, serial, avd, profile, user } = androidTarget(accountId, sharedUsers);
  const identities = user && await readAndroidIdentities();
  const expected = identities?.[accountId];
  const enrolling = headed && accountId === "account-4" &&
    ["account-1", "account-2", "account-3"].every(id => identities?.[id]);
  if (user && !expected && !enrolling) throw new CheckError("ANDROID_SETUP_REQUIRED");
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), "Library/Android/sdk");
  const adbPath = path.join(sdk, "platform-tools/adb");
  const cli = path.join(sdk, "cmdline-tools/latest/bin/android");
  const emulator = path.join(sdk, "emulator/emulator");
  const directory = path.join(dataDir, "android");
  const env = { ...process.env, ANDROID_HOME: sdk, ADB_MDNS: "0" };
  if (!env.JAVA_HOME) env.JAVA_HOME = ["/opt/homebrew", "/usr/local"].map((p) => `${p}/opt/openjdk/libexec/openjdk.jdk/Contents/Home`).find(existsSync);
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
      const log = await open(path.join(directory, `${accountId}-emulator.log`), "a", 0o600);
      try {
        // Separate virtual networks avoid shared Wi-Fi conflicts between accounts.
        child = spawn(emulator, ["-avd", avd, "-port", port, "-gpu", "host", "-feature", "-WiFiPacketStream", "-no-metrics", "-crash-report-mode", "never", "-no-snapshot", ...(!headed ? ["-no-window"] : []), "-no-audio", "-no-boot-anim", "-camera-back", "none", "-camera-front", "none", "-timezone", "Europe/Lisbon"], { env, stdio: ["ignore", log.fd, log.fd] });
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
    const userArgs = ["--user", activeUser.id];
    if (!(await adb(["shell", "pm", "list", "packages", ...userArgs, app])).split(/\r?\n/).includes(`package:${app}`))
      throw new CheckError("ANDROID_SETUP_REQUIRED");
    const restartApp = async () => {
      await activeUser.assertCurrent();
      await adb(["shell", "am", "force-stop", ...userArgs, app]);
      await activeUser.assertCurrent();
      await adb(["shell", "am", "start", ...userArgs, "-n", activity]);
    };
    await restartApp();
    device = {
      source: "android", close, restartApp,
      async back() {
        await activeUser.assertCurrent();
        await adb(["shell", "input", "keyevent", "KEYCODE_BACK"]);
      },
      async read() {
        await activeUser.assertCurrent();
        const filename = path.join(temporary, `${++sequence}.json`);
        await android(["layout", "--no-idle", "--full", `--device=${serial}`, `--output=${filename}`]);
        await activeUser.assertCurrent();
        const raw = await readFile(filename, "utf8");
        if (raw.length > 10 * 1024 * 1024) throw new CheckError("LAYOUT_CHANGED");
        return layoutNodes(JSON.parse(raw));
      },
      waitFor: (predicate, options) => waitForAndroid(device, predicate, options),
      async tap(node, nodes) {
        await activeUser.assertCurrent();
        if (node?.["content-desc"] === "fechar avaliação" && node.interactions?.includes("CLICKABLE") && !node.hidden && !node["off-screen"])
          return android(["input", `--device=${serial}`, "tap", "--wait=10000", "desc=/^fechar avaliação$/,clickable=true"]);
        if (node?.["content-desc"] === "Fechar" && nodes && voucherPopupClose(nodes) === node) {
          const bounds = node.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
          if (!bounds || !bounds.every(Number.isSafeInteger) || bounds[2] - bounds[0] < 2 || bounds[3] - bounds[1] < 2)
            throw new CheckError("LAYOUT_CHANGED");
          const [left, top, right, bottom] = bounds;
          const point = [left + Math.floor((right - left) / 2), top + Math.floor((bottom - top) / 2)];
          return adb(["shell", "input", "touchscreen", "tap", ...point.map(String)]);
        }
        if (!node || !/^[\w:/-]+$/.test(node["resource-id"] || "")) throw new CheckError("LAYOUT_CHANGED");
        const id = node["resource-id"];
        const listLink = /-(seeDetail2?|SelectInsigniaLink2)$/.test(id);
        for (let attempt = 0; listLink || node.hidden || node["off-screen"]; attempt++) {
          if (attempt >= 20 || !/-(seeDetail2?|SelectInsigniaLink2)$/.test(id)) throw new CheckError("LAYOUT_CHANGED");
          nodes ||= await device.read();
          let swipe;
          try { swipe = couponNavigationSwipe(nodes, id); }
          catch (error) {
            if (error.code !== "LAYOUT_CHANGED") throw error;
            // List entries can appear before their container has finished laying out.
            nodes = await device.read();
            swipe = couponNavigationSwipe(nodes, id);
          }
          if (!swipe) break;
          await activeUser.assertCurrent();
          await adb(["shell", "input", "touchscreen", "swipe", ...swipe.map(String), "1000"]);
          nodes = undefined;
        }
        await activeUser.assertCurrent();
        const point = couponBackPoint(nodes?.find((n) => n["resource-id"] === id));
        if (point) return adb(["shell", "input", "touchscreen", "tap", ...point.map(String)]);
        await android(["input", `--device=${serial}`, "tap", "--wait=10000", `id=/^${node["resource-id"].replaceAll("/", "\\/")}$/`]);
      },
      async capture() {
        await activeUser.assertCurrent();
        const { stdout } = await execute(adbPath, ["-s", serial, "exec-out", "screencap", "-p"], { env, encoding: "buffer", timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
        await activeUser.assertCurrent();
        return stdout;
      },
      async dismissChristmasPromotion() {
        // The navigation stalled. Look for the campaign's visible close button.
        const filename = path.join(temporary, `${++sequence}.png`);
        let point;
        try {
          await writeFile(filename, await device.capture(), { mode: 0o600 });
          const { stdout } = await execute("/usr/bin/swift", [path.join(root, "src/find-promotion-close.swift"), filename], { timeout: 10000, maxBuffer: 1024 });
          point = JSON.parse(stdout);
        } catch { return false; }
        if (!point) return false;
        await activeUser.assertCurrent();
        await adb(["shell", "input", "touchscreen", "tap", ...point.map(String)]);
        return true;
      },
    };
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
    if (device && !headed && failure.code === "LAYOUT_CHANGED")
      await recordAndroidError(accountId, device, failure, "error", "opening");
    await close();
    throw failure;
  }
}

async function recordAndroidError(accountId, device, error, suffix, stage) {
  const filename = path.join(dataDir, "android", `${accountId}-last-${suffix}`);
  await writeFile(`${filename}.json`, JSON.stringify({
    at: new Date().toISOString(),
    code: error.code ?? error.name,
    stage,
    stack: error.stack,
    detail: error.cause?.stderr ?? error.stderr,
  }), { mode: 0o600 }).catch(() => {});
  try {
    await writeFile(`${filename}.png`, await device.capture(), { mode: 0o600 });
  } catch {}
}

export async function checkAndroid(accountId, onBalance = () => {}, onProgress = () => {}) {
  const device = await openAndroid(accountId).catch((error) => {
    onBalance(null);
    throw error;
  });
  let reportedBalance = false;
  const readAccount = async reader => {
    onProgress({ stage: "balance" });
    let balance = null;
    try { balance = await readAndroidBalance(reader); }
    catch (error) {
      if (error.code === "ADVENT_CALENDAR") throw error;
      await recordAndroidError(accountId, device, error, "balance-error", "balance");
    }
    reportedBalance = true;
    onBalance(balance);
    onProgress({ stage: "coupons" });
    return collectAndroidCoupons(reader, onProgress);
  };
  try {
    return await readWithAdventCalendar(device, readAccount, {
      onReward: reward => console.log(JSON.stringify({ event: "advent_reward", account: accountId, reward })),
      onUnconfirmed: () => console.log(JSON.stringify({ event: "advent_reward_unconfirmed", account: accountId })),
    });
  } catch (error) {
    if (!reportedBalance) onBalance(null);
    await recordAndroidError(accountId, device, error, "error", reportedBalance ? "coupons" : "advent");
    throw error;
  }
  finally { await device.close(); }
}

export async function authenticateAndroid(accountId, onReady = () => {}) {
  const device = await openAndroid(accountId, { headed: true });
  try {
    onReady();
    const ready = device.verifyAccount
      ? ns => (ns.some(accountAvatar) || calendarScreen(ns)) &&
          ns.some(n => visible(n) && /-(CouponsLink|coupons_label)$/.test(n["resource-id"] ?? "") && label(n) === "Cupões")
      : ns => ns.some(n => /-CouponsLink$/.test(n["resource-id"] || ""));
    await device.waitFor(ready, { timeout: 15 * 60 * 1000, manualLogin: true });
    await device.verifyAccount?.();
  } finally { await device.close(); }
}
