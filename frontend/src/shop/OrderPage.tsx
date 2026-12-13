import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { apiGet, apiPost, ApiError } from "../api";
import { orderStatusText, planText, type Plan } from "../lib/order";

interface Unit {
  id: string;
  orderItemId: string;
  status: string;
  refundRequested: boolean;
  /** What a completed refund paid back for this eSIM (MYR, as the API formats it); website orders only, a marketplace pays its buyer. */
  refundedMyr: string | null;
  iccid?: string;
  qrCode?: string;
}
interface Order {
  id: string;
  channel: "WEBSITE" | "SHOPEE" | "LAZADA";
  status: string;
  totalPaidMyr: string;
  currency: string;
  items: { id: string; productCode: string; quantity: number; unitPriceMyr: string; plan: Plan | null }[];
  units: Unit[];
}

const TERMINAL = ["DELIVERED", "FAILED", "REFUNDED"];
const MARKETPLACE: Record<string, string | undefined> = { SHOPEE: "Shopee", LAZADA: "Lazada" };
const STATUS_TEXT: Record<string, string> = {
  DELIVERED: "Delivered",
  FAILED: "Failed: we could not issue this eSIM; it is refunded",
  REFUNDED: "Refunded",
};

export function OrderPage({ token }: { token: string }) {
  const order = useQuery({
    queryKey: ["order", token],
    queryFn: () => apiGet<Order>(`/orders/by-token/${encodeURIComponent(token)}`),
    refetchInterval: (q) => (q.state.data && q.state.data.units.every((u) => TERMINAL.includes(u.status)) ? false : 2000),
  });

  if (order.isPending) return <p>Loading your order…</p>;
  if (order.isError) return <p role="alert">We could not find this order. Check the link you were given.</p>;
  const marketplace = MARKETPLACE[order.data.channel]; // refunds of marketplace orders are asked for on Shopee / Lazada
  const { currency, items, units } = order.data;
  const planOf = new Map(items.map((i) => [i.id, i.plan]));

  return (
    <>
      <h1>Your order</h1>
      <p className="muted">
        Paid {currency} {order.data.totalPaidMyr} · {orderStatusText(order.data.status, units)}
      </p>
      {marketplace && <p>Refunds for this order go through {marketplace}.</p>}
      <div className="grid">
        {units.map((u, i) => (
          <UnitCard key={u.id} unit={u} n={i + 1} plan={planOf.get(u.orderItemId) ?? null} currency={currency} token={token} canAsk={!marketplace} />
        ))}
      </div>
    </>
  );
}

function UnitCard({ unit, n, plan, currency, token, canAsk }: { unit: Unit; n: number; plan: Plan | null; currency: string; token: string; canAsk: boolean }) {
  const qc = useQueryClient();
  const refund = useMutation({
    mutationFn: () => apiPost(`/orders/by-token/${encodeURIComponent(token)}/refund-requests`, { externalRefundId: crypto.randomUUID(), unitIds: [unit.id] }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", token] }),
  });

  // website orders only; before activation (not yet delivered) or after delivery; never twice, never once it failed or was refunded
  const canRefund = canAsk && !unit.refundRequested && !["FAILED", "REFUNDED"].includes(unit.status);

  return (
    <article className="card">
      <h2>eSIM {n}{plan && <>: {planText(plan)}</>}</h2>
      {plan && <p className="muted">{plan.title}</p>}
      <p>
        Status: <strong className={`status-${unit.status}`}>{STATUS_TEXT[unit.status] ?? unit.status}</strong>
      </p>
      {unit.refundedMyr && <p>Refunded: {currency} {unit.refundedMyr}</p>}
      {unit.qrCode && <Qr lpa={unit.qrCode} iccid={unit.iccid} />}
      {unit.refundRequested && !["FAILED", "REFUNDED"].includes(unit.status) && <p><strong>Refund requested</strong>: the QR is hidden while we review it.</p>}
      {canRefund && (
        <button type="button" disabled={refund.isPending} onClick={() => window.confirm(`Request a refund for eSIM ${n}? Its QR code is hidden while we review the request.`) && refund.mutate()}>
          Request refund
        </button>
      )}
      {refund.isError && <p role="alert" className="error">{refund.error instanceof ApiError ? refund.error.error : "Request failed"}</p>}
    </article>
  );
}

/** The QR is drawn in the browser; the LPA string goes nowhere else. */
function Qr({ lpa, iccid }: { lpa: string; iccid?: string }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    QRCode.toDataURL(lpa).then(setSrc);
  }, [lpa]);
  return (
    <>
      {src && <img src={src} alt="eSIM QR code" width={200} height={200} />}
      {iccid && <p className="muted">ICCID {iccid}</p>}
      <label>
        Activation code (manual install)
        <input readOnly value={lpa} onFocus={(e) => e.currentTarget.select()} />
      </label>
    </>
  );
}
