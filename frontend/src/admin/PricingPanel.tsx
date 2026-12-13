import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError } from "../api";
import { errorText } from "../lib/admin";
import { aGet, aPost, aPut } from "./call";
import type { AdminListing, PricingConfig, SyncResult } from "./types";

/** Markup and FX (every variation without an override is repriced) and a catalogue re-sync from the provider. */
export function PricingPanel() {
  const qc = useQueryClient();
  const cfg = useQuery({ queryKey: ["pricing-config"], queryFn: () => aGet<PricingConfig>("/admin/pricing-config") });
  const [markup, setMarkup] = useState("");
  const [fx, setFx] = useState("");
  useEffect(() => {
    if (cfg.data) {
      setMarkup(cfg.data.markup);
      setFx(cfg.data.fxUsdMyr);
    }
  }, [cfg.data]);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["admin-listings"] });
    qc.invalidateQueries({ queryKey: ["pricing-config"] });
    qc.invalidateQueries({ queryKey: ["coverage"] });
  };
  const reset = () => {
    if (cfg.data) {
      setMarkup(cfg.data.markup);
      setFx(cfg.data.fxUsdMyr);
    }
  };
  // a rejected change leaves the config as it was, so the inputs show it again (the message names the rejected values)
  const save = useMutation({ mutationFn: (v: { markup: string; fxUsdMyr: string }) => aPut<{ repriced: number }>("/admin/pricing-config", v), onSuccess: refresh, onError: reset });
  const sync = useMutation({ mutationFn: () => aPost<SyncResult>("/admin/catalogue/sync"), onSuccess: refresh });
  // Shopee listing titles, to name the listings a rejected markup / FX would break (the API reports ids)
  const shopee = useQuery({ queryKey: ["admin-listings", "SHOPEE"], queryFn: () => aGet<AdminListing[]>("/admin/listings?channel=SHOPEE") });
  const titles = (ids: string[]) => ids.map((id) => shopee.data?.find((l) => l.id === id)?.title ?? id).join("; ");
  const ratioIds = save.error instanceof ApiError && save.error.error === "SHOPEE_PRICE_RATIO" ? ((save.error.details as { listingIds?: string[] })?.listingIds ?? []) : [];

  return (
    <fieldset className="card">
      <legend>Pricing</legend>
      <form className="inline" onSubmit={(e) => { e.preventDefault(); save.mutate({ markup: markup.trim(), fxUsdMyr: fx.trim() }); }}>
        <label>Markup<input inputMode="decimal" value={markup} onChange={(e) => setMarkup(e.target.value)} required /></label>
        <label>FX USD→MYR<input inputMode="decimal" value={fx} onChange={(e) => setFx(e.target.value)} required /></label>
        <button type="submit" disabled={save.isPending || !cfg.data}>Save and reprice</button>
        <button type="button" disabled={sync.isPending} onClick={() => sync.mutate()}>Sync catalogue from provider</button>
      </form>
      <p className="muted">Default price = provider cost (USD) × markup × FX. Overrides are kept. Shopee rejects a change that breaks 7× on any listing.</p>
      <div aria-live="polite">
        {save.data && <p>Saved: {save.data.repriced} variation(s) repriced. Marketplace prices are pushed by the worker.</p>}
        {save.error && (
          <p className="error" role="alert">
            {ratioIds.length > 0 ? `Markup ${save.variables?.markup} / FX ${save.variables?.fxUsdMyr} rejected, nothing changed: Shopee limit (highest ÷ lowest ≤ 7×) would break on ${titles(ratioIds)}` : errorText(save.error)}
          </p>
        )}
        {sync.data && (
          <p>
            Synced {sync.data.fetched} products: {sync.data.created} new, {sync.data.updated} changed, {sync.data.offSale} off sale, {sync.data.repriced} variation(s) repriced.
            {sync.data.violationTitles.length > 0 && <span className="error"> Left unchanged (would break 7×): {sync.data.violationTitles.join("; ")}</span>}
          </p>
        )}
        {sync.error && <p className="error" role="alert">{errorText(sync.error)}</p>}
      </div>
    </fieldset>
  );
}
