import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { errorText } from "../lib/admin";
import { aGet } from "./call";
import type { AdminOrder, InboxMessage } from "./types";

/** What buyers would have received (demo inbox, simulator only): the only place an order link is shown. */
export function BuyerInbox({ active }: { active: boolean }) {
  const [orderId, setOrderId] = useState("");
  const inbox = useQuery({ queryKey: ["sim-outbox"], queryFn: () => aGet<InboxMessage[]>("/admin/simulate/outbox"), refetchInterval: active ? 3000 : false });
  const orders = useQuery({ queryKey: ["sim-orders"], queryFn: () => aGet<AdminOrder[]>("/admin/orders"), refetchInterval: active ? 5000 : false });
  const byId = new Map((orders.data ?? []).map((o) => [o.id, o]));
  const product = new Map((orders.data ?? []).flatMap((o) => o.units.map((u) => [u.id, u.productCode] as const)));
  const ids = [...new Set((inbox.data ?? []).map((m) => m.orderId))];
  const shown = (inbox.data ?? []).filter((m) => !orderId || m.orderId === orderId);
  return (
    <fieldset className="card">
      <legend>Buyer messages</legend>
      <p className="muted">The delivery stub's messages, newest first. Each link is the buyer's order page (QR). In memory: an API restart forgets them.</p>
      <label>Order<select value={orderId} onChange={(e) => setOrderId(e.target.value)}>
        <option value="">All</option>
        {ids.map((id) => <option key={id} value={id}>{byId.get(id)?.externalOrderId ?? id} ({byId.get(id)?.channel ?? "?"})</option>)}
      </select></label>
      {inbox.error && <p className="error" role="alert">{errorText(inbox.error)}</p>}
      <table>
        <thead><tr><th>Sent</th><th>Order</th><th>eSIM</th><th>ICCID</th><th>Buyer link</th></tr></thead>
        <tbody>
          {shown.map((m) => (
            <tr key={`${m.unitId}-${m.at}`}>
              <td>{new Date(m.at).toLocaleTimeString()}</td>
              <td>{byId.get(m.orderId)?.externalOrderId ?? m.orderId} <span className="muted">{m.channel}</span></td>
              <td>{product.get(m.unitId) ?? "?"}</td><td className="muted">{m.iccid}</td>
              <td><a href={m.orderLink} target="_blank" rel="noreferrer">Open order page</a></td>
            </tr>
          ))}
          {shown.length === 0 && <tr><td colSpan={5} className="muted">No messages yet.</td></tr>}
        </tbody>
      </table>
    </fieldset>
  );
}
