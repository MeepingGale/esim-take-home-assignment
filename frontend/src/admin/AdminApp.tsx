import { useEffect, useState } from "react";
import { aGet } from "./call";
import { EventsTab } from "./EventsTab";
import { ListingsTab } from "./ListingsTab";
import { OrdersTab } from "./OrdersTab";
import { ReportTab } from "./ReportTab";
import { SimulatorTab } from "./SimulatorTab";
import { errorText } from "../lib/admin";

const TABS = ["Listings", "Orders", "Events", "Report", "Simulator"] as const;
type Tab = (typeof TABS)[number];

/** Admin console: the key lives in sessionStorage only; a 401 anywhere returns to the prompt. */
export function AdminApp() {
  const [key, setKey] = useState(() => sessionStorage.getItem("adminKey") ?? "");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("Listings");

  useEffect(() => {
    const out = () => {
      setKey("");
      setError("The admin key was rejected. Enter it again.");
    };
    window.addEventListener("admin-unauthorized", out);
    return () => window.removeEventListener("admin-unauthorized", out);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    sessionStorage.setItem("adminKey", draft);
    setError(null);
    try {
      await aGet("/admin/refunds?status=REQUESTED"); // cheap authenticated probe; a 401 fires admin-unauthorized
      setKey(draft);
      setDraft("");
    } catch (err) {
      sessionStorage.removeItem("adminKey");
      setError(errorText(err));
    }
  }

  if (!key) {
    return (
      <form className="card" onSubmit={submit} style={{ maxWidth: 380 }}>
        <h1>Admin console</h1>
        <label>
          Admin key
          <input type="password" value={draft} onChange={(e) => setDraft(e.target.value)} autoComplete="off" required />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit">Enter</button>
      </form>
    );
  }

  return (
    <>
      <div className="tabs" role="tablist" aria-label="Admin sections">
        {TABS.map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>{t}</button>
        ))}
        <button
          onClick={() => {
            sessionStorage.removeItem("adminKey");
            setKey("");
          }}
          style={{ marginLeft: "auto" }}
        >
          Sign out
        </button>
      </div>
      <section role="tabpanel" aria-label={tab} hidden={tab === "Simulator"}>
        {tab === "Listings" && <ListingsTab />}
        {tab === "Orders" && <OrdersTab />}
        {tab === "Events" && <EventsTab />}
        {tab === "Report" && <ReportTab />}
      </section>
      {/* kept mounted so its inputs (order ids, item ids) survive a look at another tab */}
      <section role="tabpanel" aria-label="Simulator" hidden={tab !== "Simulator"}>
        <SimulatorTab active={tab === "Simulator"} />
      </section>
    </>
  );
}
