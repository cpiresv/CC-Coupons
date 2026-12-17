// Telegram rejects messages over 4096 characters.
const MESSAGE_LIMIT = 3900;
const SECTIONS = [
  { section: "warning", icon: "⚠️", title: "Avisos" },
  { section: "expiry", icon: "⏰", title: "Expiram em 48 horas" },
  { section: "new", icon: "🆕", title: "Novos cupões" },
  { section: "changed", icon: "✏️", title: "Cupões alterados" },
  { section: "balance", icon: "💳", title: "Saldo em cartão" },
];
const day = new Intl.DateTimeFormat("pt-PT", { day: "2-digit", month: "2-digit", timeZone: "Europe/Lisbon" });

function accountList(names, allAccounts) {
  if (allAccounts.length > 1 && allAccounts.every((name) => names.includes(name)))
    return "Todas as contas";
  return allAccounts.filter((name) => names.includes(name))
    .concat(names.filter((name) => !allAccounts.includes(name)))
    .join(", ");
}

function couponBlock(group, allAccounts) {
  const c = group.coupon;
  const lines = [
    `${c.brand} · ${c.discount || "Desconto na imagem"} · Código ${c.code}`,
    c.description,
    group.kind === "expiry" ? `Válido até ${c.endDate}` : `${c.startDate} → ${c.endDate}`,
    accountList(group.accounts, allAccounts),
  ];
  if (group.unconfirmed.length)
    lines.push(`Por confirmar no portal (a última verificação falhou): ${accountList(group.unconfirmed, allAccounts)}`);
  return lines.join("\n");
}

// Builds one or more Telegram messages from every pending outbox row.
// The same coupon in several accounts becomes one entry that lists the accounts.
export function buildDigest(items, allAccounts = [], now = new Date()) {
  const groups = new Map();
  const blocks = [];
  for (const item of items) {
    const notice = item.payload ? JSON.parse(item.payload) : null;
    if (notice?.coupon) {
      const key = JSON.stringify([notice.kind, notice.coupon]);
      if (!groups.has(key))
        groups.set(key, { kind: notice.kind, coupon: notice.coupon, accounts: [], unconfirmed: [], ids: [] });
      const group = groups.get(key);
      if (!group.accounts.includes(notice.account)) group.accounts.push(notice.account);
      if (notice.unconfirmed && !group.unconfirmed.includes(notice.account)) group.unconfirmed.push(notice.account);
      group.ids.push(item.id);
    } else {
      blocks.push({ section: item.id.startsWith("balance:") ? "balance" : "warning", text: item.message, ids: [item.id] });
    }
  }
  const sorted = [...groups.values()].sort((a, b) =>
    a.kind === "expiry"
      ? a.coupon.endDate.localeCompare(b.coupon.endDate) || a.coupon.brand.localeCompare(b.coupon.brand)
      : a.coupon.brand.localeCompare(b.coupon.brand) || a.coupon.description.localeCompare(b.coupon.description));
  for (const group of sorted)
    blocks.push({ section: group.kind, text: couponBlock(group, allAccounts), ids: group.ids });
  const order = SECTIONS.map(({ section }) => section);
  blocks.sort((a, b) => order.indexOf(a.section) - order.indexOf(b.section));
  if (!blocks.length) return [];

  const counts = SECTIONS.map(({ section, title }) => [title, blocks.filter((b) => b.section === section).length])
    .filter(([, count]) => count)
    .map(([title, count]) => `${title}: ${count}`);
  const header = `Cupões Continente · ${day.format(now)}\n${counts.join(" · ")}`;
  const messages = [];
  let current = null;
  for (const block of blocks) {
    const { icon, title } = SECTIONS.find(({ section }) => section === block.section);
    const heading = `${icon} ${title}`;
    const addition = current?.section === block.section ? `\n\n${block.text}` : `\n\n${heading}\n\n${block.text}`;
    if (current && current.text.length + addition.length <= MESSAGE_LIMIT) {
      current.text += addition;
      current.ids.push(...block.ids);
      current.section = block.section;
      continue;
    }
    const start = messages.length ? `Cupões Continente (continuação)` : header;
    current = {
      text: `${start}\n\n${heading}\n\n${block.text}`.slice(0, MESSAGE_LIMIT),
      ids: [...block.ids],
      section: block.section,
    };
    messages.push(current);
  }
  return messages.map(({ text, ids }) => ({ text, ids }));
}

export async function flushNotifications(
  db,
  {
    token = process.env.TELEGRAM_BOT_TOKEN,
    chatId = process.env.TELEGRAM_CHAT_ID,
    fetchImpl = fetch,
    now = new Date(),
  } = {},
) {
  if (!token || !chatId) return { configured: false, sent: 0 };
  let sent = 0;
  // A prior process may have died after Telegram accepted a message.
  db.prepare(
    "UPDATE outbox SET state='uncertain',error='DELIVERY_UNKNOWN' WHERE state='sending'",
  ).run();
  const pending = db
    .prepare("SELECT * FROM outbox WHERE state='pending' AND attempts<3 ORDER BY created_at")
    .all();
  const attempts = new Map(pending.map((item) => [item.id, item.attempts]));
  const allAccounts = db.prepare("SELECT name FROM accounts ORDER BY id").all().map((a) => a.name);
  const messages = buildDigest(pending, allAccounts, now);
  const mark = (ids, sql, ...values) => {
    const statement = db.prepare(sql);
    for (const id of ids) statement.run(...values, id);
  };
  for (const [index, message] of messages.entries()) {
    if (index) await new Promise((resolve) => setTimeout(resolve, 1100));
    mark(message.ids, "UPDATE outbox SET state='sending',attempts=attempts+1 WHERE id=?");
    try {
      const response = await fetchImpl(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: message.text,
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(15000),
        },
      );
      const result = await response.json();
      if (response.ok && result.ok) {
        mark(message.ids, "UPDATE outbox SET state='sent',sent_at=?,error=NULL WHERE id=?", new Date().toISOString());
        sent++;
      } else {
        const retryable = response.status === 429 || response.status >= 500;
        for (const id of message.ids)
          db.prepare("UPDATE outbox SET state=?,error=? WHERE id=?").run(
            retryable && attempts.get(id) < 2 ? "pending" : "failed",
            `TELEGRAM_${response.status}`,
            id,
          );
        break;
      }
    } catch {
      mark(message.ids, "UPDATE outbox SET state='uncertain',error='DELIVERY_UNKNOWN' WHERE id=?");
      break;
    }
  }
  return { configured: true, sent };
}

const cardTime = new Intl.DateTimeFormat("pt-PT", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Lisbon" });

// The server calls this only for new authorizations; a reused one is not sent again.
export async function sendCardPhoto(
  db,
  accountId,
  { expiresAt },
  {
    token = process.env.TELEGRAM_BOT_TOKEN,
    chatId = process.env.TELEGRAM_CHAT_ID,
    fetchImpl = fetch,
  } = {},
) {
  if (!token || !chatId) return false;
  const { image } = db.prepare("SELECT image FROM card_sessions WHERE account_id=? AND expires_at=?").get(accountId, expiresAt);
  const name = db.prepare("SELECT name FROM accounts WHERE id=?").get(accountId)?.name || accountId;
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", `💳 ${name} · Cartão ativo até ${cardTime.format(new Date(expiresAt))}`);
  form.append("photo", new Blob([image], { type: "image/png" }), "cartao.png");
  const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST", body: form, signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw Error(`TELEGRAM_${response.status}`);
  return true;
}
