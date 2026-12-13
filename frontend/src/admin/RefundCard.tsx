import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { buyerAmountsPayload, creditText, errorText, usageText } from "../lib/admin";
import { aPost, aPut } from "./call";
import type { RefundUnitView, RefundView } from "./types";

/** One refund of the order: suggested case, per-unit buyer amount, usage seen, terminate result, provider credit. */
export function RefundCard({ r, orderId, pos }: { r: RefundView; orderId: string; pos: Map<string, number> }) {
  const qc = useQueryClient();
  const done = () => {
    qc.invalidateQueries({ queryKey: ["admin-refunds"] });
    qc.invalidateQueries({ queryKey: ["admin-profit", orderId] });
    qc.invalidateQueries({ queryKey: ["admin-order", orderId] });
  };
  const website = r.channel === "WEBSITE";
  const [typed, setTyped] = useState<Record<string, string>>({}); // buyer amount per unit; untouched units default to the unit price
  const complete = useMutation({
    mutationFn: () => aPost(`/admin/refunds/${r.id}/complete`, website ? { buyerAmounts: buyerAmountsPayload(r.units.map((u) => ({ unitId: u.unitId, paidMyr: u.paidMyr })), typed) } : {}),
    onSuccess: done,
  });
  const reject = useMutation({ mutationFn: () => aPost(`/admin/refunds/${r.id}/reject`, {}), onSuccess: done });
  return (
    <div className="refund">
      <p>
        <strong>{r.externalRefundId}</strong> <span className="muted">{r.channel} / {r.status}</span> · {r.status === "REQUESTED" ? "suggested case" : "case"} <strong>{r.refundCase}</strong> · buyer refund {r.buyerRefundMyr} MYR
      </p>
      {r.status === "REQUESTED" && (
        <p>
          <button onClick={() => complete.mutate()} disabled={complete.isPending || reject.isPending}>Complete refund</button>{" "}
          <button onClick={() => reject.mutate()} disabled={complete.isPending || reject.isPending}>Reject</button>
          <span className="muted"> The case is re-checked against the provider's live usage on completion.</span>
        </p>
      )}
      {complete.error && <p className="error" role="alert">{errorText(complete.error)}</p>}
      {reject.error && <p className="error" role="alert">{errorText(reject.error)}</p>}
      <table>
        <thead><tr><th>Unit</th><th>Product</th><th>Paid</th><th>Buyer refund (MYR)</th><th>Usage at refund</th><th>Terminate</th><th>Cost USD</th><th>Provider credit</th></tr></thead>
        <tbody>{r.units.map((u) => <RefundUnitRow key={u.id} n={pos.get(u.unitId) ?? u.unitIndex} u={u} canCredit={r.status === "COMPLETED" && u.issued} onSaved={done} amount={website && r.status === "REQUESTED" ? (typed[u.unitId] ?? u.paidMyr) : null} onAmount={(v) => setTyped((t) => ({ ...t, [u.unitId]: v }))} />)}</tbody>
      </table>
    </div>
  );
}

function RefundUnitRow({ n, u, canCredit, onSaved, amount: buyerAmount, onAmount }: { n: number; u: RefundUnitView; canCredit: boolean; onSaved: () => void; amount: string | null; onAmount: (v: string) => void }) {
  const [amount, setAmount] = useState(u.providerCreditUsd ?? "");
  const save = useMutation({ mutationFn: () => aPut(`/admin/refund-units/${u.id}/provider-credit`, { amountUsd: amount.trim() }), onSuccess: onSaved });
  return (
    <tr>
      <td>{n}</td><td>{u.productCode}</td><td>{u.paidMyr}</td>
      <td>
        {buyerAmount === null ? u.buyerAmountMyr : (
          <>
            <label htmlFor={`ba-${u.id}`} className="sr">Buyer refund for unit {n} (MYR)</label>
            <input id={`ba-${u.id}`} inputMode="decimal" value={buyerAmount} onChange={(e) => onAmount(e.target.value)} />
          </>
        )}
        {u.exceedsPaid && <> <span className="badge warn" title="The marketplace refunded more than was paid for this eSIM">exceeds paid</span></>}
      </td>
      <td>{usageText(u.usageAtRefund)}</td>
      <td>{u.terminateResult ? <span className={u.terminateResult === "TERMINATED" ? "" : "error"}>{u.terminateResult}</span> : <span className="muted">-</span>}</td>
      <td>{u.costUsd}</td>
      <td>
        {creditText(u.providerCreditUsd, u.issued)}
        {canCredit && (
          <form className="inline" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
            <label htmlFor={`cr-${u.id}`} className="sr">Provider credit for unit {n}</label>
            <input id={`cr-${u.id}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="USD" required />
            <button type="submit" disabled={save.isPending}>Record</button>
          </form>
        )}
        {save.error && <div className="error" role="alert">{errorText(save.error)}</div>}
      </td>
    </tr>
  );
}
