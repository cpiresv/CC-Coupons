import { Check, CircleAlert, Clock3 } from "lucide-react";
import { dayStatus } from "../../src/status.js";

const time = new Intl.DateTimeFormat("pt-PT", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Lisbon" });
const listed = new Intl.ListFormat("pt-PT", { type: "conjunction" });

export default function DayStatus({ data, checking }) {
  const now = new Date(data.offline ? data.savedAt : Date.now() + (data.clockOffsetMs || 0));
  const accounts = data.accounts.map((account) => ({ account, status: dayStatus(account, now, data.dailyTime) }));
  const open = accounts.filter(({ status }) => status.state !== "read");
  const balances = accounts.filter(({ status }) => status.state === "read" && status.balance === "missing").map(({ account }) => account.name);
  // While a check runs, today's result is not known yet.
  if (checking || !accounts.length || (data.running && open.some(({ status }) => status.state !== "failed"))) return null;
  const waiting = open.length > 0 && open.every(({ status }) => status.state === "waiting");
  const attention = open.length > 0 && !waiting;
  const lastRead = accounts.map(({ account }) => account.last_success).filter(Boolean).sort().at(-1);
  const title = !open.length
    ? `Hoje: ${accounts.length === 1 ? "a conta foi lida" : `as ${accounts.length} contas foram lidas`}, a última às ${time.format(new Date(lastRead))}.`
    : waiting
      ? `Hoje: a verificação começa às ${data.dailyTime}.`
      : `Hoje: ${accounts.filter(({ status }) => status.readToday).length} de ${accounts.length} contas lidas.`;
  const Icon = attention ? CircleAlert : waiting ? Clock3 : Check;
  return (
    <section className={`day-status ${attention ? "attention" : ""}`} aria-label="Leitura de hoje">
      <p className="day-status-title"><Icon size={18} aria-hidden="true" /><strong>{title}</strong>{!open.length && !balances.length && " Não precisa de fazer nada."}</p>
      {attention && <ul>
        {open.map(({ account, status }) => (
          <li key={account.id}>
            <strong>{account.name}</strong>
            <div>
              <p>{status.reason}{status.readToday && " Já tinha sido lida hoje antes desta falha."}</p>
              {status.action && <p className="day-status-action">{status.action}{status.openApp && " Os passos estão na conta, em baixo."}</p>}
            </div>
          </li>
        ))}
      </ul>}
      {balances.length > 0 && <p className="day-status-note">
        Cupões lidos, mas o saldo não foi atualizado: {listed.format(balances)}. O valor anterior foi mantido.
      </p>}
    </section>
  );
}
