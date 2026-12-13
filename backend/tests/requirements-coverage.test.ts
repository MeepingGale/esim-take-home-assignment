import { describe, expect, it } from "vitest";
import { readRequirements, repoTestTitles, titleIds } from "../scripts/lib/requirements.js";

describe("requirement coverage", () => {
  const requirements = readRequirements();
  const must = requirements.filter((r) => r.level === "MUST").map((r) => r.id);
  const titles = repoTestTitles();

  it("H3 every MUST requirement in docs/requirements.md has at least one test", () => {
    expect(must.length).toBeGreaterThanOrEqual(25);
    expect(must).toEqual(expect.arrayContaining(["H1", "H2", "R1.3", "R3.3", "R4.1", "R4.3", "P2", "R6.1"]));
    expect(must.filter((id) => !titles.some((t) => titleIds(t.title).includes(id)))).toEqual([]);
  });

  it("H3 every test title starts with a requirement ID from docs/requirements.md", () => {
    const known = new Set(requirements.map((r) => r.id));
    expect(titles.length).toBeGreaterThan(250);
    expect(titles.filter((t) => titleIds(t.title).length === 0).map((t) => `${t.file}: ${t.title}`)).toEqual([]);
    expect(titles.filter((t) => titleIds(t.title).some((id) => !known.has(id))).map((t) => `${t.file}: ${t.title}`)).toEqual([]);
  });
});
