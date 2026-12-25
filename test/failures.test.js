import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { port } from "../src/config.js";
import { captureScreen, failureScreen, listFailures, personalWords, saveFailure } from "../src/failures.js";
import { dialogAction, findDialog, id, layoutNodes } from "../src/screens.js";
import { createApp } from "../src/server.js";
import { openStore } from "../src/storage.js";

const text = (value, extra = {}) => ({ class: "android.widget.TextView", text: value, bounds: "[0,0][500,100]", ...extra });
const screen = (nodes) => [
  { type: "SYSTEM", bounds: "[0,0][1080,100]", content: [text("Mensagem de Beltrano")] },
  { type: "APPLICATION", active: true, bounds: "[0,0][1080,2400]", content: [{ "resource-id": "pt.continente.ContinenteTelemovel:id/content", bounds: "[0,0][1080,2400]", children: nodes }] },
];
const popup = (...children) => ({ "resource-id": "b40-PopupPromo", bounds: "[0,300][1080,2000]", children });

test("A saved screen keeps the structure and the wording of the app, without names, numbers or amounts", () => {
  const tree = screen([
    text("Olá, Fulana de Tal"), text("PerfilFulana"), text("1234567890123"), text("12,34 €"), text("912345678"), text("fulana@example.com"),
    text("Rua Inventada 5"), text("Código: 10000001"), text("Desconto 15 % em Cartão na marca SOL NatalEM TUDO"), text("Cupões", { "resource-id": "b1-CouponsLink" }),
    { class: "android.widget.EditText", text: "segredo", bounds: "[0,0][500,100]" },
    popup(text("Fulana, temos um desafio surpresa para 2 pessoas"), text("Participar")),
  ]);
  const saved = captureScreen(tree, new Set(personalWords(layoutNodes(tree))));
  assert.doesNotMatch(saved, /Fulana|\bTal\b|Beltrano|123|912|example|Rua|segredo|10000001|12,34/i);
  for (const kept of ["Cupões", "b1-CouponsLink", "Código: 00000000", "Desconto 00 % em Cartão na marca SOL Natal", "temos um desafio surpresa", "Participar"])
    assert.ok(saved.includes(kept), kept);
  // Without a known name, unknown words in a popup are hidden too.
  assert.doesNotMatch(captureScreen(screen([popup(text("Sicrano, veja o novo cupão"))])), /Sicrano/);
});

test("The history keeps the last 60 failures and returns a readable screen", async () => {
  const db = openStore(":memory:");
  try {
    const saved = captureScreen(screen([text("Cupões", { "resource-id": "b1-CouponsLink", interactions: ["CLICKABLE"] })]));
    for (let i = 1; i <= 65; i++) saveFailure(db, "account-1", { code: "LAYOUT_CHANGED", stage: "coupons", step: `Galp ${i}/65`, appVersion: "1.2.3", screen: i === 65 ? saved : null });
    const failures = listFailures(db);
    assert.equal(failures.length, 60);
    assert.deepEqual([failures[0].step, failures.at(-1).step], ["Galp 65/65", "Galp 6/65"]);
    assert.match(failureScreen(db, failures[0].id), /b1-CouponsLink "Cupões" \[botão\]/);
    assert.equal(failureScreen(db, failures[1].id), null);
    const server = createApp(db).listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const get = (id) => new Promise((resolve, reject) => http.get({
        port: server.address().port, path: `/api/failures/${id}/screen`, headers: { Host: `127.0.0.1:${port}` },
      }, async (response) => resolve({ status: response.statusCode, type: response.headers["content-type"], body: (await response.toArray()).join("") })).on("error", reject));
      const response = await get(failures[0].id);
      assert.match(response.type, /text\/plain/);
      assert.match(response.body, /b1-CouponsLink/);
      assert.deepEqual([(await get(failures[1].id)).status, (await get("abc")).status], [404, 404]);
    } finally { server.close(); }
  } finally { db.close(); }
});

test("The saved promotion page is a popup, and only its close button is a possible tap", async () => {
  const nodes = layoutNodes(JSON.parse(await readFile(new URL("fixtures/promotion-page.json", import.meta.url), "utf8")));
  const page = findDialog(nodes);
  const action = dialogAction(page);
  assert.deepEqual([action.kind, id(action.node)], ["tap", "b4-b9-b2-b1-Back"]);
  assert.ok(page.nodes.some((n) => id(n) === "b4-b9-btn_primary"));
  // Without its close button, the page stops the check. It never leads to the offer or to the Back key.
  assert.equal(dialogAction({ ...page, nodes: page.nodes.filter((n) => n !== action.node) }).kind, "stop");
  // The same control on a page that covers nothing belongs to that page.
  assert.equal(findDialog(nodes.map((n) => id(n) === "b4-MainContent" ? { ...n, hidden: true } : n)), null);
});
