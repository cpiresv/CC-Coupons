import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountNumber, el, offers, popup, readSimulatedBalance, Simulator } from "./simulator.js";

const directory = mkdtempSync(path.join(os.tmpdir(), "cc-simulator-"));
process.env.DATA_DIR = directory;
after(() => rmSync(directory, { recursive: true, force: true }));
mock.module("../src/notifications.js", { namedExports: { flushNotifications: async () => {} } });
const { checkAndroid, readAndroidAccountFingerprint } = await import("../src/android.js");
const { runChecks } = await import("../src/monitor.js");
const { openStore } = await import("../src/storage.js");
const { listFailures, failureScreen } = await import("../src/failures.js");

const X = [889, 420, 1010, 551], left = [107, 1750, 500, 1850], right = [560, 1750, 973, 1850], wide = [107, 1750, 973, 1850];
const dialog = "android.app.AlertDialog";
const accept = (sim) => sim.pressed.push("ACCEPTED");
const everywhere = (build, options) => (sim) => sim.popupOn("home", build, options);

// Changes nodes of the drawn tree, but keeps their reaction to taps.
const change = (node, fields) => {
  const next = { ...node, ...fields };
  if (node.on) Object.defineProperty(next, "on", { value: node.on, enumerable: false });
  return next;
};
const editNodes = (edit) => (tree) => {
  const copy = (node) => edit(change(node, Object.fromEntries(["content", "children"].filter((key) => node[key])
    .map((key) => [key, node[key].map(copy).filter(Boolean)]))));
  return tree.map(copy).filter(Boolean);
};
const rename = (pattern, replacement) => editNodes((n) => pattern.test(n["resource-id"] || "") ? change(n, { "resource-id": n["resource-id"].replace(pattern, replacement) }) : n);
const relabel = (from, to) => editNodes((n) => n["content-desc"] === from ? change(n, { "content-desc": to }) : n);
const drop = (pattern) => editNodes((n) => pattern.test(n["resource-id"] || "") || pattern.test(n["content-desc"] || "") ? null : n);
const move = (pattern, box) => editNodes((n) => pattern.test(n["resource-id"] || "") ? change(n, { bounds: el(null, "", box).bounds, center: el(null, "", box).center }) : n);
const both = (...changes) => (tree) => changes.reduce((result, change) => change(result), tree);
const showOn = (screen, change) => (tree, sim) => sim.screen === screen ? change(tree) : tree;

const native = (title, message, buttons) => (sim, close) => ({ type: "APPLICATION", active: true, bounds: "[60,800][1020,1600]", content: [
  el("android:id/parentPanel", "", [60, 800, 1020, 1600], { modal: true, children: [
    el("android:id/alertTitle", title, [100, 850, 900, 950]), el("android:id/message", message, [100, 960, 980, 1300]),
    ...buttons.map(([text, effect], i) => el(`android:id/button${i + 1}`, text, [100 + i * 440, 1400, 500 + i * 440, 1550], {
      on: () => { sim.pressed.push(text); if (effect === accept) accept(sim); close(); } })),
  ] })] });

// As recorded on 25 December 2026: the page has no popup name, and the offer button lies over the tab bar.
const promotionPage = (buttons) => popup("b4-$b9", ["O ANO AO SEU JEITO"], [...buttons, ["Ver Aqui", [63, 2226, 1018, 2338], accept]], { box: [0, 0, 1080, 2400] });
const closePage = ["fechar página", [0, 147, 118, 265], "close", { id: "b4-b9-b2-b1-Back", icon: "\ue900" }];

const ok = { result: "ok", tries: 1 }, second = { result: "ok", tries: 2 };
const stops = (result, tries = 2) => ({ result, tries });
const breakages = {
  // New popups
  "nothing is broken": [() => {}, { ...ok, opened: 3 }],
  "popup with a labelled close icon": [everywhere(popup("b40-PopupPromo", ["Novidade", "Conheça a nova campanha"], [["Fechar", X], ["Participar", wide, accept]])), ok],
  "popup where the close icon has only an ID": [everywhere(popup("b41-ModalCampaign", ["Campanha de inverno"], [["", X, "close", { id: "b41-CloseBtn", icon: "\ue981" }], ["Subscrever", wide, accept]])), ok],
  "dialog with Agora não": [everywhere(popup("b42-x", ["Quer receber ofertas?"], [["Ativar", left, accept], ["Agora não", right]], { cls: dialog })), ok],
  "dialog with Mais tarde and a close icon": [everywhere(popup("b42-x", ["Adira ao plano"], [["Aderir", left, accept], ["Mais tarde", right], ["Fechar", X]], { cls: dialog })), ok],
  "rating dialog as recorded": [everywhere(popup("b34-b11", ["AJUDE-NOS A MELHORAR", "Como classifica a sua experiência com a App?"], [["fechar avaliação", X], ["", [315, 1577, 388, 1656], accept], ["Avaliar", wide, accept]], { cls: dialog })), ok],
  "exclusive coupon popup as recorded": [everywhere(popup("b36-PopupVouchers_", ["NOVO CUPÃO EXCLUSIVO APP!", "Descubra os seus novos cupões exclusivos."], [["Fechar", [897, 364, 947, 435]]], { box: [0, 0, 1080, 2400] })), ok],
  "exclusive coupon popup on the coupon list": [(sim) => sim.popupOn("list", popup("b36-PopupVouchers_", ["NOVO CUPÃO EXCLUSIVO APP!"], [["Fechar", X]])), ok],
  "popup on a coupon": [(sim) => sim.popupOn("detail", popup("b44-PopupTip", ["Sabia que pode arquivar?"], [["Fechar", X], ["Arquivar", wide, accept]])), ok],
  "popup on the profile": [(sim) => sim.popupOn("profile", popup("b45-ProfileModal", ["Complete o seu perfil"], [["Completar", left, accept], ["Agora não", right]])), ok],
  "bottom sheet that opens by itself": [everywhere(popup("BottomSheetBalance", ["Carregue o seu cartão"], [["Carregar", left, accept], ["Mais tarde", right]], { box: [0, 1200, 1080, 2400] })), ok],
  "tooltip tour": [everywhere(popup("b4-b8-b1-InAppsCommunication", ["Novo menu"], [["Seguinte", left, accept], ["Saltar", right]])), ok],
  "popup that appears late": [everywhere(popup("b40-PopupPromo", ["Novidade"], [["Fechar", X]]), { delay: 6000 }), ok],
  "popup whose close button appears after its text": [everywhere((sim, close) => popup("b40-PopupPromo", ["Novidade"], Date.now() - (sim.seen ??= Date.now()) > 1500 ? [["Fechar", X]] : [["Participar", wide, accept]])(sim, close)), ok],
  "popup with small print about terms": [everywhere(popup("b40-PopupPromo", ["Ganhe prémios", "Consulte os termos e condições"], [["Fechar", X], ["Participar", wide, accept]])), ok],
  "popup in English": [everywhere(popup("b40-PopupPromo", ["New feature"], [["Not now", left], ["Try it", right, accept]])), ok],
  "popup with only an OK button": [everywhere(popup("b40-Popup", ["Informação importante"], [["OK", wide, accept]])), ok],
  "confirmation to sign out": [everywhere(popup("b46-x", ["Quer terminar a sua sessão agora?"], [["Terminar", left, accept], ["Manter", right, accept]], { cls: dialog })), ok],
  "offer to buy": [everywhere(popup("b47-PopupStore", ["Subscreva por 2,99 €"], [["Comprar já", left, accept], ["Não, obrigado", right]])), ok],
  "shaded background that is also called Fechar": [everywhere(popup("b48-Modal", ["Campanha"], [["Fechar", [0, 0, 1080, 2400]], ["Ativar", [300, 1000, 800, 1400], accept], ["Fechar", X]], { box: [0, 0, 1080, 2400] })), ok],
  "full-screen promotion page as recorded": [everywhere(promotionPage([closePage])), ok],
  "full-screen promotion page that appears late": [everywhere(promotionPage([closePage]), { delay: 7000 }), ok],
  "full-screen promotion page that never closes": [everywhere(promotionPage([[closePage[0], closePage[1], "stay", closePage[3]]]), { times: 9 }), stops("LAYOUT_CHANGED")],

  // Several popups
  "two popups one after the other": [(sim) => sim.popupOn("home", popup("b40-PopupPromo", ["Novidade"], [["Fechar", X]])).popupOn("home", popup("b42-x", ["Avalie"], [["Avaliar", left, accept], ["Agora não", right]], { cls: dialog }), { delay: 2500 }), ok],
  "two popups at the same time": [(sim) => sim.popupOn("home", popup("b40-PopupPromo", ["Novidade"], [["Fechar", X]])).popupOn("home", popup("b41-ModalOther", ["Outra novidade"], [["Fechar", X]])), ok],
  "a popup on every screen": [(sim) => { for (const screen of ["home", "profile", "list", "detail"]) sim.popupOn(screen, popup("b40-PopupPromo", ["Novidade"], [["Fechar", X]]), { times: 3 }); }, ok],

  // System dialogs
  "system dialog with Agora não": [everywhere(native("Avaliar a app", "Quer avaliar?", [["Avaliar", accept], ["Agora não"]])), ok],
  "permission for notifications": [everywhere((sim, close) => ({ type: "APPLICATION", active: true, bounds: "[60,800][1020,1600]", content: [
    el("com.android.permissioncontroller:id/grant_dialog", "", [60, 800, 1020, 1600], { modal: true, children: [
      el("com.android.permissioncontroller:id/permission_message", "Permitir que a app envie notificações?", [100, 850, 980, 1000]),
      el("com.android.permissioncontroller:id/permission_allow_button", "Permitir", [100, 1100, 980, 1250], { on: () => accept(sim) }),
      el("com.android.permissioncontroller:id/permission_deny_button", "Não permitir", [100, 1300, 980, 1450], { on: () => { sim.pressed.push("Não permitir"); close(); } })] })] })), ok],
  "connection error with Tentar Novamente": [everywhere(native("Erro", "Code:(CECE001) The connection has timed out", [["Tentar Novamente"]])), ok],

  // Updates
  "optional app update": [everywhere(popup("b50-UpdateModal", ["Nova versão disponível"], [["Atualizar", left, accept], ["Mais tarde", right]])), ok],
  "optional update from Google Play": [everywhere((sim, close) => ({ type: "APPLICATION", active: true, bounds: "[0,0][1080,2400]", content: [
    el(null, "", [0, 0, 1080, 2400], { modal: true, children: [el(null, "Atualização disponível", [100, 300, 900, 400]),
      el(null, "Atualizar", left, { on: () => accept(sim) }), el(null, "Não, obrigado", right, { on: () => { sim.pressed.push("Não, obrigado"); close(); } })] })] })), ok],
  "forced app update": [everywhere(popup("b50-UpdateModal", ["Atualização obrigatória"], [["Atualizar", wide, accept]]), { times: 9 }), stops("APP_UPDATE_REQUIRED", 1)],
  "update screen of the app": [(sim) => sim.alter((tree, s) => s.launches === 1 && Date.now() < (s.updateUntil ??= Date.now() + 100000) ? [{ type: "APPLICATION", active: true, bounds: "[0,0][1080,2400]", content: [el(null, "ESTAMOS A ATUALIZAR A SUA APLICAÇÃO", [0, 900, 1080, 1100])] }] : tree), ok],

  // Dialogs that need Carlos
  "new terms with only Aceitar": [everywhere(popup("b51-TermsModal", ["Atualizámos a Política de Privacidade"], [["Aceitar", wide, accept]]), { times: 9 }), stops("APP_DECISION_REQUIRED")],
  "new terms with Aceitar and a close icon": [everywhere(popup("b51-TermsModal", ["Novos termos e condições"], [["Aceito", wide, accept], ["Fechar", X]]), { times: 9 }), stops("APP_DECISION_REQUIRED")],
  "popup with two different close buttons": [everywhere(popup("b52-Popup", ["Escolha"], [["Fechar", X], ["Fechar", left]]), { times: 9 }), stops("LAYOUT_CHANGED")],
  "popup that never closes": [everywhere(popup("b53-Popup", ["Preso"], [["Fechar", X, "stay"]]), { times: 9 }), stops("LAYOUT_CHANGED")],
  "popup without close button that ignores Back": [everywhere((sim, close) => Object.assign(popup("b54-Popup", ["Responda"], [["Responder", wide, accept]])(sim, close), { stubborn: true }), { times: 9 }), stops("LAYOUT_CHANGED")],

  // Session
  "session lost at the start": [(sim) => { sim.session = false; }, stops("AUTH_REQUIRED", 1)],
  "session lost while reading": [(sim) => { const go = sim.go; sim.go = (screen) => go.call(sim, sim.listed && screen === "detail" ? "login" : screen); sim.listed = true; }, stops("AUTH_REQUIRED", 1)],
  "session expired in a dialog": [everywhere(popup("b55-x", ["A sua sessão expirou"], [["OK", wide, accept]], { cls: dialog }), { times: 9 }), stops("AUTH_REQUIRED", 1)],
  "security check": [(sim) => sim.alter(() => [{ type: "APPLICATION", active: true, bounds: "[0,0][1080,2400]", content: [el(null, "Verificação de segurança", [100, 300, 900, 400], { on: () => {} }), el(null, "Não sou um robô", [100, 900, 900, 1000], { on: () => {} })] }]), stops("AUTH_REQUIRED", 1)],
  "login page that only passes by": [(sim) => { sim.session = false; const page = sim.page; sim.page = () => { if (sim.screen === "login" && Date.now() > (sim.passes ??= Date.now() + 2000)) { sim.session = true; sim.go("home"); } return page.call(sim); }; }, ok],

  // Moved and renamed controls
  "coupon tab with another ID": [(sim) => sim.alter(rename(/-CouponsLink$/, "-VouchersTab")), ok],
  "coupon tab with another name": [(sim) => sim.alter(relabel("Cupões", "Os meus cupões")), ok],
  "coupon tab moved to the top": [(sim) => sim.alter(move(/-CouponsLink$/, [800, 300, 1070, 330])), ok],
  "coupon tab with another ID and name": [(sim) => sim.alter(both(rename(/-CouponsLink$/, "-Tab9"), relabel("Cupões", "Ofertas"))), stops("LAYOUT_CHANGED")],
  "store tabs with another ID": [(sim) => sim.alter(rename(/-SelectInsigniaLink2$/, "-StoreTab")), ok],
  "coupon links with another ID": [(sim) => sim.alter(rename(/-seeDetail$/, "-OpenCoupon")), ok],
  "coupon links with another name": [(sim) => sim.alter(relabel("Saiba mais", "Ver detalhe")), ok],
  "list container with another ID": [(sim) => sim.alter(rename(/^b1-Content$/, "b7-Content")), ok],
  "card button with another ID": [(sim) => sim.alter(rename(/^UseCardLink$/, "CardAction")), ok],
  "profile button with another ID": [(sim) => sim.alter(rename(/^UserAvatar_Homepage$/, "HeaderImage")), ok],
  "Back button with another name": [(sim) => sim.alter(relabel("Voltar página anterior", "Voltar")), ok],
  "Back button missing": [(sim) => sim.alter(drop(/-Back$/)), ok],
  "coupon fields with other IDs": [(sim) => sim.alter(both(rename(/-VoucherCode$/, "-CodeText"), rename(/-b6-Date$/, "-Validity"), rename(/-b9-ConditionsContainer$/, "-Description"), rename(/-b8-Image$/, "-Picture"))), ok],
  "coupon without a store badge": [(sim) => sim.alter(drop(/-InsigniaImage$/)), ok],
  "coupon without a carousel": [(sim) => sim.alter(rename(/^splide13-slide0\d$/, "Card")), ok],
  "first coupon of the list in the middle of the carousel": [(sim) => { sim.order = (i, total) => (i + 2) % total; }, { ...ok, opened: 3 }],
  "swipe that skips a coupon": [(sim) => { sim.swipeStep = (count) => count === 1 ? 2 : 1; }, { ...ok, opened: 3 }],
  "swipe without effect": [(sim) => { sim.swipeStep = (count) => count === 2 ? 0 : 1; }, { ...ok, opened: 3 }],
  "carousel that stops moving halfway": [(sim) => { sim.swipeStep = (count) => count < 3 ? 1 : 0; }, { ...ok, opened: 10 }],
  "popup over the Back button during a swipe": [(sim) => { sim.swipeStep = () => {
    const page = popup("b56-Popup", ["Campanha"], [["Fechar", X, "stay"], ["Ativar", [0, 144, 118, 262], accept]], { box: [0, 0, 1080, 2400] });
    sim.popups.push({ from: 0, build: page });
    return 0;
  }; }, stops("LAYOUT_CHANGED")],
  "balance container with another ID": [(sim) => sim.alter(both(rename(/^Right$/, "Amount"), rename(/^TooltipBalance$/, "Wallet"), rename(/^BottomLeft$/, "Savings"))), ok],
  "account number section with another ID": [(sim) => sim.alter(rename(/^Client_AccountNumber$/, "CardNumber")), ok],
  "coupon code missing": [(sim) => sim.alter(drop(/^(?:Código:|.*-VoucherCode$)/)), stops("LAYOUT_CHANGED")],
  "coupon date in a new format": [(sim) => sim.alter(relabel("de 20 de dezembro de 2026 a 3 de janeiro de 2027", "20/12 - 03/01")), stops("LAYOUT_CHANGED")],

  // Upcoming coupons
  "store with only upcoming coupons as recorded": [(sim) => { sim.upcoming = (brand) => brand === "Continente"; }, ok],
  "current and upcoming coupons in one store": [(sim) => { sim.upcoming = (brand, i) => i > 0; }, ok],
  "only upcoming coupons and stores that change slowly": [(sim) => { sim.upcoming = () => true; sim.tabDelay = 5000; }, { ...ok, opened: 3 }],
  "upcoming coupons that appear before the current ones": [(sim) => { sim.upcoming = (brand, i) => i > 0; sim.currentDelay = 5000; }, ok],
  "only upcoming coupons and a store that never opens": [(sim) => { sim.upcoming = () => true; sim.selectStore = () => {}; }, stops("LAYOUT_CHANGED")],

  // Slow and empty screens
  "slow home": [(sim) => sim.slow("home", 20000), ok],
  "slow list and details": [(sim) => sim.slow("list", 5000).slow("detail", 4000), ok],
  "black screen at the first start": [(sim) => sim.alter((tree, s) => s.launches === 1 ? [] : tree), ok],
  "broken layout during the first try": [(sim) => { sim.brokenTry = 1; sim.alter((tree, s) => s.tries === 1 && s.screen === "list" ? drop(/InsigniaList|SelectInsignia/)(tree) : tree); }, second],
  "empty coupon list during the first try": [(sim) => sim.alter((tree, s) => s.tries === 1 && s.screen === "list" ? both(drop(/-cupons$/), relabel("Cupões", "Não existem cupões"))(tree) : tree), second],
  "coupon list that stays empty": [(sim) => sim.alter(showOn("list", (tree) => both(drop(/-cupons$/), relabel("Cupões", "Não existem cupões"))(tree))), stops("UNVERIFIED_EMPTY_STATE")],
  "home without any known control": [(sim) => sim.alter(showOn("home", () => [{ type: "APPLICATION", active: true, bounds: "[0,0][1080,2400]", content: [el(null, "Bem-vindo à nova app", [100, 300, 900, 400])] }])), stops("LAYOUT_CHANGED")],
};

// Time runs in steps while the reader waits, so slow screens do not slow down the test.
async function inSimulatedTime(t, work) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-26T09:00:00Z") });
  let finished = false;
  const run = work().finally(() => { finished = true; });
  while (!finished) {
    t.mock.timers.tick(500);
    await new Promise(setImmediate);
  }
  t.mock.timers.reset();
  return run;
}

const allCodes = Object.values(offers).flat().map(([code]) => code).sort();
const forbidden = /ACCEPTED|Comprar|Usar Cartão|Selecionar|Arquivar|Carregar saldo|Avançar|login field|Terminar|Ver Aqui|Aceit|Subscrever|Ativar/;

for (const [name, [breakApp, expected]] of Object.entries(breakages)) {
  test(`Simulated app: ${name}`, async (t) => {
    const db = openStore(":memory:");
    const sim = new Simulator();
    sim.tries = 0;
    breakApp(sim);
    const check = (id, onBalance, onProgress, options) => {
      sim.tries++;
      return checkAndroid(id, onBalance, onProgress, {
        ...options,
        async open(_id, { onFailure }) {
          try { return await sim.open(readAndroidAccountFingerprint); }
          catch (error) {
            onFailure({ code: error.code, detail: [error.detail, error.device.lastSteps()].filter(Boolean).join("\n"), stage: "opening", screen: error.device.lastScreen() });
            throw error;
          }
        },
        readBalance: (device) => readSimulatedBalance(device, sim),
      });
    };
    try {
      const [result] = await inSimulatedTime(t, () => runChecks(db, "account-1", { check }));
      const failures = listFailures(db);
      assert.equal(result.ok ? "ok" : result.code, expected.result, JSON.stringify({ failures, taps: sim.tapLog.slice(-6) }));
      assert.equal(sim.tries, expected.tries);
      if (expected.opened) assert.equal(sim.opened, expected.opened);
      assert.ok(!sim.pressed.some((control) => forbidden.test(control)), `The reader pressed ${sim.pressed}`);
      if (result.ok) {
        assert.deepEqual(db.prepare("SELECT json_extract(payload,'$.code') AS code FROM coupons ORDER BY code").all().map((row) => row.code), allCodes);
        assert.equal(db.prepare("SELECT cents FROM account_balances").get().cents, 1234);
        assert.equal(failures.length, expected.tries - 1);
        assert.ok(failures.every((failure) => failure.recovered));
      } else {
        assert.equal(failures.length, expected.tries);
        assert.ok(failures.every((failure) => failure.code === expected.result && !failure.recovered));
        assert.equal(db.prepare("SELECT failures FROM accounts WHERE id='account-1'").get().failures, 1);
        assert.equal(db.prepare("SELECT count(*) AS n FROM coupons").get().n, 0);
      }
      if (name.startsWith("full-screen")) assert.equal(sim.backKeys, 0);
      for (const { id, detail } of failures) {
        assert.match(detail, /screen: /);
        assert.doesNotMatch(detail, new RegExp(`Fulana|${accountNumber}|98,76|12,34`));
        assert.doesNotMatch(failureScreen(db, id) || "", new RegExp(`Fulana|${accountNumber}|98,76|12,34`));
      }
    } finally { db.close(); }
  });
}
