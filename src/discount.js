import { mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { dataDir, prepareData } from "./config.js";
import { CheckError } from "./extraction.js";
import { readImage } from "./image-text.js";
import { label } from "./screens.js";

const imageLabels = (nodes) => nodes.filter((n) => /-(?:Image|VoucherCode)$/.test(n["resource-id"] || "")).map(label).join("\n");

function failureReason({ cause }) {
  if (!cause) return "image not on the screen";
  return cause.reason || (cause.code === "DISCOUNT_UNCONFIRMED" ? "no match with the label" : "no picture");
}

/** Reads the discount from the coupon's image. An unclear image gets a new picture and another try, up to `tries`. */
export async function readAndroidDiscount(device, nodes, { tries = 3, wait = 3000 } = {}) {
  const coupon = imageLabels(nodes);
  const reasons = [];
  for (let attempt = 1; ; attempt++) {
    try { return await readDiscountOnce(device, nodes, attempt > 1); }
    catch (error) {
      reasons.push(failureReason(error));
      if (attempt >= tries) throw Object.assign(error, { detail: `discount image: ${reasons.join(", ")}` });
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    // The wait also closes a popup that covers the image. The same coupon must still be open.
    if (device.waitFor) nodes = await device.waitFor((ns) => imageLabels(ns) === coupon, { timeout: 15000 });
  }
}

async function readDiscountOnce(device, nodes, cpu) {
  const images = nodes.filter(n => n["resource-id"]?.endsWith("-Image"));
  const image = images.length === 1 && images[0];
  const expected = (image?.text || image?.["content-desc"] || "").match(/^Desconto (\d+(?:[.,]\d+)?) em Cartão na marca .+$/iu)?.[1];
  const bounds = node => node?.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
  const region = bounds(image);
  const screen = bounds(nodes.find(n => n.class === "android.webkit.WebView" && !n.hidden && !n["off-screen"]));
  if (!expected || !region || !screen || image.hidden || image["off-screen"] || screen[0] !== 0 || screen[1] !== 0 ||
      ![...region, ...screen].every(Number.isSafeInteger) || region[2] <= region[0] || region[3] <= region[1] ||
      region[2] > screen[2] || region[3] > screen[3]) throw new CheckError("DISCOUNT_UNCONFIRMED");
  prepareData();
  const directory = await mkdtemp(path.join(dataDir, ".discount-"));
  try {
    const filename = path.join(directory, "screen.png");
    await writeFile(filename, await device.capture(), { mode: 0o600 });
    const { discount } = await readImage("read-discount.swift", [filename, ...region, ...screen.slice(2)], { cpu });
    const amount = discount?.match(/^(\d+(?:[.,]\d+)?)\s*(%|€)$/u);
    if (!amount || !Number.isFinite(Number(expected.replace(",", "."))) ||
        Number(amount[1].replace(",", ".")) !== Number(expected.replace(",", "."))) throw new CheckError("DISCOUNT_UNCONFIRMED");
    return amount[1].replace(".", ",") + (amount[2] === "%" ? "%" : " €");
  } catch (error) {
    throw Object.assign(new CheckError("DISCOUNT_UNCONFIRMED"), { cause: error });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
