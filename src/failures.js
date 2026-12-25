import { accounts } from "./config.js";
import { clickable, findDialog, id, label, layoutNodes, profileButton, readable, visible } from "./screens.js";

const kept = 60;
const uiWords = new Set(`a à ao aos as às com da das de do dos e é em esta este estas estes na nas no nos o os ou para pela pelo por que se sem ser só sua suas seu seus um uma
  app aplicação cartão cartões continente cupão cupões novo novos nova novas exclusivo exclusivos exclusiva saldo carregar usar início comprar movimentos mais perfil olá já ganhou
  todos todas loja lojas saiba detalhe detalhes voltar página anterior fechar agora não obrigado obrigada tarde talvez lembrar ignorar saltar continuar seguinte ok cancelar confirmar
  aceitar aceito recusar permitir concordo ativar subscrever participar atualizar atualização atualizada disponível necessária obrigatória versão descubra desconto descontos marca
  código condições termos privacidade política consentimento dados pessoais cookies notificações localização sessão iniciar terminar expirou entrar login registo email telemóvel número
  autenticação avançar precisa ajuda clique aqui verificação segurança robô captcha sou erro ocorreu ligação internet tentar novamente aguarde favor carregar informação estamos existem
  existe momento tem há lista vazia arquivo arquivar destacar verificar produto selecionar avaliação avaliar ajude-nos melhorar classifica experiência deslize próximo item natal prémio
  presente toque dia hoje receber calendário jogo jogos poupança promoção promoções campanha oferta ofertas folheto folhetos vantagens destaques marcas associadas serviços parceiros
  sujeito utilização euros válido até janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro galp wells pizza hut taco bell kfc pans company note sol
  miit pret zu homepage couponslist coupondetail tutorial skip close not now later no thanks update available allow deny accept agree terms and conditions back`
  .split(/\s+/));
const couponText = /^(?:Cupão)?(Desconto [\d.,]+\s*(?:%|€)? em Cartão na marca [\p{L}\d!&'. ]{1,30})/iu;
const plainPatterns = [/^Código:\s*\d+$/u, /^de \d.{0,40} de \d{4}$/u, /^\d+ of \d+$/, /^[\d.\s]+,\d{2}\s*€$/u, /^Já ganhou [\d.,\s]+€$/u];
const words = (text) => text.match(/[\p{L}-]+/gu) || [];

/** Names that the app shows to the signed-in person. They are removed from every saved screen. */
export function personalWords(nodes) {
  const texts = nodes.flatMap((n) => {
    const greeting = readable(n).match(/^(?:Olá|Bem-vind[oa]),?\s+(.{1,60})$/iu)?.[1];
    return greeting ? [greeting] : /NameLabel/i.test(id(n)) ? [readable(n)] : [];
  });
  return texts.flatMap(words).filter((word) => word.length > 1 && !uiWords.has(word.toLowerCase()));
}

const digits = (text) => text.replace(/\d/g, "0");
const configuredNames = () => accounts.flatMap(({ name }) => words(name)).filter((word) => word.length > 2 && !/^conta$/i.test(word));

// Outside dialogs, only text from the app's own interface stays. Inside a dialog, the wording is the evidence,
// so it stays without digits, addresses and known names. Without a known name, unknown words are hidden there too.
function safeText(node, inDialog, names) {
  const text = readable(node);
  if (!text) return label(node) ? "▯" : undefined;
  if (/EditText$/.test(node.class || "")) return "[campo]";
  const coupon = text.match(couponText)?.[1];
  if (coupon) return digits(coupon);
  if (plainPatterns.some((pattern) => pattern.test(text))) return digits(text);
  const known = words(text).every((word) => uiWords.has(word.toLowerCase()));
  if (known) return digits(text);
  if (!inDialog) return `[texto ${text.length}]`;
  const hidden = (word) => names.size ? names.has(word.toLowerCase()) : !uiWords.has(word.toLowerCase());
  return digits(text.replace(/\S+@\S+/g, "•••"))
    .replace(/(\b(?:olá|parabéns|bem-vind[oa]|car[oa]|sr\.?|sra\.?),?\s+)([\p{L}-]+)/giu, (all, start, word) => uiWords.has(word.toLowerCase()) ? all : `${start}•••`)
    .replace(/[\p{L}-]+/gu, (word) => hidden(word) ? "•••" : word).slice(0, 300);
}

/** A short name for a screen, without personal data: the app's own titles and the popup on top. */
export function screenName(nodes) {
  const dialog = findDialog(nodes);
  const titles = nodes.filter((n) => visible(n) && /-Title$/.test(id(n))).map((n) => safeText(n, false, new Set()));
  return [...new Set([profileButton(nodes) && "home", ...titles,
    dialog && !dialog.empty && `popup ${id(dialog.root) || "page"}`])].filter(Boolean).join(" + ").slice(0, 120) || "unknown";
}

/** Copies a screen tree in the reader's own format, without personal data, so that the simulator can replay it. */
export function captureScreen(tree, names = new Set(), { limit = 300000 } = {}) {
  const dialog = new Set(findDialog(layoutNodes(tree))?.nodes || []);
  const personal = new Set([...names, ...configuredNames()].map((word) => word.toLowerCase()));
  const known = names.size ? personal : new Set();
  const copy = (withHidden) => (node) => {
    if (!withHidden && node.hidden) return null;
    const result = {};
    for (const key of ["type", "active", "class", "bounds", "center", "interactions", "hidden", "off-screen", "state"])
      if (node[key] !== undefined) result[key] = node[key];
    if (id(node)) result["resource-id"] = id(node).replace(/\d{6,}/g, "0");
    for (const key of ["text", "content-desc"]) {
      const text = node[key] && safeText({ ...node, text: node[key] }, dialog.has(node), known);
      if (text) result[key] = text;
    }
    // The status bar and the launcher hold notifications of other apps.
    const foreign = /^com\.(?:android\.systemui|google\.android\.apps\.nexuslauncher):/.test(id(node));
    if (foreign) return result;
    for (const key of ["content", "children"]) if (node[key]) result[key] = node[key].map(copy(withHidden)).filter(Boolean);
    return result;
  };
  // An unusually long screen keeps only its visible part.
  for (const withHidden of [true, false]) {
    const json = JSON.stringify(tree.filter((window) => !["SYSTEM", "INPUT_METHOD"].includes(window.type)).map(copy(withHidden)).filter(Boolean));
    if (json.length <= limit) return json;
  }
  return null;
}

/** An indented text version of a saved screen, for reading in the dashboard. */
export function screenOutline(json) {
  const lines = [];
  const visit = (nodes, depth) => {
    for (const node of nodes) {
      const text = label(node), name = id(node);
      const shown = !node.hidden && !node["off-screen"];
      const useful = shown && (text || name || clickable(node));
      if (useful) lines.push([" ".repeat(depth) + (name || node.class?.split(".").at(-1) || "janela"),
        text && `"${text}"`, clickable(node) && "[botão]", node.bounds].filter(Boolean).join(" "));
      for (const key of ["content", "children"]) if (node[key]) visit(node[key], depth + (useful ? 1 : 0));
    }
  };
  visit(JSON.parse(json), 0);
  return lines.slice(0, 1500).join("\n");
}

export function saveFailure(db, accountId, failure, now = new Date()) {
  const { code, detail, stage, step, appVersion, screen } = failure;
  const { lastInsertRowid } = db.prepare("INSERT INTO check_failures(account_id,at,code,detail,stage,step,app_version,screen) VALUES(?,?,?,?,?,?,?,?)")
    .run(accountId, now.toISOString(), code, detail ?? null, stage, step ?? null, appVersion ?? null, screen ?? null);
  db.prepare("DELETE FROM check_failures WHERE id NOT IN (SELECT id FROM check_failures ORDER BY id DESC LIMIT ?)").run(kept);
  return Number(lastInsertRowid);
}

/** Marks the failures of a check whose second attempt succeeded. */
export function markRecovered(db, ids) {
  for (const failureId of ids) db.prepare("UPDATE check_failures SET recovered=1 WHERE id=?").run(failureId);
}

export const listFailures = (db) => db.prepare(`SELECT id,account_id AS accountId,at,code,detail,stage,step,app_version AS appVersion,
  recovered,screen IS NOT NULL AS hasScreen FROM check_failures ORDER BY id DESC`).all().map((row) => ({ ...row, recovered: !!row.recovered, hasScreen: !!row.hasScreen }));

export function failureScreen(db, failureId) {
  const screen = db.prepare("SELECT screen FROM check_failures WHERE id=?").get(failureId)?.screen;
  return screen ? screenOutline(screen) : null;
}
