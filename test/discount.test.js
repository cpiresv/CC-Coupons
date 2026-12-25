import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readAndroidDiscount as readWithRetries } from "../src/discount.js";

const execute = promisify(execFile);
const readAndroidDiscount = (device, nodes) => readWithRetries(device, nodes, { tries: 1 });

test("An unclear discount image gets a new picture of the same coupon, and never an unconfirmed value", { skip: process.platform !== "darwin" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cc-discount-retry-"));
  try {
    const draw = async (text) => {
      const filename = path.join(directory, `${text}.png`);
      await execute("/usr/bin/swift", ["test/fixtures/discount-image.swift", filename, text]);
      return readFile(filename);
    };
    const pictures = { clear: await draw("15%"), other: await draw("20%"), empty: await draw("") };
    const coupon = [{ class: "android.webkit.WebView", bounds: "[0,0][600,1000]" },
      { "resource-id": "coupon-Image", "content-desc": "Desconto 15.00000000 em Cartão na marca Wells", bounds: "[200,300][450,600]" },
      { "resource-id": "coupon-VoucherCode", text: "Código: 10000001" }];
    const run = async (...shown) => {
      let captures = 0;
      const device = {
        capture: async () => pictures[shown[captures++]],
        waitFor: async (predicate) => {
          assert.equal(predicate(coupon.with(2, { ...coupon[2], text: "Código: 10000002" })), false);
          assert.equal(predicate(coupon), true);
          return coupon;
        },
      };
      try { return [await readWithRetries(device, coupon, { wait: 0 }), captures]; }
      catch (error) { return [error.code, captures, error.detail.replace(/\d+ s/g, "0 s")]; }
    };
    // The second and third try use the processor only.
    assert.deepEqual(await run("empty", "clear"), ["15%", 2]);
    assert.deepEqual(await run("empty", "other", "clear"), ["15%", 3]);
    assert.deepEqual(await run("other", "empty", "other", "clear"),
      ["DISCOUNT_UNCONFIRMED", 3, "discount image: no match with the label, unclear after 0 s, no match with the label"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Image recognition confirms missing discount units and rejects mismatched, ambiguous or out-of-region amounts", { skip: process.platform !== "darwin" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cc-discount-test-"));
  try {
    const filename = path.join(directory, "screen.png");
    const image = { "resource-id": "coupon-Image", "content-desc": "DESCONTO 15.00000000 EM CARTão NA MARCA Wells Ótica", bounds: "[200,300][450,600]" };
    const screen = { class: "android.webkit.WebView", bounds: "[0,0][600,1000]" };
    const device = { capture: () => readFile(filename) };
    for (const [visible, expected, discount] of [["15%", "15.00000000", "15%"], ["75 €", "75.00000000", "75 €"], ["0,10 €", "0.10000000", "0,10 €"]]) {
      await execute("/usr/bin/swift", ["test/fixtures/discount-image.swift", filename, visible]);
      image["content-desc"] = `DESCONTO ${expected} EM CARTão NA MARCA Wells`;
      assert.equal(await readAndroidDiscount(device, [screen, image]), discount);
    }
    image["content-desc"] = "DESCONTO 15.00000000 EM CARTão NA MARCA Wells";
    await assert.rejects(readAndroidDiscount(device, [screen, image]), { code: "DISCOUNT_UNCONFIRMED" });
    for (const text of ["15", "", "15% 20%"] ) {
      await execute("/usr/bin/swift", ["test/fixtures/discount-image.swift", filename, text]);
      await assert.rejects(readAndroidDiscount(device, [screen, image]), { code: "DISCOUNT_UNCONFIRMED" });
    }
    await execute("/usr/bin/swift", ["test/fixtures/discount-image.swift", filename, "15%", "20%"]);
    await assert.rejects(readAndroidDiscount(device, [screen, image]), { code: "DISCOUNT_UNCONFIRMED" });
    for (const nodes of [[screen, image, image], [screen, { ...image, hidden: true }], [screen, { ...image, bounds: "[200,300][601,600]" }], [image]])
      await assert.rejects(readAndroidDiscount(device, nodes), { code: "DISCOUNT_UNCONFIRMED" });

    const capturedScreen = { ...screen, bounds: "[0,0][260,315]" };
    const capturedImage = { ...image, bounds: "[0,0][260,315]", "content-desc": "DESCONTO 30.00000000 EM CARTão NA MARCA Wells Ótica" };
    const capture = name => ({ capture: () => readFile(`test/fixtures/${name}.png`) });
    assert.equal(await readAndroidDiscount(capture("wells-30-captured"), [capturedScreen, capturedImage]), "30 €");
    assert.equal(await readAndroidDiscount(capture("wells-30-account3"), [capturedScreen, capturedImage]), "30 €");
    const wide = { bounds: "[0,0][263,315]" };
    assert.equal(await readAndroidDiscount(capture("wells-30-wide-dark"),
      [{ ...capturedScreen, ...wide }, { ...capturedImage, ...wide }]), "30 €");
    for (const fixture of ["wells-15-captured", "wells-30-altered-unit"])
      await assert.rejects(readAndroidDiscount(capture(fixture), [capturedScreen, capturedImage]), { code: "DISCOUNT_UNCONFIRMED" });
    capturedImage["content-desc"] = "DESCONTO 15.00000000 EM CARTão NA MARCA Wells Ótica";
    assert.equal(await readAndroidDiscount(capture("wells-15-captured"), [capturedScreen, capturedImage]), "15%");
    assert.equal(await readAndroidDiscount(capture("wells-15-account3"), [capturedScreen, capturedImage]), "15%");
    await assert.rejects(readAndroidDiscount(capture("wells-30-captured"), [capturedScreen, capturedImage]), { code: "DISCOUNT_UNCONFIRMED" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
