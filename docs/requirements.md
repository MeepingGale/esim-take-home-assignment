# Requirements

The assignment's requirements as a checklist: `ID · MUST/SHOULD · requirement → how it is checked`. Every test title starts with one of these IDs and every MUST has at least one test (`backend/tests/requirements-coverage.test.ts`). § numbers refer to the provider's API documentation.

**Hard requirements**
- H1 MUST · TS/JS + Prisma → `prisma migrate deploy` and seed succeed on an empty DB.
- H2 MUST · README · Deliverables → it covers:
  - (a) why this framework, DB and libraries;
  - (b) a schema walk-through;
  - (c) the listings per channel and how each meets the limits;
  - (d) setup from a clean machine;
  - (e) how to run the tests and what they cover;
  - (f) assumptions and next steps.
  The grouping script's output must match the README tables.
- H3 SHOULD · Tests for orders and refunds, run with one command.

**R1 Listings** (the main focus)
- R1.1 MUST · Import 570 products → 570 unique codes; a re-run changes nothing.
- R1.2 MUST · One destination and one type per listing; 1 productCode per variation; ≤2 tiers → no mixing; (tier1, tier2) pairs are unique.
- R1.3 MUST · Shopee: ≤50 SKUs and max÷min ≤7 → checked on final MYR prices including overrides, in Decimal, without rounding the ratio (the brief's 6.6× example is 6.59).
- R1.4 MUST · Lazada: ≤60 SKUs.
- R1.5 MUST · Coverage → per channel, placed + dropped-with-reason = 570, and no code appears in two listings.
- R1.6 MUST · Website grouping with reasons, printed by the script.
- R1.7 SHOULD · Polling re-sync §4.1 → 570 products take 6 page calls (pageSize ≤100); a vanished product is marked off-sale, not deleted.

**R2 Pricing**
- R2.1 MUST · netPrice × markup × FX, both configurable → 2.88 USD gives 17.28 MYR; at FX 4.37 the stated rounding rule applies.
- R2.2 MUST · Override per (channel, variation) → changing one channel's price leaves the others alone.
- R2.3 MUST · Push marketplace price changes → exactly one queued update per affected SKU, retried and visible. This includes cost or config changes on SKUs that have no override.

**R3 Orders and idempotency**
- R3.1 MUST · Intake from the website endpoint, Shopee and Lazada, with push vs poll explained → each adapter builds an order from a fixture.
- R3.2 MUST · One create per unit → A×2 + B×1 gives 3 calls with 3 distinct idempotencyKeys.
- R3.3 MUST · Duplicate intake (push twice, or push + poll) → still 1 order and 3 calls.
- R3.4 MUST · eventType 1 success stores iccid, LPA and orderNo on the unit and delivers once. A failure (top-level code ≠ "0000") records the code and delivers nothing. A repeated event is a no-op.

**Provider rules**
- P1 MUST · Reply with exactly `{"code":"0000","msg":"success"}` within 10s, even for unknown orders (§7.1) → no outbound calls before the reply.
- P2 MUST · Signature (§7.5) → reproduces `bar2foo1foo_bar3foobar4`; skips null and ""; uses dot paths; sorts the key+value strings, not the keys; tampering is rejected; the array rule is documented and tested.
- P3 MUST · On timeout or unknown error, retry with the same key → 2 calls, 1 key, 1 unit.
- P4 MUST · code 5000 with subCode 5000 means "still processing" → stay pending, make no new key. Branch on code and subCode together.
- P5 MUST · Cache the token for 24h; on 2003 or 2004 get a new one (single-flight) and retry once → 10 calls use 1 token request. §3.1 names only 2003; refreshToken is optional.
- P6 SHOULD · QPS limits → on 0429, back off and keep the same key. order/create has no QPS listed, so assume 10.
- P7 MUST · 4010 → block, alert an admin, resume after top-up; not terminal. 4001/4009/4013/5013/1003 → no retry; flag for refund or delisting.
- P8 MUST · channelOrderNo ≤100 chars, key ≤64; envelope `code` stays a string ("0429").

**R4 Refunds** (every channel)
- R4.1 MUST · Before activation, after use, and partial (1 of 3) → 9 scenarios; in the partial case 2 QRs are still returned.
- R4.2 MUST · Buyer amount and provider credit kept separate; credit entered by hand, and may be 0 or pending → "pending" and "0" give different profit.
- R4.3 MUST · A refunded eSIM is never delivered or shown → if the refund comes before the success webhook, the QR is stored but not delivered, and the API leaves it out.

**R5 Profit, R6 Report**
- R5.1 MUST · Profit per order, with sources and FX stated → a worked fixture gives the expected MYR figure.
- R6.1 MUST · At least one report with reasons, returning rows for the seed data.

