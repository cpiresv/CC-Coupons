import { useState } from "react";
import { failureReason } from "../../src/status.js";

const instant = new Intl.DateTimeFormat("pt-PT", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Lisbon" });
const stages = { opening: "Ao abrir a conta", advent: "No calendário de Natal", balance: "Ao ler o saldo", coupons: "Ao ler os cupões" };

function SavedScreen({ id, offline }) {
  const [screen, setScreen] = useState("");
  const [error, setError] = useState(false);
  async function load(event) {
    if (!event.currentTarget.open || screen) return;
    setError(false);
    try {
      const response = await fetch(`/api/failures/${id}/screen`, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw Error();
      setScreen(await response.text());
    } catch { setError(true); }
  }
  return (
    <details onToggle={load}>
      <summary>Ver ecrã guardado</summary>
      {screen ? <pre tabIndex="0">{screen}</pre>
        : <p>{error ? offline ? "Volte a ligar ao computador para ver o ecrã." : "Não foi possível abrir o ecrã guardado." : "A carregar…"}</p>}
    </details>
  );
}

export default function CheckFailures({ failures, account, accountName, offline }) {
  const [all, setAll] = useState(false);
  const selected = failures.filter((failure) => account === "all" || failure.accountId === account);
  const shown = all ? selected : selected.slice(0, 5);
  return (
    <section className="history check-failures" aria-labelledby="check-failures-title">
      <h2 id="check-failures-title">Falhas das verificações</h2>
      <p className="fine-print">As últimas 60 falhas, com o ecrã que a app mostrava. Nomes, números e valores são retirados antes de guardar.</p>
      {shown.map((failure) => (
        <article key={failure.id}>
          <time dateTime={failure.at}>{instant.format(new Date(failure.at))}</time>
          <div>
            <h3>{accountName(failure.accountId)} · {failure.stage === "balance" ? "O saldo não foi confirmado." : failureReason(failure.code)}</h3>
            <p>
              {stages[failure.stage] || failure.stage}{failure.step && ` · ${failure.step}`}
              {failure.appVersion && ` · app ${failure.appVersion}`} · {failure.code}
            </p>
            {failure.recovered && <p>Resolvida na segunda tentativa.</p>}
            {failure.hasScreen && <SavedScreen id={failure.id} offline={offline} />}
          </div>
        </article>
      ))}
      {!selected.length && <p className="empty">Não há falhas guardadas para esta seleção.</p>}
      {selected.length > shown.length && <button className="text-button" onClick={() => setAll(true)}>Mostrar todas ({selected.length})</button>}
    </section>
  );
}
