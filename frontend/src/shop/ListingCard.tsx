import { useState } from "react";
import type { CartLine } from "../lib/cart";
import { pickVariation, productTypeLabel, type ShopListing } from "../lib/variation";

export function ListingCard({ listing, onAdd }: { listing: ShopListing; onAdd: (line: CartLine) => void }) {
  const [tier1, setTier1] = useState(listing.tier1.options[0]);
  const [tier2, setTier2] = useState(listing.tier2.options[0]);
  const [quantity, setQuantity] = useState(1);
  const variation = pickVariation(listing, tier1, tier2);
  const range = listing.priceMin === listing.priceMax ? listing.priceMin : `${listing.priceMin} – ${listing.priceMax}`;
  const id = `l-${listing.id}`;

  return (
    <article className="card">
      <span className="badge">{productTypeLabel(listing.productType)}</span>
      <h2>{listing.title}</h2>
      <p className="muted">From RM {range}</p>
      <fieldset>
        <legend>{listing.tier1.name}</legend>
        {listing.tier1.options.map((o) => (
          <button key={o} type="button" className="chip" aria-pressed={o === tier1} onClick={() => setTier1(o)}>
            {o}
          </button>
        ))}
      </fieldset>
      <fieldset>
        <legend>{listing.tier2.name}</legend>
        {listing.tier2.options.map((o) => (
          <button key={o} type="button" className="chip" aria-pressed={o === tier2} onClick={() => setTier2(o)}>
            {o}
          </button>
        ))}
      </fieldset>
      <p className="price">{variation ? `RM ${variation.priceMyr} per eSIM` : "Not available"}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (variation) onAdd({ productCode: variation.productCode, quantity, label: `${listing.title}: ${tier1} × ${tier2} day(s)`, priceMyr: variation.priceMyr });
        }}
      >
        <label htmlFor={`${id}-qty`}>Quantity</label>
        <input id={`${id}-qty`} type="number" min={1} max={10} required value={quantity} onChange={(e) => setQuantity(Number(e.target.value))} />
        <button type="submit" disabled={!variation}>Add to cart</button>
      </form>
    </article>
  );
}
