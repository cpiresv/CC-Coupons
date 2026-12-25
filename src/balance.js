import { mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { dataDir, prepareData } from "./config.js";
import { CheckError } from "./extraction.js";
import { readImage } from "./image-text.js";
import { bounds as boxOf, couponsTab, label, profileButton, visible } from "./screens.js";

const lifetimeSavings = (node) => visible(node) && label(node).startsWith("Já ganhou");

export function parseBalance(amount) {
  const match = typeof amount === "string" && amount.trim().match(/^(\d+|\d{1,3}(?:[.\s]\d{3})+),(\d{2})\s*€$/u);
  if (!match) throw new CheckError("BALANCE_UNCONFIRMED");
  const cents = Number(match[1].replace(/[.\s]/gu, "")) * 100 + Number(match[2]);
  if (!Number.isSafeInteger(cents)) throw new CheckError("BALANCE_UNCONFIRMED");
  return cents;
}

function homeScreen(nodes) {
  const namedScreen = nodes.find((n) => n.text === "HomePage" && visible(n));
  const signs = [nodes.some((n) => n["resource-id"] === "TooltipBalance" && visible(n)), couponsTab(nodes), profileButton(nodes)];
  if (namedScreen || !signs.some(Boolean)) return namedScreen;
  return nodes.find((n) => n.class === "android.webkit.WebView" && visible(n));
}

export function balanceBounds(nodes) {
  const bounds = (node) => node?.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
  const right = nodes.filter((n) => n["resource-id"] === "Right" && visible(n));
  const region = right.length === 1 && bounds(right[0]);
  const screen = bounds(homeScreen(nodes));
  if (!region || !screen || screen[0] !== 0 || screen[1] !== 0 ||
      ![...region, ...screen].every(Number.isSafeInteger) || region[2] <= region[0] || region[3] <= region[1] ||
      region[2] > screen[2] || region[3] > screen[3]) throw new CheckError("BALANCE_UNCONFIRMED");
  return [...region, screen[2], screen[3]];
}

const isAmount = (node) => visible(node) && /^[\d.\s]+,\d{2}\s*€$/u.test(label(node).trim());

/** The amount that the app shows as text inside the balance region. The picture must show the same amount. */
function amountInside(nodes, [left, top, right, bottom]) {
  const amounts = new Set(nodes.filter((n) => {
    const box = isAmount(n) && boxOf(n);
    return box && box[0] >= left && box[1] >= top && box[2] <= right && box[3] <= bottom;
  }).map((n) => label(n).trim()));
  return amounts.size === 1 ? [...amounts][0] : undefined;
}

// If the balance container has another name, the one amount beside the lifetime savings marks the region.
// The image must then show that same amount.
function balanceBesideSavings(nodes) {
  const savings = nodes.filter(lifetimeSavings).map(boxOf).filter(Boolean);
  const screen = boxOf(homeScreen(nodes));
  if (!screen || !savings.length) return null;
  const [, top, , bottom] = savings[0];
  const amounts = nodes.filter((n) => {
    const box = isAmount(n) && boxOf(n);
    return box && Math.abs((box[1] + box[3]) / 2 - (top + bottom) / 2) < screen[3] * .08;
  });
  if (new Set(amounts.map((n) => `${label(n)}${n.bounds}`)).size !== 1) return null;
  const [left, y1, right, y2] = boxOf(amounts[0]);
  return { bounds: [Math.max(0, left - 15), Math.max(0, y1 - 15), Math.min(screen[2], right + 15), Math.min(screen[3], y2 + 15), screen[2], screen[3]],
    amount: label(amounts[0]).trim() };
}

/** Waits for the home screen and returns where the balance is. */
export async function balanceView(device, timeout = 90000) {
  let view;
  await device.waitFor((nodes) => {
    if (!nodes.some(lifetimeSavings)) return false;
    try {
      const bounds = balanceBounds(nodes);
      view = { bounds, amount: amountInside(nodes, bounds) };
    }
    catch (error) {
      if (error.code !== "BALANCE_UNCONFIRMED") throw error;
      view = nodes.some((n) => n["resource-id"] === "Right") ? null : balanceBesideSavings(nodes);
    }
    return !!view;
  }, { timeout });
  return view;
}

export async function readAndroidBalance(device) {
  let view = await balanceView(device);
  prepareData();
  const directory = await mkdtemp(path.join(dataDir, ".balance-"));
  try {
    const screenshot = path.join(directory, "screen.png");
    const until = Date.now() + 90000;
    const reasons = [];
    for (;;) {
      const checkedAt = new Date().toISOString();
      try {
        await writeFile(screenshot, await device.capture(), { mode: 0o600 });
        const cents = parseBalance((await readImage("read-balance.swift", [screenshot, ...view.bounds, ...(view.amount ? [view.amount] : [])])).amount);
        if (view.amount && parseBalance(view.amount) !== cents) throw new CheckError("BALANCE_UNCONFIRMED");
        return { cents, checkedAt };
      } catch (error) {
        reasons.push(error.reason || error.code || "no picture");
        if (Date.now() >= until) throw Object.assign(new CheckError("BALANCE_UNCONFIRMED"),
          { cause: error, detail: `balance image, ${reasons.length} tries, last: ${reasons.slice(-3).join(", ")}` });
        // The screen capture can fail while the balance is still loading.
        await new Promise(resolve => setTimeout(resolve, 2000));
        view = await balanceView(device, Math.max(1, until - Date.now()));
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
