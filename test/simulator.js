// A simulated Cartão Continente app. It draws screen trees in the format of the Android reader, with the IDs and
// positions recorded from the real app in December 2026, and reacts to taps by position. All data is invented.
import { androidDevice } from "../src/android.js";
import { balanceView } from "../src/balance.js";
import { CheckError } from "../src/extraction.js";

const width = 1080, height = 2400;
const app = "pt.continente.ContinenteTelemovel";
export const accountNumber = "1234567890123";
export const offers = {
  Continente: [["10000001", "10 %", "NUMA COMPRA NO CONTINENTE"], ["10000002", "25 %", "EM VINHOS ATÉ 20€"], ["10000003", "5 €", "NUMA COMPRA SUPERIOR A 20€"], ["10000004", "20 %", "EM QUEIJOS"], ["10000005", "15 %", "EM LEGUMES"]],
  Galp: [["20000001", "0.1 €", "EM COMBUSTÍVEL"]],
  "note!": [["30000001", "15 %", "EM PAPELARIA"], ["30000002", "30 %", "EM MOCHILAS"]],
};
const stores = Object.keys(offers);

/** One node. `on` runs when the app receives a tap on it. */
export function el(resourceId, text, box, { on, children, cls = "android.view.View", ...extra } = {}) {
  const node = { class: cls };
  if (resourceId) node["resource-id"] = resourceId;
  if (text) node["content-desc"] = text;
  if (box && box[3] > box[1] && box[2] > box[0] && box[1] < height && box[3] > 0 && box[0] < width && box[2] > 0) {
    const [x1, y1, x2, y2] = [Math.max(0, box[0]), Math.max(0, box[1]), Math.min(width, box[2]), Math.min(height, box[3])];
    node.bounds = `[${x1},${y1}][${x2},${y2}]`;
    node.center = `[${Math.floor((x1 + x2) / 2)},${Math.floor((y1 + y2) / 2)}]`;
  } else Object.assign(node, { hidden: true, "off-screen": true });
  if (on) {
    node.interactions = ["CLICKABLE", "FOCUSABLE"];
    Object.defineProperty(node, "on", { value: on, enumerable: false });
  }
  if (children) node.children = children;
  return Object.assign(node, extra);
}
const full = [0, 0, width, height];

/** A popup in the app's own style. Buttons are [label, box, effect, extra]. */
export function popup(resourceId, texts, buttons, { cls, box = [52, 401, 1026, 1997] } = {}) {
  return (sim, close) => el(resourceId, "", box, { cls, modal: true, children: [
    ...texts.map((text, i) => el(null, text, [107, 900 + i * 120, 973, 1000 + i * 120], { cls: "android.widget.TextView" })),
    ...buttons.map(([text, position, effect = "close", extra = {}]) => el(extra.id, text, position, {
      on: () => { sim.pressed.push(text || extra.id || "unlabelled"); if (effect === "close") close(); else if (typeof effect === "function") effect(sim, close); },
      children: extra.icon ? [el(null, extra.icon, position)] : undefined,
    })),
  ] });
}

export class Simulator {
  constructor() {
    Object.assign(this, { screen: "home", store: 0, index: 0, scroll: 0, row: 0, popups: [], launches: 0, pressed: [], backKeys: 0,
      session: true, loadingUntil: 0, events: [], change: (tree) => tree, brokenLaunches: Infinity, tapLog: [],
      swipes: 0, swipeStep: () => 1, order: (i) => i,
      upcoming: () => false, tabDelay: 0, currentDelay: 0, listedAt: 0 });
  }

  /** Applies a change to every tree. `launches` limits it to the first app starts. */
  alter(change, { launches = Infinity } = {}) { this.change = change; this.brokenLaunches = launches; return this; }
  /** Shows a popup after the app reaches a screen. `times` is how often it returns. */
  popupOn(screen, build, { times = 1, delay = 0 } = {}) { this.events.push({ screen, build, times, delay }); return this; }
  slow(screen, ms) { (this.delays ??= {})[screen] = ms; return this; }

  launch() {
    this.launches++;
    this.popups = [];
    this.go(this.session ? "home" : "login");
  }
  go(screen) {
    this.screen = screen;
    this.scroll = 0;
    this.nextStore = undefined;
    if (screen === "list") this.listedAt = Date.now();
    this.loadingUntil = Date.now() + (this.delays?.[screen] ?? 0);
    for (const event of this.events) if (event.screen === screen && event.times > 0) {
      event.times--;
      const from = Date.now() + event.delay;
      this.popups.push({ from, build: event.build });
    }
  }
  /** Opens a store. The list of the previous store stays for `tabDelay`, and current coupons follow after `currentDelay`. */
  selectStore(store) {
    this.scroll = 0;
    this.nextStore = { store, at: Date.now() + this.tabDelay };
  }
  closePopup(item) { this.popups = this.popups.filter((other) => other !== item); }

  bottomBar(selected) {
    return el("BottomBarWB", "", [0, 2100, width, height], { children: [
      el("b32-HomeLink", "Início", [0, 2100, 217, 2275], { on: () => this.go("home") }),
      el("b32-CouponsLink", "Cupões", [215, 2100, 433, 2275], { on: selected === "coupons" ? undefined : () => this.go("list") }),
      el("b32-COL_Link", "Comprar", [430, 2100, 648, 2275], { on: () => { this.pressed.push("Comprar"); this.go("shop"); } }),
      el("b32-MoreLink", "Mais", [863, 2100, width, 2275], { on: () => this.go("more") }),
    ] });
  }
  useCard = () => el("UseCardLink", "Usar Cartão", [299, 1981, 782, 2110], { on: () => { this.pressed.push("Usar Cartão"); } });
  back = (to) => el("b2-b1-Back", "Voltar página anterior", [0, 144, 118, 262], { on: () => this.go(to) });

  /** Like the app: current and upcoming coupons have separate lists, and an upcoming coupon does not name its store. */
  couponLists(brand, list) {
    const entries = list.map(([, amount, text], i) => ({ amount, text, i, upcoming: this.upcoming(brand, i) }));
    const open = (i) => ({ on: () => { this.index = this.order(i, list.length); this.opened = (this.opened ?? 0) + 1; this.go("detail"); } });
    const box = [63, 627 - this.scroll, 1018, height];
    const top = (i) => 669 + i * 459 - this.scroll;
    const current = Date.now() < this.listedAt + this.currentDelay ? [] : entries.filter((entry) => !entry.upcoming);
    const future = entries.filter((entry) => entry.upcoming);
    return [
      current.length && el("CurrentCouponsList", "", box, { children: current.map(({ amount, text, i }) => el(`l3-16_${i}-cupons`, "", [63, top(i), 1018, top(i) + 420], { children: [
        el(null, `Desconto ${amount} em Cartão na marca ${brand}${text}`, [301, top(i) + 94, 976, top(i) + 283], { cls: "android.widget.Button" }),
        el(`l3-16_${i}-seeDetail`, "Saiba mais", [301, top(i) + 310, 892, top(i) + 381], open(i)),
        el(`l3-16_${i}-Unmarked`, "Selecionar cupão", [921, top(i) + 30, 987, top(i) + 96], { on: () => this.pressed.push("Selecionar cupão") }),
      ] })) }),
      future.length && el("FutureCouponsList", "", box, { children: future.map(({ text, i }) => el(`l4-17_${i}-ListItemFutureCoupon`, "", [63, top(i), 1018, top(i) + 423], { children: [
        el(null, `${text} DE 2 A 10 DE JANEIRO DE 2027`, [301, top(i) + 94, 976, top(i) + 286], { cls: "android.widget.Button" }),
        el(`l4-17_${i}-seeDetail2`, "Saiba mais", [301, top(i) + 310, 892, top(i) + 381], open(i)),
      ] })) }),
    ].filter(Boolean);
  }

  page() {
    if (Date.now() < this.loadingUntil) return [el("reactContainer", "", full)];
    if (this.screen === "home") return [
      el("b4-MainContent", "", full),
      el("AppHeader", "", [0, 154, width, 283], { children: [el("UserAvatar_Homepage", "", [879, 154, 1008, 283], {
        on: () => this.go("profile"), children: [el(null, "Perfil", [879, 154, 1008, 283], { on: () => this.go("profile"), cls: "android.widget.Button" })] })] }),
      el("Welcome", "", [0, 333, width, 577], { children: [el("TooltipBalance", "", [63, 333, 1018, 577], { children: [
        el("Left", "", [126, 375, 669, 535], { children: [el("TopLeft", "Olá, Fulana", [126, 375, 669, 462]), el("BottomLeft", "Já ganhou 98,76 €", [126, 480, 669, 535])] }),
        el("Right", "", [679, 375, 955, 535], { children: [el(null, "12,34 €", [679, 388, 955, 469]), el(null, "Carregar saldo", [679, 488, 955, 535], { on: () => this.pressed.push("Carregar saldo") })] }),
      ] })] }),
      el(null, "Consultar todos os cupões", [866, 958, 1018, 1005], { on: () => this.go("list") }),
      this.useCard(), this.bottomBar(),
      el("BottomSheetBalance", "", full, { children: [el(null, "", full)] }),
      el("b4-b10-bs", "", full, { children: [el(null, "", full)] }),
    ];
    if (this.screen === "profile") return [
      this.back("home"), el("b2-Title", "PerfilFulana", [112, 160, 903, 254]), el("b4-PersonalAreaNameLabel2", "Fulana", [448, 525, 630, 601]),
      el("Client_AccountNumber", "", [0, 651, width, 803], { children: [
        el(null, "Número de Cartão Continente", [199, 672, 774, 719]), el(null, accountNumber, [199, 714, 774, 782]), el("b5-OpenBS", "", [918, 693, 984, 761])] }),
    ];
    if (this.nextStore && Date.now() >= this.nextStore.at) {
      if (this.store !== this.nextStore.store) this.listedAt = Date.now();
      this.store = this.nextStore.store;
      this.nextStore = undefined;
    }
    const brand = stores[this.store], list = offers[brand];
    if (this.screen === "list") {
      const top = 262 - this.scroll;
      return [
        el(null, "Cupões", [21, 160, 336, 254]),
        el("b1-Content", "", [0, 252, width, height], { interactions: ["SCROLLABLE"], children: [
          el("InsigniaList", "", [44, top, width, top + 242], { children: stores.map((store, i) =>
            el(`l1-16_${i}-SelectInsigniaLink2`, store, [44 + i * 420 - this.row, top, 400 + i * 420 - this.row, top + 242], { on: () => this.selectStore(i) })) }),
          ...this.couponLists(brand, list),
        ] }),
        this.useCard(), this.bottomBar("coupons"),
      ];
    }
    if (this.screen === "detail") {
      const [code, amount, text] = list[this.index];
      return [
        this.back("list"), el("b2-Title", "Detalhe do cupão", [112, 160, 727, 254]),
        el("VouchersList", "", [63, 399, 1018, 1913], { children: [el(`splide13-slide0${this.index + 1}`, "", [63, 399, 1018, 1913], { children: [
          el("l1-19_0-CouponDetail_WB", "", [63, 422, 1018, 1887], { children: [
            el("l1-19_0-InsigniaImage", brand, [128, 506, 517, 606]),
            el("l1-19_0-b8-Image", `Desconto ${amount} em Cartão na marca ${brand}`, [409, 645, 669, 960]),
            el("l1-19_0-b9-ConditionsContainer", text, [128, 1000, 950, 1249]),
            el("l1-19_0-b6-Date", "de 20 de dezembro de 2026 a 3 de janeiro de 2027", [128, 1288, 950, 1351]),
            el("l1-19_0-VoucherCode", `Código: ${code}`, [357, 1401, 724, 1456]),
            el("l1-19_0-ArchiveCoupon", "Arquivar cupão", [666, 1522, 800, 1740], { on: () => this.pressed.push("Arquivar cupão") }),
          ] }),
        ] })] }),
      ];
    }
    if (this.screen === "login") return [el(null, "ContinenteCredentialsLogin", full, { children: [
      el(null, "Login/Registo", [100, 400, 900, 500]), el(null, "Email ou nº de telemóvel", [100, 700, 980, 800], { on: () => this.pressed.push("login field") }),
      el(null, "Avançar", [100, 1000, 980, 1100], { on: () => this.pressed.push("Avançar") })] })];
    return [el(null, "Outro ecrã", [100, 400, 900, 500])];
  }

  tree() {
    const popups = this.popups.filter((item) => Date.now() >= item.from).map((item) => item.build(this, () => this.closePopup(item)));
    const windows = popups.filter((node) => node.type === "APPLICATION");
    const root = el("reactContainer", "", full, { children: [...this.page(), ...popups.filter((node) => !windows.includes(node))] });
    const main = { "window-title": "Cartao Continente", type: "APPLICATION", active: !windows.length, bounds: "[0,0][1080,2400]",
      content: [el(`${app}:id/action_bar_root`, "", full, { children: [
        el(null, "", full, { cls: "android.webkit.WebView", children: [root] })] })] };
    const tree = [main, ...windows];
    return this.launches <= this.brokenLaunches ? this.change(tree, this) : tree;
  }

  /** Finds the topmost control under a finger, like Android does. A popup blocks everything below it. */
  touch(x, y) {
    let hit;
    const visit = (nodes) => { for (const node of nodes) {
      const box = node.bounds?.match(/\d+/g)?.map(Number);
      if (node.modal && box && !(x >= box[0] && x < box[2] && y >= box[1] && y < box[3])) hit = undefined;
      if (box && x >= box[0] && x < box[2] && y >= box[1] && y < box[3]) hit = node.on ? node : node.modal ? undefined : hit;
      for (const key of ["content", "children"]) if (node[key]) visit(node[key]);
    } };
    visit(this.tree());
    this.tapLog.push([x, y, hit?.["content-desc"] || hit?.["resource-id"] || "nothing"]);
    hit?.on();
  }

  adb = async (args) => {
    const command = args.slice(1).join(" ");
    if (command.startsWith("am start ")) this.launch();
    else if (command === "input keyevent KEYCODE_BACK") {
      this.backKeys++;
      const top = this.popups.filter((item) => Date.now() >= item.from).at(-1);
      if (top) { if (!top.build(this, () => {}).stubborn) this.closePopup(top); }
      else if (this.screen === "detail") this.go("list");
      else this.go("home");
    } else if (command.startsWith("input touchscreen tap ")) this.touch(...args.slice(-2).map(Number));
    else if (command.startsWith("input touchscreen swipe ")) {
      const [x1, y1, x2, y2] = args.slice(4, 8).map(Number);
      if (this.screen === "detail") {
        // Like the real carousel: one coupon per swipe, and it stops at both ends.
        if (y1 !== y2 || this.popups.some((item) => Date.now() >= item.from) || Date.now() < this.loadingUntil) return "";
        this.swipes++;
        this.index = Math.max(0, Math.min(offers[stores[this.store]].length - 1, this.index + this.swipeStep(this.swipes) * Math.sign(x1 - x2)));
        return "";
      }
      this.scroll = Math.max(0, Math.min(2000, this.scroll + y1 - y2));
      this.row = Math.max(0, Math.min(400, this.row + x1 - x2));
    } else if (command.startsWith("dumpsys")) return "    versionName=9.9.9\n";
    return "";
  };
  android = async (args) => {
    const pattern = new RegExp(args.at(-1).match(/^id=\/(.*)\/$/)[1]);
    let found;
    const visit = (nodes) => { for (const node of nodes) {
      if (!found && node.bounds && pattern.test(node["resource-id"] || "")) found = node;
      for (const key of ["content", "children"]) if (node[key]) visit(node[key]);
    } };
    visit(this.tree());
    if (!found) throw Object.assign(new CheckError("ANDROID_UNAVAILABLE"), { cause: { stderr: "No matching elements\n" } });
    this.touch(...found.center.match(/\d+/g).map(Number));
  };

  /** Opens the app like a new emulator start, through the real device layer. */
  async open(verify) {
    const device = androidDevice({
      adb: this.adb, android: this.android, serial: "simulator", activeUser: { id: "0", assertCurrent: async () => {} },
      readLayout: async () => JSON.parse(JSON.stringify(this.tree())),
      capture: async () => Buffer.from("no picture"), dismissChristmasPromotion: async () => false,
    });
    device.close = async () => {};
    device.onPopup = () => {};
    await device.restartApp();
    try { await verify?.(device); }
    catch (error) { error.device = device; throw error; }
    return device;
  }
}

/** Replaces image recognition: the amount must really be inside the region that the reader chose. */
export async function readSimulatedBalance(device, sim) {
  const view = await balanceView(device);
  const [x1, y1, x2, y2] = view.bounds;
  const amounts = [];
  const visit = (nodes) => { for (const node of nodes) {
    const box = node.bounds?.match(/\d+/g)?.map(Number), text = node["content-desc"] || "";
    if (box && /^\d+,\d\d €$/.test(text) && box[0] >= x1 && box[1] >= y1 && box[2] <= x2 && box[3] <= y2) amounts.push(text);
    for (const key of ["content", "children"]) if (node[key]) visit(node[key]);
  } };
  visit(sim.tree());
  if (amounts.length !== 1) throw new CheckError("BALANCE_UNCONFIRMED");
  return { cents: Number(amounts[0].replace(/\D/g, "")), checkedAt: new Date().toISOString() };
}
