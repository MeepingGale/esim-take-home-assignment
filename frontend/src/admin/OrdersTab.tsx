import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { errorText, holdText, revenueSourceText } from "../lib/admin";
import { aGet, aPost } from "./call";
import { RefundCard } from "./RefundCard";
import type { AdminOrder, AdminUnit, Profit, RefundView } from "./types";
import { useSimStatus } from "./useSimStatus";

const CHANNELS = ["", "WEBSITE", "SHOPEE", "LAZADA"];
const STATUSES = ["", "RECEIVED", "FULFILLING", "COMPLETED", "PARTIALLY_FAILED", "CANCELLED"];

export function OrdersTab() {
  const [channel, setChannel] = useState("");
  const [status, setStatus] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const qs = new URLSearchParams({ ...(channel && { channel }), ...(status && { status }) }).toString();
  const q = useQuery({ queryKey: ["admin-orders", channel, status], queryFn: () => aGet<AdminOrder[]>(`/admin/orders${qs ? `?${qs}` : ""}`), refetchInterval: 5000 });

  return (
    <>
      <div className="inline">
        <label>Channel<select value={channel} onChange={(e) => setChannel(e.target.value)}>{CHANNELS.map((c) => <option key={c} value={c}>{c || "All"}</option>)}</select></label>
        <label>Status<select value={status} onChange={(e) => setStatus(e.target.value)}>{STATUSES.map((s) => <option key={s} value={s}>{s || "All"}</option>)}</select></label>
        <button onClick={() => q.refetch()}>Refresh</button>
      </div>
      {q.isPending && <p className="muted">Loading…</p>}
      {q.error && <p className="error" role="alert">{errorText(q.error)}</p>}
      {q.data && (
        <table>
          <thead><tr><th>Order</th><th>Channel</th><th>Status</th><th>Units</th><th>Paid (MYR)</th><th>Paid at</th><th></th></tr></thead>
          <tbody>
            {q.data.map((o) => (
              <tr key={o.id} aria-selected={selected === o.id}>
                <td>{o.externalOrderId}</td><td>{o.channel}</td><td>{o.status}</td>
                <td>{o.units.length} ({[...new Set(o.units.map((u) => u.status))].join(", ")})</td>
                <td>{o.totalPaidMyr}</td><td>{new Date(o.paidAt).toLocaleString()}</td>
                <td><button onClick={() => setSelected(selected === o.id ? null : o.id)}>{selected === o.id ? "Close" : "Detail"}</button></td>
              </tr>
            ))}
            {q.data.length === 0 && <tr><td colSpan={7} className="muted">No orders.</td></tr>}
          </tbody>
        </table>
      )}
      {selected && <OrderDetail id={selected} />}
    </>
  );
}

/** Refreshes every 3 s: issuance, webhooks and marketplace events land asynchronously. Scrolled into view when opened. */
export function OrderDetail({ id }: { id: string }) {
  const top = useRef<HTMLElement>(null);
  const order = useQuery({ queryKey: ["admin-order", id], queryFn: () => aGet<AdminOrder>(`/admin/orders/${id}`), refetchInterval: 3000 });
  const profit = useQuery({ queryKey: ["admin-profit", id], queryFn: () => aGet<Profit>(`/admin/orders/${id}/profit`), refetchInterval: 3000 });
  const refunds = useQuery({ queryKey: ["admin-refunds"], queryFn: () => aGet<RefundView[]>("/admin/refunds"), refetchInterval: 3000 });
  const sim = useSimStatus();
  const mine = refunds.data?.filter((r) => r.orderId === id) ?? [];
  const o = order.data;
  const p = profit.data;
  const loaded = !order.isPending && !profit.isPending && !refunds.isPending;
  useEffect(() => {
    // once its content is in (a card still loading at the page end cannot scroll up); a statement: newer browsers return a promise, which must not become the cleanup
    if (loaded) top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [id, loaded]);
  const pos = new Map((o?.units ?? []).map((u, i) => [u.id, i + 1])); // unitIndex restarts per line; show one number per eSIM
  // a terminated plan: the provider's stored status stays what it last reported (e.g. INUSE)
  const terminated = new Set(mine.flatMap((r) => r.units.filter((u) => u.terminateResult === "TERMINATED").map((u) => u.unitId)));

  return (
    <section className="card" aria-label="Order detail" ref={top}>
      {order.error && <p className="error" role="alert">{errorText(order.error)}</p>}
      {o && (
        <>
          <h2>Order {o.externalOrderId} <span className="muted">{o.channel} / {o.status}</span></h2>
          <h3>Units</h3>
          <table>
            <thead><tr><th>#</th><th>Product</th><th>Status</th><th>Hold</th><th>Provider status / profile</th><th>QR (masked)</th><th>Cost USD</th>{sim.data && <th>Simulate usage</th>}</tr></thead>
            <tbody>{o.units.map((u) => <UnitRow key={u.id} n={pos.get(u.id)!} u={u} sim={!!sim.data} orderId={id} terminated={terminated.has(u.id)} />)}</tbody>
          </table>
          <h3>Purchase attempts</h3>
          <p className="muted">One idempotency key per attempt (last 8 characters shown). An unknown outcome is re-sent with the same key (sends &gt; 1); 5044/4000/4010 close the attempt and the next one gets a new key.</p>
          <table>
            <thead><tr><th>Unit</th><th>Attempt</th><th>Key</th><th>Channel order no</th><th>Status</th><th>Error</th><th>Sends</th></tr></thead>
            <tbody>
              {o.units.flatMap((u) => (u.attempts ?? []).map((a) => (
                <tr key={`${u.id}-${a.attemptNo}`}>
                  <td>{pos.get(u.id)}</td><td>{a.attemptNo}</td><td><code>…{a.idempotencyKeyTail}</code></td><td className="muted">{a.channelOrderNo}</td>
                  <td>{a.status}</td><td>{a.errorCode ? <span className="error">{a.errorCode}</span> : "-"}</td><td>{a.sendCount}</td>
                </tr>
              )))}
            </tbody>
          </table>
        </>
      )}
      <h3>Profit</h3>
      {profit.error && <p className="error" role="alert">{errorText(profit.error)}</p>}
      {p && (
        <dl className="kv">
          <dt>Revenue (MYR)</dt>
          <dd>{p.revenueMyr} <span className="muted" title={p.revenueSource}>{revenueSourceText(p.revenueSource, p.revenueFinal)}</span>{!p.revenueFinal && <> <span className="badge warn">excludes marketplace commission until settled</span></>}</dd>
          <dt>eSIM cost (MYR)</dt><dd>{p.esimCostMyr}</dd>
          <dt>Provider credits (MYR)</dt><dd>{p.providerCreditsMyr} {p.providerCreditsPending > 0 && <span className="muted">({p.providerCreditsPending} pending, counted as 0)</span>}</dd>
          <dt>Buyer refunds (MYR)</dt><dd>{p.buyerRefundsMyr}</dd>
          <dt>Profit (MYR)</dt><dd><strong>{p.profitMyr}</strong> <span className="muted">= revenue − eSIM cost + provider credits</span></dd>
        </dl>
      )}
      {p && <p className="muted">{p.fxNote}</p>}
      <h3>Refunds</h3>
      {mine.length === 0 && <p className="muted">No refunds.</p>}
      {mine.map((r) => <RefundCard key={r.id} r={r} orderId={id} pos={pos} />)}
    </section>
  );
}

function UnitRow({ n, u, sim, orderId, terminated }: { n: number; u: AdminUnit; sim: boolean; orderId: string; terminated: boolean }) {
  const qc = useQueryClient();
  // the mock provider reports the new status and posts signed eventType 5 (and 4) webhooks through the real route
  const usage = useMutation({
    mutationFn: (orderStatus: "INUSE" | "USED") => aPost("/admin/simulate/provider/usage", { unitId: u.id, orderStatus, ...(orderStatus === "INUSE" ? { profileState: "Enabled" } : {}) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-order", orderId] }),
  });
  return (
    <tr>
      <td>{n}</td><td>{u.productCode}</td><td><strong>{u.status}</strong></td>
      <td>{holdText(u)}</td>
      <td>{terminated ? "terminated" : (u.providerOrderStatus ?? "-")} / {u.profileState ?? "-"}</td>
      <td>{u.qrCode ?? "-"}</td><td>{u.costUsd}</td>
      {sim && (
        <td>
          {u.iccid ? (
            <>
              <button disabled={usage.isPending} onClick={() => usage.mutate("INUSE")}>Mark in use (INUSE)</button>{" "}
              <button disabled={usage.isPending} onClick={() => usage.mutate("USED")}>Mark used up (USED)</button>
            </>
          ) : <span className="muted">not issued yet</span>}
          {usage.error && <div className="error" role="alert">{errorText(usage.error)}</div>}
        </td>
      )}
    </tr>
  );
}
