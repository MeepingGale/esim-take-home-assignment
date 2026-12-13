import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { errorText, percentText } from "../lib/admin";
import { aGet } from "./call";
import type { Report } from "./types";

const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10); // Asia/Kuala_Lumpur date
const daysAgo = (n: number) => new Date(Date.now() + 8 * 3600_000 - n * 86_400_000).toISOString().slice(0, 10);

export function ReportTab() {
  const [from, setFrom] = useState(daysAgo(30));
  const [to, setTo] = useState(today());
  const [range, setRange] = useState({ from, to });
  const q = useQuery({ queryKey: ["admin-report", range], queryFn: () => aGet<Report>(`/admin/reports/profit?from=${range.from}&to=${range.to}`) });

  return (
    <>
      <p className="muted">Why this report: which channel and destination make money, and where refunds eat into it. Built from each order's revenue, cost and provider credits, as in the order detail.</p>
      <form className="inline" onSubmit={(e) => { e.preventDefault(); setRange({ from, to }); }}>
        <label>From (MYT)<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} required /></label>
        <label>To (MYT)<input type="date" value={to} onChange={(e) => setTo(e.target.value)} required /></label>
        <button type="submit">Show</button>
      </form>
      {q.isPending && <p className="muted">Loading…</p>}
      {q.error && <p className="error" role="alert">{errorText(q.error)}</p>}
      {q.data && (
        <table>
          <thead>
            <tr><th>Day</th><th>Channel</th><th>Destination</th><th>Orders</th><th>Sold</th><th>Failed</th><th>Refunded</th><th>Refund rate</th><th>Revenue</th><th>Cost</th><th>Credits</th><th>Profit</th></tr>
          </thead>
          <tbody>
            {q.data.rows.map((r) => (
              <tr key={`${r.dayMyt}|${r.channel}|${r.destinationKey}`}>
                <td>{r.dayMyt}</td><td>{r.channel}</td><td>{r.destinationKey}</td><td>{r.orders}</td><td>{r.unitsSold}</td><td>{r.unitsFailed}</td><td>{r.unitsRefunded}</td>
                <td>{percentText(r.refundRate)}</td><td>{r.revenueMyr}{r.provisional && <span className="muted"> (provisional)</span>}</td><td>{r.costMyr}</td><td>{r.creditsMyr}</td><td>{r.profitMyr}</td>
              </tr>
            ))}
            {q.data.rows.length === 0 && <tr><td colSpan={12} className="muted">No orders in this range.</td></tr>}
          </tbody>
          {q.data.rows.length > 0 && (
            <tfoot>
              <tr>
                <th colSpan={3} scope="row">Totals</th>
                <td>{q.data.totals.orders}</td><td>{q.data.totals.unitsSold}</td><td>{q.data.totals.unitsFailed}</td><td>{q.data.totals.unitsRefunded}</td>
                <td>{percentText(q.data.totals.refundRate)}</td><td>{q.data.totals.revenueMyr}{q.data.totals.provisional && <span className="muted"> (provisional)</span>}</td>
                <td>{q.data.totals.costMyr}</td><td>{q.data.totals.creditsMyr}</td><td>{q.data.totals.profitMyr}</td>
              </tr>
            </tfoot>
          )}
        </table>
      )}
      <p className="muted">Sold = eSIMs the provider issued; Failed = never issued (refunded automatically, not sold); Refund rate = refunded ÷ sold. Profit = revenue − cost + provider credits. Money columns are MYR, as computed by the server.</p>
    </>
  );
}
