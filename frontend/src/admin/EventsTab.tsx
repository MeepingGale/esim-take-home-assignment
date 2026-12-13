import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { errorText } from "../lib/admin";
import { aGet } from "./call";
import type { InboundEventView } from "./types";

const SOURCES = ["", "PROVIDER", "SHOPEE", "LAZADA"];
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString() : null);

/** The webhook / push inbox: every inbound event is stored (unique per source + dedupe key) before the reply, then processed. */
export function EventsTab() {
  const [source, setSource] = useState("");
  const q = useQuery({
    queryKey: ["inbound-events", source],
    queryFn: () => aGet<InboundEventView[]>(`/admin/inbound-events?limit=50${source ? `&source=${source}` : ""}`),
    refetchInterval: 3000,
  });
  return (
    <>
      <div className="inline">
        <label>Source<select value={source} onChange={(e) => setSource(e.target.value)}>{SOURCES.map((s) => <option key={s} value={s}>{s || "All"}</option>)}</select></label>
        <button onClick={() => q.refetch()}>Refresh</button>
      </div>
      <ul className="muted">
        <li>One row per distinct event. A duplicate push or replayed webhook has the same dedupe key, so it adds no row and is not processed again.</li>
        <li>Bad signature: stored with signature <strong className="error">INVALID</strong>, answered 401, never processed.</li>
        <li>Processed blank = waiting for the worker; attempts and last error show failed processing (retried).</li>
      </ul>
      {q.error && <p className="error" role="alert">{errorText(q.error)}</p>}
      {q.data && (
        <table>
          <caption className="muted">Newest 50, refreshed every 3 s. Payloads are never shown; Ref is the order the event is about (a provider failure: its key's last 8 characters).</caption>
          <thead><tr><th>Received</th><th>Source</th><th>Kind</th><th>Ref</th><th>Dedupe key</th><th>Signature</th><th>Processed</th><th>Attempts</th><th>Last error</th></tr></thead>
          <tbody>
            {q.data.map((e) => (
              <tr key={e.id} className={!e.signatureValid || e.lastError ? "flag" : undefined}>
                <td>{time(e.receivedAt)}</td><td>{e.source}</td><td title={e.kind}>{e.kindLabel}</td><td>{e.ref ?? "-"}</td><td><code>{e.dedupeKeyShort}</code></td>
                <td>{e.signatureValid ? "valid" : <strong className="error">INVALID</strong>}</td>
                <td>{time(e.processedAt) ?? <span className="muted">{e.signatureValid ? "pending" : "never (rejected)"}</span>}</td><td>{e.attempts}</td>
                <td>{e.lastError ? <span className="error">{e.lastError}</span> : "-"}</td>
              </tr>
            ))}
            {q.data.length === 0 && <tr><td colSpan={9} className="muted">No events.</td></tr>}
          </tbody>
        </table>
      )}
    </>
  );
}
