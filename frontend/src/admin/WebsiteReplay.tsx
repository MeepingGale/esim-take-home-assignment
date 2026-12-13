import { useState } from "react";
import { ApiError } from "../api";
import { errorText, replayView } from "../lib/admin";

const EMAIL = "demo-buyer@example.com";

/** Calls the public demo checkout like the shop does; shows only status, order id and created (never the access token). */
async function checkout(body: unknown) {
  const res = await fetch("/api/shop/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data?.error ?? res.statusText, data?.details);
  return replayView(res.status, data);
}

export function WebsiteReplay({ productCode, quantity, enabled, onOrder }: { productCode: string; quantity: number; enabled: boolean; onOrder: (externalOrderId: string) => void }) {
  const [sent, setSent] = useState<{ externalOrderId: string; quantity: number } | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  async function send(label: string, externalOrderId: string, qty: number) {
    setBusy(true);
    try {
      const r = await checkout({ externalOrderId, buyer: { email: EMAIL }, items: [{ productCode, quantity: qty }] });
      setLog((l) => [...l, `${label}: HTTP ${r.status}, order ${externalOrderId} (id ${r.orderId}), created: ${r.created}`]);
      onOrder(externalOrderId);
    } catch (e) {
      setLog((l) => [...l, `${label}: ${e instanceof ApiError ? `HTTP ${e.status} ` : ""}${errorText(e)}`]);
    } finally {
      setBusy(false);
    }
  }
  const ok = enabled && !!productCode && quantity >= 1 && quantity <= 10;
  return (
    <fieldset className="card">
      <legend>Website checkout replay</legend>
      {!enabled && <p className="error">MOCK_CHECKOUT_ENABLED is off: /shop/checkout does not exist.</p>}
      <p>
        <button type="button" disabled={busy || !ok} onClick={() => { const id = `SIMWEB-${crypto.randomUUID().slice(0, 8)}`; setSent({ externalOrderId: id, quantity }); setLog([]); void send("New checkout", id, quantity); }}>
          New website checkout
        </button>{" "}
        <button type="button" disabled={busy || !sent} onClick={() => sent && void send("Same request again", sent.externalOrderId, sent.quantity)}>Replay same request</button>{" "}
        <button type="button" disabled={busy || !sent || sent.quantity >= 10} onClick={() => sent && void send("Same id, quantity + 1", sent.externalOrderId, sent.quantity + 1)}>Replay with a changed quantity</button>
      </p>
      <p className="muted">Uses the product code and quantity above. Expect 201 created: true, then 200 created: false (same order, nothing bought), then 409 IDEMPOTENCY_CONFLICT.</p>
      <ul aria-live="polite">{log.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </fieldset>
  );
}
