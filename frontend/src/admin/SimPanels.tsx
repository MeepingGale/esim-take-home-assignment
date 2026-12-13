import { useState } from "react";
import type { SimStatus } from "./types";

/** Fires a simulator route (path under /admin/simulate/, or absolute when it starts with "/"); its summary is added to Results. */
export type Run = (label: string, path: string, body?: unknown) => void;

const FAIL_CODES: Record<string, string> = {
  "5044": "No card available: the attempt fails and is retried with a new key; after 3 attempts the unit is FAILED with a PROVIDER_FAILURE refund.",
  "4000": "Provider error: retried with a new key, same 3-attempt cap.",
  "4010": "Balance too low: the unit is held 15 min (hold BALANCE_LOW), then retried with a new key; never counts toward the 3-try cap.",
  custom: "Any other code, e.g. 4001 (definitive: FAILED at once, PROVIDER_FAILURE refund).",
};

export function ProviderPanel({ run, busy, status, productCode }: { run: Run; busy: boolean; status: SimStatus; productCode: string }) {
  const [pick, setPick] = useState("5044");
  const [custom, setCustom] = useState("");
  const [count, setCount] = useState("1");
  const [costCode, setCostCode] = useState("");
  const [cost, setCost] = useState("");
  const code = pick === "custom" ? custom.trim() : pick;
  const n = Number(count);
  const costFor = costCode || productCode;
  return (
    <fieldset className="card">
      <legend>Provider</legend>
      <div className="inline">
        <label>Fail next purchase(s) with<select value={pick} onChange={(e) => setPick(e.target.value)}>{Object.keys(FAIL_CODES).map((c) => <option key={c} value={c}>{c}</option>)}</select></label>
        {pick === "custom" && <label>Code<input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="e.g. 4001" /></label>}
        <label>How many issues (3 exhausts the retries)<input inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} /></label>
      </div>
      <p className="muted">{FAIL_CODES[pick]} Then place an order; the issue webhook carries the code.</p>
      <p>
        <button type="button" disabled={busy || !code || !Number.isInteger(n) || n < 1} onClick={() => run(`Fail next ${n} with ${code}`, "provider/fail-next", { code, count: n })}>Set fail-next</button>{" "}
        <button type="button" disabled={busy} onClick={() => run("Clear fail-next", "provider/fail-next", { code: null })}>Clear</button>{" "}
        <button type="button" disabled={busy} onClick={() => run("Replay last provider webhook", "provider/replay-last-webhook")}>Replay last webhook</button>{" "}
        <button type="button" disabled={busy} onClick={() => run("Drop next provider webhook", "provider/drop-next-webhook")}>Drop next webhook</button>
      </p>
      <p className="muted">Drop: the next issued eSIM's webhook is lost; reconciliation finds it about {Math.round(status.reconcileAfterMs / 1000)} s after the send (RECONCILE_AFTER_MS).</p>
      <p>
        <button type="button" disabled={busy} onClick={() => run("Release balance holds", "/admin/units/release-holds", { reason: "BALANCE_LOW" })}>Release balance holds</button>{" "}
        <span className="muted">After a top-up: eSIMs held by 4010 (BALANCE_LOW) are bought at the next worker tick instead of after their 15 min.</span>
      </p>
      <div className="inline">
        <label>Product code (cost change)<input list="sim-codes" value={costFor} onChange={(e) => setCostCode(e.target.value)} /></label>
        <label>New cost USD<input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="e.g. 3.10" /></label>
        <button type="button" disabled={busy || !costFor || !cost.trim()} onClick={() => run("Change provider cost", "provider/cost-change", { productCode: costFor, netPriceUsd: cost.trim() })}>Change provider cost</button>
        <button type="button" disabled={busy} onClick={() => run("Sync catalogue", "/admin/catalogue/sync")}>Sync catalogue now</button>
      </div>
      <p className="muted">A cost change is only in the mock provider until a catalogue sync (here, Listings → Sync, or the 6-hourly worker) reprices the variations without an override; the worker then pushes marketplace prices of published listings.</p>
    </fieldset>
  );
}

export function SignaturePanel({ run, busy }: { run: Run; busy: boolean }) {
  const [target, setTarget] = useState("provider");
  return (
    <fieldset className="card">
      <legend>Signatures</legend>
      <div className="inline">
        <label>Target<select value={target} onChange={(e) => setTarget(e.target.value)}>{["provider", "shopee", "lazada"].map((t) => <option key={t}>{t}</option>)}</select></label>
        <button type="button" disabled={busy} onClick={() => run(`Bad signature to ${target}`, "send-bad-signature", { target })}>Send bad signature</button>
      </div>
      <p className="muted">Re-posts the last payload sent to that webhook with a corrupted signature. Expect status 401; the Events tab shows it as INVALID.</p>
    </fieldset>
  );
}
