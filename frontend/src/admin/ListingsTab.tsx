import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorText, overrideErrorText, ratioBadge } from "../lib/admin";
import { aGet, aPut } from "./call";
import { PricingPanel } from "./PricingPanel";
import type { AdminListing, AdminVariation, Coverage } from "./types";

const CHANNELS = ["SHOPEE", "LAZADA", "WEBSITE"] as const;
type Channel = (typeof CHANNELS)[number];
const MAX_RATIO: Record<Channel, string | null> = { SHOPEE: "7", LAZADA: null, WEBSITE: null };

export function ListingsTab() {
  const [channel, setChannel] = useState<Channel>("SHOPEE");
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({ queryKey: ["admin-listings", channel], queryFn: () => aGet<AdminListing[]>(`/admin/listings?channel=${channel}`), refetchInterval: open ? 5000 : false }); // an open listing shows the worker's price pushes
  const cov = useQuery({ queryKey: ["coverage", channel], queryFn: () => aGet<Coverage>(`/admin/listings/coverage?channel=${channel}`) });

  return (
    <>
      <PricingPanel />
      <div className="tabs" role="group" aria-label="Channel">
        {CHANNELS.map((c) => (
          <button key={c} aria-selected={channel === c} onClick={() => { setChannel(c); setOpen(null); }}>
            {c}{channel === c && q.data ? ` ${q.data.length}` : ""}
          </button>
        ))}
      </div>
      {cov.data && (
        <p>
          <strong>{cov.data.placed} placed · {cov.data.dropped.length} dropped · {cov.data.unassigned.length} unassigned</strong>{" "}
          <span className="muted">(products on {channel} listings; unassigned = new in a catalogue sync, not grouped yet)</span>
          {cov.data.dropped.map((d) => <span key={d.productCode} className="error"> {d.productCode}: {d.reason};</span>)}
        </p>
      )}
      {q.isPending && <p className="muted">Loading…</p>}
      {q.error && <p className="error" role="alert">{errorText(q.error)}</p>}
      {q.data && (
        <table>
          <caption className="muted">{q.data.length} {channel} listings</caption>
          <thead>
            <tr><th>Listing</th><th>Status</th><th>SKUs</th><th>Price range (MYR)</th><th>Ratio</th><th>Limits</th><th></th></tr>
          </thead>
          <tbody>
            {q.data.map((l) => {
              const prices = l.variations.map((v) => v.priceMyr).sort((a, b) => Number(a) - Number(b));
              const badge = ratioBadge(l.ratio, MAX_RATIO[channel]);
              return (
                <ListingRows key={l.id} l={l} range={`${prices[0] ?? "-"} to ${prices.at(-1) ?? "-"}`} badge={badge} open={open === l.id} toggle={() => setOpen(open === l.id ? null : l.id)} channel={channel} />
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}

function ListingRows({ l, range, badge, open, toggle, channel }: { l: AdminListing; range: string; badge: { label: string; level: string }; open: boolean; toggle: () => void; channel: Channel }) {
  return (
    <>
      <tr>
        <td>{l.title}<div className="muted">{l.destinationKey} / {l.productType}</div></td>
        <td>{l.status}</td>
        <td>{l.skuCount}</td>
        <td>{range}</td>
        <td><span className={`badge ${badge.level}`}>{badge.label}</span></td>
        <td>{l.limitCheck.ok ? "OK" : <span className="error">{l.limitCheck.violations.join("; ")}</span>}</td>
        <td><button aria-expanded={open} onClick={toggle}>{open ? "Hide" : "Variations"}</button></td>
      </tr>
      {open && (
        <tr>
          <td colSpan={7}>
            <table>
              <thead><tr><th>Data</th><th>Days</th><th>Product</th><th>Cost USD</th><th>Price</th><th>Override</th><th>Push</th></tr></thead>
              <tbody>{l.variations.map((v) => <VariationRow key={v.id} v={v} channel={channel} />)}</tbody>
            </table>
          </td>
        </tr>
      )}
    </>
  );
}

function VariationRow({ v, channel }: { v: AdminVariation; channel: Channel }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(v.priceOverrideMyr ?? "");
  const save = useMutation({
    mutationFn: (priceMyr: string | null) => aPut(`/admin/variations/${v.id}/price`, { priceMyr }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-listings", channel] }),
    onError: () => setValue(v.priceOverrideMyr ?? ""), // a rejected price leaves the current one, so the input shows it again
  });
  const id = `ov-${v.id}`;
  return (
    <tr>
      <td>{v.tier1Value}</td>
      <td>{v.tier2Value}</td>
      <td className="muted">{v.productCode}{!v.onSale && <> <span className="badge over" title="The provider stopped selling it; the marketplace SKU stays listed until delisted">off sale</span></>}</td>
      <td>{v.netPriceUsd}</td>
      <td>{v.priceMyr}</td>
      <td>
        <form className="inline" onSubmit={(e) => { e.preventDefault(); save.mutate(value.trim() === "" ? null : value.trim()); }}>
          <label htmlFor={id} className="sr">Price override for {v.productCode}</label>
          <input id={id} inputMode="decimal" value={value} placeholder="default" onChange={(e) => setValue(e.target.value)} />
          <button type="submit" disabled={save.isPending}>Set</button>
          <button type="button" disabled={save.isPending} onClick={() => { setValue(""); save.mutate(null); }}>Clear</button>
        </form>
        {save.error && <div className="error" role="alert">{overrideErrorText(save.error)}</div>}
      </td>
      <td>{channel === "WEBSITE" ? "—" : v.pushError ? <span className="error">{v.pushError}</span> : v.pushedPriceMyr ? `pushed ${v.pushedPriceMyr}` : <span className="muted">not pushed</span>}</td>
    </tr>
  );
}
