import { CheckError } from "./extraction.js";

export const label = (node) => node.text || node["content-desc"] || "";
export const visible = (node) => !node.hidden && !node["off-screen"];
export const id = (node) => node["resource-id"] || "";
export const clickable = (node) => !!node.interactions?.includes("CLICKABLE");
// Icon fonts use private characters, and empty labels can hold a zero-width space. A saved screen shows both as ▯.
export const readable = (node) => label(node).replace(/[\u200b\ufeff\ue000-\uf8ff▯]/gu, "").trim();

export function bounds(node) {
  const box = node?.bounds?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/)?.slice(1).map(Number);
  return box && box[2] > box[0] && box[3] > box[1] ? box : null;
}

export function center(node) {
  const box = bounds(node);
  return box && [Math.floor((box[0] + box[2]) / 2), Math.floor((box[1] + box[3]) / 2)];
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

const inside = (node) => layoutNodes([node]);
const systemNode = (node) => /^com\.(?:android\.systemui|google\.android\.apps\.nexuslauncher):/.test(id(node));
function screenSize(nodes) {
  const boxes = nodes.map(bounds).filter(Boolean);
  return [Math.max(0, ...boxes.map((box) => box[2])), Math.max(0, ...boxes.map((box) => box[3]))];
}
// Drops a match that sits inside another match, for example a button inside its clickable wrapper.
function outermost(matches) {
  const nested = new Set(matches.flatMap((match) => inside(match).slice(1)));
  return matches.filter((match) => !nested.has(match));
}
const only = (matches) => matches.length === 1 ? matches[0] : undefined;

// --- Dialogs -------------------------------------------------------------

// The reader opens these screens itself, so they are never popups to close.
const ownScreen = /(?:CloseUseCard|UniqueCodeParentContainer|ChristmasCalendar|AwardTitleHolder|CloseXmasPrize\d*)$/;
const dialogClass = /(?:^|\.)(?:Alert)?Dialog$/;
const dialogId = /popup|modal|dialog|lightbox|interstitial|InAppsCommunication/i;
// The app keeps its closed bottom sheets in the tree as empty containers.
const sheetId = /BottomSheet|-bs$/;
const systemDialogId = /^(?:android:id\/(?:message|alertTitle|parentPanel|button[123])|com\.(?:google\.)?android\.(?:permissioncontroller|packageinstaller):id\/)/;
const knownPopup = (node) => /-PopupVouchers_$/.test(id(node)) || inside(node).some((n) => label(n) === "AJUDE-NOS A MELHORAR");

function coversEnough(node, [width, height]) {
  const box = bounds(node);
  return !box || (box[2] - box[0] >= width / 2 && box[3] - box[1] >= height / 10);
}

/** A full-screen campaign that the app opens over the current page. Its close control is named "fechar página". */
function pageOnTop(nodes, size) {
  const button = only(nodes.filter((n) => visible(n) && clickable(n) && /^fechar página$/i.test(readable(n)) && near("top-left")(n, size)));
  if (!button) return null;
  const parents = new Map(nodes.flatMap((n) => [...(n.content || []), ...(n.children || [])].map((child) => [child, n])));
  const coversScreen = (node) => {
    const box = bounds(node);
    return !!box && box[2] - box[0] >= size[0] * .9 && box[3] - box[1] >= size[1] * .9;
  };
  let root = button;
  while (root && !coversScreen(root)) root = parents.get(root);
  if (!root || inside(root).some((n) => ownScreen.test(id(n)))) return null;
  // Settings pages use the same control. Only a page that lies over another page is a popup.
  const own = new Set(inside(root));
  return nodes.some((n) => /-MainContent$/.test(id(n)) && visible(n) && coversScreen(n) && !own.has(n)) ? root : null;
}

/** Finds the popup on top of the app by its structure, not by its text. */
export function findDialog(nodes, { onlyKnown = false } = {}) {
  const size = screenSize(nodes);
  const describe = (root, extra = {}) => {
    const content = inside(root).filter(visible);
    return { root, nodes: content, size, key: `${id(root).replace(/\d+/g, "0")}|${root.class || ""}`,
      empty: !content.some((n) => readable(n) || (n !== root && clickable(n))), ...extra };
  };
  const roots = outermost(nodes.filter((n) => visible(n) && !clickable(n) && !systemNode(n) &&
    (dialogClass.test(n.class || "") || dialogId.test(id(n)) || sheetId.test(id(n))) &&
    coversEnough(n, size) && !inside(n).some((child) => ownScreen.test(id(child)))))
    .map((root) => describe(root))
    .filter((dialog) => !dialog.empty || !sheetId.test(id(dialog.root)));
  if (onlyKnown) return roots.filter((dialog) => knownPopup(dialog.root)).at(-1) || null;

  const windows = nodes.filter((n) => n.type === "APPLICATION" && visible(n));
  const systemParts = nodes.filter((n) => visible(n) && systemDialogId.test(id(n)));
  if (systemParts.length) {
    const root = systemParts.find((n) => id(n) === "android:id/parentPanel") ||
      windows.find((window) => inside(window).includes(systemParts[0]));
    if (root) return describe(root);
    return { ...describe(systemParts[0]), nodes: systemParts, empty: false, key: "system-dialog" };
  }
  // Another app in front, such as Google Play, only counts when it offers a safe way out.
  const foreign = windows.find((window) => window.active &&
    !inside(window).some((n) => /^pt\.continente\.|nexuslauncher/.test(id(n))));
  if (foreign) {
    const dialog = describe(foreign, { foreign: true });
    if (["tap", "stop"].includes(dialogAction(dialog).kind)) return dialog;
  }
  const page = pageOnTop(nodes, size);
  return roots.filter((dialog) => !dialog.empty).at(-1) || (page && describe(page, { page: true })) || roots.at(-1) || null;
}

const word = (text) => text.toLowerCase().replace(/[.,;:!…]+/g, " ").replace(/\s+/g, " ").trim();
const later = /^(?:agora não|mais tarde|talvez mais tarde|lembrar(?:-me)? mais tarde|não obrigad[oa]|ignorar|saltar|not now|(?:maybe )?later|remind me later|no thanks|skip)$/;
const deny = /^(?:não permitir|don['’]t allow|deny)$/;
const close = /^(?:fechar|close|dismiss|dispensar|x|×|✕|✖)(?: (?:o |a )?(?:avaliação|página|pop-?up|janela|anúncio|aviso|mensagem|modal|banner|promoção|window))?$/;
const closeId = /(?:^|[-_:/])(?:btn_?)?(?:close|dismiss|fechar)(?:btn|button|popup|icon|link|modal)?_?\d*$/i;

const accountText = /sessão (?:expirou|expirada|terminou|terminada|inválida)|(?:voltar? a )?iniciar sessão|captcha|não sou um robô|verificação de segurança|código de (?:verificação|segurança)|palavra-passe/i;
const updateText = /nova versão|atualiz\w+ (?:a |da )?(?:sua )?(?:app|aplicação|versão)\b|atualização (?:disponível|necessária|obrigatória)|update (?:available|required|the app)/i;
const consentText = /termos|condições de utilização|privacidade|consentimento|tratamento de dados|proteção de dados|dados pessoais|cookies/i;
const consentButton = /^(?:li e )?(?:aceito|aceitar|concordo|autorizo|autorizar|permitir|consinto|accept|agree|i accept|allow)\b/i;

function safeControls(dialog) {
  const [width, height] = dialog.size;
  const parents = new Map(dialog.nodes.flatMap((n) => (n.children || []).map((child) => [child, n])));
  const buttons = dialog.nodes.filter((n) => n !== dialog.root && clickable(n));
  const groups = { later: [], deny: [], close: [] };
  for (const button of buttons) {
    const box = bounds(button);
    // A large "Fechar" area is the shaded background. Its centre is under the dialog itself.
    if (!box || box[2] - box[0] < 2 || box[3] - box[1] < 2 || (box[2] - box[0]) * (box[3] - box[1]) > width * height * .15) continue;
    const family = new Set([...inside(button), ...buttons.filter((other) => inside(other).includes(button))]);
    const [x, y] = center(button);
    if (buttons.some((other) => {
      const area = !family.has(other) && bounds(other);
      return area && x >= area[0] && x < area[2] && y >= area[1] && y < area[3];
    })) continue;
    const texts = inside(button).filter(visible).map(readable).filter(Boolean).map(word);
    const matches = (pattern) => texts.length > 0 && texts.every((text) => pattern.test(text));
    if (matches(later)) groups.later.push(button);
    else if (matches(deny)) groups.deny.push(button);
    else if (matches(close) || (!texts.length && [button, parents.get(button)].some((n) => n && closeId.test(id(n))))) groups.close.push(button);
  }
  for (const key of Object.keys(groups)) groups[key] = outermost(groups[key]);
  return groups;
}

/**
 * Decides how to leave a dialog. The only taps it can return are refusals and close buttons.
 * It never accepts, buys, subscribes, activates, signs out or gives consent.
 */
export function dialogAction(dialog) {
  if (dialog.empty) return { kind: "loading", reason: "empty dialog" };
  const texts = dialog.nodes.map(readable).filter(Boolean);
  const text = texts.join("\n");
  const stop = (code, reason) => ({ kind: "stop", code, reason });
  if (accountText.test(text))
    return dialog.foreign ? { kind: "ignore" } : stop("AUTH_REQUIRED", "the dialog asks for a login or a security check");
  const controls = safeControls(dialog);
  const consent = consentText.test(text) && texts.some((value) => consentButton.test(value));
  for (const group of consent ? ["later", "deny"] : ["later", "deny", "close"]) {
    if (controls[group].length > 1) return stop("LAYOUT_CHANGED", `more than one possible ${group} control`);
    if (controls[group].length) return { kind: "tap", node: controls[group][0], reason: group };
  }
  if (updateText.test(text)) return stop("APP_UPDATE_REQUIRED", "the app asks for an update without another option");
  if (consent) return stop("APP_DECISION_REQUIRED", "the app asks for consent without a neutral option");
  if (dialog.foreign) return { kind: "ignore" };
  if (dialog.page) return stop("LAYOUT_CHANGED", "the page on top has no safe close control");
  return { kind: "back", reason: "no close control" };
}

// --- Screens -------------------------------------------------------------
// Each control has its observed ID first. When that ID is gone, two other independent signs must agree.

function bySigns(nodes, candidates, signs) {
  const size = screenSize(nodes);
  return only(outermost(candidates.filter((n) => signs.filter((sign) => sign(n, size)).length >= 2)));
}
const near = (edge) => (node, [width, height]) => {
  const box = bounds(node);
  if (!box) return false;
  if (edge === "bottom") return box[1] >= height * .8;
  return box[3] <= height * .2 && (edge !== "top-left" || box[2] <= width * .25);
};

export function couponsTab(nodes) {
  const shown = nodes.filter(visible);
  return shown.find((n) => /-CouponsLink$/.test(id(n))) || bySigns(nodes, shown.filter(clickable), [
    (n) => /coupons?|cupo(?:es|ns)/i.test(id(n)),
    (n) => /^(?:os )?(?:meus )?cupões$/i.test(readable(n)),
    near("bottom"),
  ]);
}

export function profileButton(nodes) {
  const shown = nodes.filter(visible);
  return shown.find((n) => id(n) === "UserAvatar_Homepage") || bySigns(nodes, shown.filter(clickable), [
    (n) => /avatar|profile|perfil/i.test(id(n)),
    (n) => /^(?:o )?(?:meu )?perfil$/i.test(readable(n)),
    near("top"),
  ]);
}

export function backControl(nodes) {
  const shown = nodes.filter(visible);
  return shown.find((n) => /-Back$/.test(id(n)) && label(n) === "Voltar página anterior") || bySigns(nodes, shown.filter(clickable), [
    (n) => /-Back\w*$/i.test(id(n)),
    (n) => /^(?:voltar|retroceder|voltar atrás|(?:voltar )?(?:à )?página anterior)$/i.test(readable(n)),
    near("top-left"),
  ]);
}

/** The store tabs, including the ones scrolled out of view. */
export function storeTabs(nodes) {
  const known = nodes.filter((n) => /-SelectInsigniaLink\d*$/.test(id(n)));
  if (known.length) return known;
  const list = only(nodes.filter((n) => /(?:Insignia|Store|Brand|Marca)\w*List$/i.test(id(n))));
  return list ? outermost(inside(list).slice(1).filter((n) => clickable(n) && readable(n) && id(n))) : [];
}

/** One link per coupon in the open store. */
export function couponLinks(nodes) {
  const known = nodes.filter((n) => /-seeDetails?\d*$/.test(id(n)));
  return known.length ? known : nodes.filter((n) => clickable(n) && /^l\d+-\d+_\d+-/.test(id(n)) &&
    /^(?:saiba mais|ver (?:mais|detalhes?)|detalhes?)$/i.test(readable(n)));
}

/**
 * The texts of the open store's upcoming coupons, or "" without that list. `only` tells that the store has no current
 * coupons. Unlike a current coupon, an upcoming one does not name its store in the list.
 */
export function upcomingCoupons(nodes) {
  const list = only(nodes.filter((n) => /^FutureCouponsList$/.test(id(n))));
  if (!list) return { texts: "", only: false };
  const listed = inside(list);
  const links = couponLinks(nodes);
  return {
    texts: listed.map(readable).filter(Boolean).join("\n"),
    only: links.length > 0 && links.every((n) => listed.includes(n)) &&
      !nodes.some((n) => id(n) === "CurrentCouponsList" || /^(?:Cupão)?Desconto .* na marca /iu.test(readable(n))),
  };
}

export function accountNumber(nodes) {
  const numbers = (items) => items.filter((n) => visible(n) && /^\d{13}$/.test(label(n)));
  const sections = nodes.filter((n) => visible(n) && id(n) === "Client_AccountNumber");
  if (sections.length > 1) return null;
  const found = sections.length ? numbers(layoutNodes(sections[0].children ?? []))
    : nodes.some((n) => visible(n) && /^Número de Cartão/i.test(readable(n))) ? numbers(nodes) : [];
  return found.length === 1 ? label(found[0]) : null;
}

export const noCoupons = (nodes) => nodes.some((n) => visible(n) &&
  /^(?:de momento )?(?:ainda )?(?:não (?:existem|há|tem)|sem) (?:novos )?cupões/i.test(readable(n)));

/** The signed-out screens: the login form, a security check, or the tutorial of a new installation. */
export const signedOut = (nodes) => !couponsTab(nodes) && !profileButton(nodes) && nodes.some((n) => visible(n) && !systemNode(n) && (
  /^(?:Iniciar sessão|Entrar|Número de telemóvel|Código SMS|Login\/Registo|Autenticação Continente|Email ou nº de telemóvel|ContinenteCredentialsLogin)$/iu.test(readable(n)) ||
  /não sou um robô|captcha|verificação de segurança/iu.test(readable(n)) || id(n) === "SkipTutorialLink"));

export const termsScreen = (nodes) => !couponsTab(nodes) && nodes.some((n) => visible(n) && /^(?:Termos e Condições|TermsAndConditions|Política de Privacidade)$/iu.test(readable(n))) &&
  nodes.some((n) => visible(n) && clickable(n) && consentButton.test(readable(n)));
