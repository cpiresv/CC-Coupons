import { lisbonParts, localDay } from "./dates.js";

// These problems need the app open on the computer.
const openApp = true;
const reasons = {
  LAYOUT_CHANGED: ["A app mostrou um ecrã que a leitura não reconheceu.", "retry"],
  DUPLICATE_COUPONS: ["A app repetiu cupões e a lista não ficou completa.", "retry"],
  UNVERIFIED_EMPTY_STATE: ["A app mostrou a lista de cupões vazia.", "retry"],
  DISCOUNT_UNCONFIRMED: ["Não foi possível confirmar o valor de um desconto.", "repair"],
  AUTH_REQUIRED: ["A sessão terminou ou a app pediu uma verificação.", "Inicie sessão nesta conta.", openApp],
  MANUAL_VERIFICATION: ["O portal pediu uma verificação do navegador.", "Conclua a verificação.", openApp],
  APP_UPDATE_REQUIRED: ["A app só continua depois de uma atualização.", "Atualize a app Cartão Continente no emulador.", openApp],
  APP_DECISION_REQUIRED: ["A app pediu uma decisão, por exemplo aceitar novos termos.", "Abra a app e decida. A verificação nunca aceita por si.", openApp],
  ANDROID_ACCOUNT_MISMATCH: ["A app está com a sessão de outra conta.", "Inicie sessão com a conta certa.", openApp],
  ANDROID_DEVICE_BUSY: ["O emulador já estava aberto.", "Feche o emulador e verifique novamente."],
  NETWORK_ERROR: ["Não houve ligação à internet ou ao Continente.", "again"],
  TIMEOUT: ["A app demorou demasiado tempo.", "again"],
  ANDROID_UNAVAILABLE: ["O emulador não respondeu.", "again"],
};
const actions = {
  again: "Verifique novamente mais tarde.",
  retry: "Verifique novamente. Se voltar a falhar, a leitura precisa de correção: o ecrã está guardado em Histórico.",
  repair: "Não precisa de fazer nada na app. Se voltar a falhar amanhã, a leitura precisa de correção.",
};

export const needsOpenApp = (code) => !!reasons[code]?.[2];
export const failureReason = (code) => reasons[code]?.[0] || "A verificação não terminou.";

/** Says whether an account was read today (Lisbon day) and what the person has to do, if anything. */
export function dayStatus(account, now, dailyTime = "09:00") {
  const today = localDay(now);
  const isToday = (value) => !!value && localDay(new Date(value)) === today;
  const balance = isToday(account.balance?.checkedAt) && !account.balance.error ? "ok" : "missing";
  if (account.error) {
    const [reason, action, opens = false] = reasons[account.error] || [failureReason(account.error), "again"];
    return { state: "failed", readToday: isToday(account.last_success), reason, action: actions[action] || action, openApp: opens, balance };
  }
  if (account.auth !== "ready") return { state: "setup", readToday: false, reason: "Esta conta ainda não tem sessão iniciada.", action: "Inicie sessão nesta conta.", openApp: true, balance };
  if (isToday(account.last_success)) return { state: "read", readToday: true, balance };
  const { hour, minute } = lisbonParts(now);
  const [dueHour, dueMinute] = dailyTime.split(":").map(Number);
  // The check can wait up to two hours for a quiet computer. All accounts together then take about 30 minutes, and longer with a second try.
  const late = Number(hour) * 60 + Number(minute) - (dueHour * 60 + dueMinute) > 180;
  return late
    ? { state: "missed", readToday: false, reason: "A verificação de hoje ainda não correu.", action: "Verifique agora. O computador tem de estar ligado à hora definida.", balance }
    : { state: "waiting", readToday: false, reason: `Ainda não foi verificada hoje. A verificação começa às ${dailyTime}, ou mais tarde se o computador estiver ocupado.`, action: null, balance };
}
