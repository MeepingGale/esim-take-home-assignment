import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { groupCatalogue } from "../src/listings/group.js";
import { renderListingsMarkdown } from "../src/listings/print.js";
import { RULES } from "../src/listings/rules.js";
import { readRequirements, renderRequirementsTable, repoTestTitles } from "../scripts/lib/requirements.js";
import { price, products } from "./listings/helpers.js";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("README", () => {
  // the same inputs as scripts/print-listings.ts: default prices (net × 1.5 × 4.00), channels in this order
  const results = (["SHOPEE", "LAZADA", "WEBSITE"] as const).map((c) => groupCatalogue(products, RULES[c], price));
  const readme = read("../../README.md");

  it("H2 README listing tables match the generated grouping", () =>
    expect(readme, "run `npm run listings:print` in backend/").toContain(renderListingsMarkdown(results)));

  it("H2 README requirement → tests table matches docs/requirements.md and the test titles (npm run requirements:print)", () =>
    expect(readme, "run `npm run requirements:print` in backend/").toContain(renderRequirementsTable(readRequirements(), repoTestTitles())));

  it("H2 docs/listings.md is the current output of npm run listings:print", () =>
    expect(read("../../docs/listings.md")).toBe(renderListingsMarkdown(results)));

  it("H2 README covers every deliverable section", () => {
    const headings = [...readme.matchAll(/^#{1,3} (.+)$/gm)].map((m) => m[1]);
    for (const h of ["Stack and why", "Database structure", "Listing grouping", "Setup from a clean machine", "Tests", "Assumptions", "Next steps"])
      expect(headings.some((x) => x.includes(h)), h).toBe(true);
  });
});
