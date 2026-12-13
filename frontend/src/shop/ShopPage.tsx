import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { apiGet, apiPost, ApiError } from "../api";
import { addToCart, checkoutItems, removeFromCart, type CartLine } from "../lib/cart";
import type { ShopListing } from "../lib/variation";
import { ListingCard } from "./ListingCard";

const ATTEMPT_KEY = "checkoutAttempt";

/** One id per checkout attempt, kept until success so a double-click or retry re-sends the same id. */
function attemptId(signature: string): string {
  const saved = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) ?? "null") as { signature: string; id: string } | null;
  if (saved?.signature === signature) return saved.id;
  const id = crypto.randomUUID();
  sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ signature, id }));
  return id;
}

interface Checkout {
  orderId: string;
  accessToken: string;
  created: boolean;
}

export function ShopPage() {
  const listings = useQuery({ queryKey: ["shop-listings"], queryFn: () => apiGet<ShopListing[]>("/shop/listings") });
  const [destination, setDestination] = useState<string>();
  const [cart, setCart] = useState<CartLine[]>([]);
  const [cartError, setCartError] = useState<string>();
  const [email, setEmail] = useState("");

  const checkout = useMutation({
    mutationFn: () => {
      const items = checkoutItems(cart);
      return apiPost<Checkout>("/shop/checkout", { externalOrderId: attemptId(`${email}|${JSON.stringify(items)}`), buyer: { email }, items });
    },
    onSuccess: (r) => {
      sessionStorage.removeItem(ATTEMPT_KEY);
      window.location.search = `?order=${r.accessToken}`;
    },
  });

  if (listings.isPending) return <p>Loading…</p>;
  if (listings.isError) return <p role="alert">Could not load the shop. Please try again.</p>;

  const destinations = [...new Map(listings.data.map((l) => [l.destinationKey, l.destinationName])).entries()];
  const active = destination ?? destinations[0]?.[0];
  const shown = listings.data.filter((l) => l.destinationKey === active);
  const add = (line: CartLine) => {
    const r = addToCart(cart, line);
    setCart(r.lines);
    setCartError(r.error);
  };

  return (
    <>
      <h1>Travel eSIMs</h1>
      <div role="tablist" aria-label="Destination" className="tabs">
        {destinations.map(([key, name]) => (
          <button key={key} role="tab" aria-selected={key === active} onClick={() => setDestination(key)}>
            {name}
          </button>
        ))}
      </div>
      <section className="card" aria-label="Cart">
        <h2>Cart</h2>
        {cart.length === 0 ? <p className="muted">Empty. Pick Data × Days on a plan and add it; an order can hold several eSIMs.</p> : (
          <ul className="cart">
            {cart.map((l) => (
              <li key={l.productCode}>
                <span>{l.quantity} × {l.label} <span className="muted">(RM {l.priceMyr} each)</span></span>
                <button type="button" className="chip" onClick={() => setCart(removeFromCart(cart, l.productCode))} aria-label={`Remove ${l.label}`}>Remove</button>
              </li>
            ))}
          </ul>
        )}
        {cartError && <p role="alert" className="error">{cartError}</p>}
        <form onSubmit={(e) => { e.preventDefault(); checkout.mutate(); }}>
          <label htmlFor="cart-email">Email</label>
          <input id="cart-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <button type="submit" disabled={cart.length === 0 || checkout.isPending}>{checkout.isPending ? "Placing order…" : "Place order"}</button>
        </form>
        {checkout.isError && (
          <p role="alert" className="error">
            Checkout failed: {checkout.error instanceof ApiError ? checkout.error.error : "network error"}
          </p>
        )}
      </section>
      <div className="grid">
        {shown.map((l) => (
          <ListingCard key={l.id} listing={l} onAdd={add} />
        ))}
      </div>
    </>
  );
}
