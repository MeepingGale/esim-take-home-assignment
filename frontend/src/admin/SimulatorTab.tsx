import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { errorText, holdText } from "../lib/admin";
import { simSummary } from "../lib/sim";
import { BuyerInbox } from "./BuyerInbox";
import { aGet, aPost } from "./call";
import { ProviderPanel, SignaturePanel } from "./SimPanels";
import type { AdminOrder } from "./types";
import { useSimStatus } from "./useSimStatus";
import { WebsiteReplay } from "./WebsiteReplay";

interface Result {
  n: number;
  label: string;
  path: string;
  body?: Record<string, unknown>;
  error?: string;
}

/**
 * Fires simulator routes; one summary line per action (newest first, raw JSON on demand) stays in view at the bottom, and the
 * order the last action touched is shown below. `active`: the tab is shown (it stays mounted while hidden; its polling pauses).
 */
export function SimulatorTab({ active }: { active: boolean }) {
  const status = useSimStatus();
  const [productCode, setProductCode] = useState("");
  const [qty, setQty] = useState("2");
  const [orderRef, setOrderRef] = useState(""); // Shopee orderSn or Lazada orderId
  const [itemIds, setItemIds] = useState(""); // Lazada order item ids, comma separated
  const [returnQty, setReturnQty] = useState("1");
  const [skipPush, setSkipPush] = useState(false);
  const [reverseType, setReverseType] = useState<"RETURN" | "CANCEL">("RETURN");
  const [completed, setCompleted] = useState(true);
  const [results, setResults] = useState<Result[]>([]);
  const [watch, setWatch] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(label: string, path: string, body: unknown = {}) {
    setBusy(true);
    const add = (r: Omit<Result, "n" | "label" | "path">) => setResults((rs) => [{ n: (rs[0]?.n ?? 0) + 1, label, path, ...r }, ...rs].slice(0, 20));
    try {
      const r = await aPost<Record<string, unknown>>(path.startsWith("/") ? path : `/admin/simulate/${path}`, body);
      add({ body: r });
      const ref = (r.orderSn ?? r.orderId) as string | undefined;
      if (ref) {
        setOrderRef(ref);
        setWatch(ref);
      }
      if (Array.isArray(r.orderItemIds)) setItemIds(r.orderItemIds.join(","));
    } catch (e) {
      add({ error: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  if (status.isPending) return <p className="muted">Loading…</p>;
  if (status.error) return <p className="error" role="alert">{errorText(status.error)}</p>;
  const s = status.data;
  if (!s) return <p className="muted">The simulator is disabled (SIMULATOR_ENABLED=false).</p>;

  const n = Number(qty);
  const items = itemIds.split(",").map((x) => x.trim()).filter(Boolean);
  const btn = (label: string, path: string, body?: unknown, disabled = false) => (
    <button type="button" disabled={busy || disabled} onClick={() => run(label, path, body)}>{label}</button>
  );

  return (
    <>
      <p className="muted">
        Provider {s.providerMode}, marketplaces {s.marketplaceMode}, reconciliation after {Math.round(s.reconcileAfterMs / 1000)} s. Mock state (orders, costs, messages) is in memory: an API restart forgets it.
      </p>
      {s.marketplaceMode !== "mock" && <p className="error">MARKETPLACE_MODE is not mock: most Shopee/Lazada actions answer 409.</p>}
      {!s.secretsConfigured.shopee && <p className="error">SHOPEE_PARTNER_KEY is empty: Shopee pushes cannot be signed, Shopee actions fail.</p>}
      {!s.secretsConfigured.lazada && <p className="error">LAZADA_APP_SECRET is empty: Lazada pushes cannot be signed, Lazada actions fail.</p>}

      <fieldset className="card">
        <legend>Listings</legend>
        <p>{btn("Publish SHOPEE", "publish", { channel: "SHOPEE" })} {btn("Publish LAZADA", "publish", { channel: "LAZADA" })}</p>
        <p className="muted">Gives draft listings mock platform ids and sets them LIVE, so price changes get pushed.</p>
      </fieldset>

      <fieldset className="card">
        <legend>Order inputs</legend>
        <label>Product code<input list="sim-codes" value={productCode} onChange={(e) => setProductCode(e.target.value)} placeholder="e.g. a provider product code" /></label>
        <AllCodes />
        <label>Quantity<input inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
        <label>Existing order (Shopee orderSn or Lazada orderId)<input value={orderRef} onChange={(e) => { setOrderRef(e.target.value); setWatch(e.target.value || null); }} /></label>
      </fieldset>

      <fieldset className="card">
        <legend>Shopee</legend>
        <label className="check"><input type="checkbox" checked={skipPush} onChange={(e) => setSkipPush(e.target.checked)} /> Skip the push (only the poll can find the order)</label>
        <p>
          {btn(`Shopee order qty ${n || "N"}`, "shopee/order", { productCode, quantity: n, skipPush }, !productCode || !(n >= 1))}{" "}
          {btn("Push again", "shopee/push-again", { orderSn: orderRef }, !orderRef)}{" "}
          {btn("Run Shopee poll now", "poll", { channel: "SHOPEE" })}{" "}
          {btn("Complete (escrow)", "shopee/complete", { orderSn: orderRef }, !orderRef)}
        </p>
        <p>
          {btn("Buyer cancels", "shopee/cancel", { orderSn: orderRef }, !orderRef)}{" "}
          {btn("Platform cancelled", "shopee/cancelled", { orderSn: orderRef }, !orderRef)}
        </p>
        <p className="muted">Buyer cancels: accepted only if nothing was delivered (D9). Platform cancelled: Shopee already refunded the buyer, so every unit is refunded.</p>
        <label>Units to return<input inputMode="numeric" value={returnQty} onChange={(e) => setReturnQty(e.target.value)} /></label>
        <p>{btn(`Return ${Number(returnQty) || "N"} unit(s)`, "shopee/return", { orderSn: orderRef, quantity: Number(returnQty) }, !orderRef || !(Number(returnQty) >= 1))}</p>
      </fieldset>

      <fieldset className="card">
        <legend>Lazada</legend>
        <p>
          {btn("Lazada qty-3 order", "lazada/order", { productCode, quantity: 3 }, !productCode)}{" "}
          {btn("Lazada order qty from input", "lazada/order", { productCode, quantity: n }, !productCode || !(n >= 1))}{" "}
          {btn("Run Lazada poll now", "poll", { channel: "LAZADA" })}{" "}
          {btn("Settle (finance)", "lazada/settle", { orderId: orderRef }, !orderRef)}
        </p>
        <label>Order item ids (comma separated; filled after a Lazada order)<input value={itemIds} onChange={(e) => setItemIds(e.target.value)} /></label>
        <div className="inline">
          <label>Reverse type<select value={reverseType} onChange={(e) => setReverseType(e.target.value as "RETURN" | "CANCEL")}><option>RETURN</option><option>CANCEL</option></select></label>
          <label className="check"><input type="checkbox" checked={completed} onChange={(e) => setCompleted(e.target.checked)} /> Already refunded by Lazada</label>
          {btn("Send reverse order", "lazada/reverse", { orderId: orderRef, orderItemIds: items, requestType: reverseType, completed }, !orderRef || items.length === 0)}
          {btn("Buyer cancels item(s)", "lazada/cancel-item", { orderId: orderRef, orderItemIds: items }, !orderRef || items.length === 0)}
        </div>
        <p className="muted">A requested RETURN waits for an admin (Orders → Complete refund). Buyer cancels item(s): accepted only if none was delivered (D9).</p>
      </fieldset>

      <ProviderPanel run={run} busy={busy} status={s} productCode={productCode} />
      <SignaturePanel run={run} busy={busy} />
      <WebsiteReplay productCode={productCode} quantity={n} enabled={s.mockCheckoutEnabled} onOrder={setWatch} />

      {results.length > 0 && (
        <section className="card results" aria-label="Results" aria-live="polite">
          <h2>Results <span className="muted">(newest first)</span></h2>
          <ul>
            {results.map((r) => (
              <li key={r.n}>
                <strong>{r.label}</strong>: {r.error ? <span className="error" role="alert">{r.error}</span> : simSummary(r.path, r.body!)}
                {r.body && <details><summary>raw</summary><pre>{JSON.stringify(r.body, null, 2)}</pre></details>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {watch && <WatchedOrder externalId={watch} active={active} />}
      <BuyerInbox active={active} />
    </>
  );
}

/** Datalist of every product code on the Shopee and Lazada grids. */
function AllCodes() {
  const s = useQuery({ queryKey: ["sim-codes"], queryFn: async () => (await aGet<{ variations: { productCode: string }[] }[]>("/admin/listings?channel=SHOPEE")).flatMap((l) => l.variations.map((v) => v.productCode)) });
  return <datalist id="sim-codes">{(s.data ?? []).map((c) => <option key={c} value={c} />)}</datalist>;
}

/** Polls the admin order list for the order the last action touched; intake and fulfilment are asynchronous. */
function WatchedOrder({ externalId, active }: { externalId: string; active: boolean }) {
  const q = useQuery({ queryKey: ["sim-order", externalId], queryFn: () => aGet<AdminOrder[]>("/admin/orders"), refetchInterval: active ? 2000 : false });
  const o = q.data?.find((x) => x.externalOrderId === externalId);
  return (
    <section className="card" aria-label="Resulting order">
      <h2>Order {externalId}</h2>
      {!o ? <p className="muted">Not ingested yet. Refreshing every 2 s.</p> : (
        <>
          <p>{o.channel} / <strong>{o.status}</strong> / paid {o.totalPaidMyr} MYR <span className="muted">(details: Orders tab)</span></p>
          <ul>{o.units.map((u, i) => <li key={u.id}>eSIM {i + 1}: {u.status}{holdText(u) !== "-" ? ` (${holdText(u)})` : ""}</li>)}</ul>
        </>
      )}
    </section>
  );
}
