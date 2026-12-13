import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** One requirement of docs/requirements.md. */
export type Requirement = { id: string; level: "MUST" | "SHOULD" };
/** One it/test definition: its file (see `collectTestTitles`) and its title. */
export type TestTitle = { file: string; title: string };

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const TEST_FILE = /\.test\.tsx?$/;
/** A plain it/test call (or .only/.skip/.concurrent/.fails): its first string argument. */
const PLAIN = /(?<![.\w$])(?:it|test)(?:\.(?:only|skip|concurrent|fails))?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
/** An it/test .each call over an array literal: the title string that follows the table. */
const EACH = /(?<![.\w$])(?:it|test)\.each\([\s\S]*?\]\s*(?:as const)?\)\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
const ID = String.raw`(?:H|R|P)\d+(?:\.\d+)?`;
/** "R1.3/R1.4 limits hold" starts with R1.3 and R1.4; the IDs must be followed by a space. */
const LEADING_IDS = new RegExp(String.raw`^${ID}(?:/${ID})*(?=\s)`);

/** The `- <ID> MUST|SHOULD · …` lines of docs/requirements.md, in document order. */
export function parseRequirements(markdown: string): Requirement[] {
  return [...markdown.matchAll(/^- ((?:H|R|P)\d+(?:\.\d+)?) (MUST|SHOULD)\b/gm)].map((m) => ({ id: m[1], level: m[2] as Requirement["level"] }));
}

/** Every it/test title in the *.test.ts(x) files under `dir`, recursively, sorted by file; `file` is `prefix` + the path under `dir`. A parameterised test counts once. */
export function collectTestTitles(dir: string, prefix = ""): TestTitle[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => TEST_FILE.test(f))
    .map((f) => f.split(sep).join("/"))
    .sort()
    .flatMap((f) => {
      const src = readFileSync(join(dir, f), "utf8");
      return [...src.matchAll(PLAIN), ...src.matchAll(EACH)].map((m) => ({ file: `${prefix}${f}`, title: m[2] }));
    });
}

/** The requirement IDs a test title starts with ([] if none). */
export function titleIds(title: string): string[] {
  return LEADING_IDS.exec(title)?.[0].split("/") ?? [];
}

/** docs/requirements.md, parsed. */
export const readRequirements = (): Requirement[] => parseRequirements(readFileSync(join(REPO, "docs/requirements.md"), "utf8"));

/** The backend tests (paths under backend/tests/), then the frontend tests (paths from the repository root). */
export const repoTestTitles = (): TestTitle[] => [...collectTestTitles(join(REPO, "backend/tests")), ...collectTestTitles(join(REPO, "frontend/src"), "frontend/src/")];

/** One row per requirement: level, number of tests whose title starts with its ID, and their files (with a count when > 1). */
export function renderRequirementsTable(requirements: Requirement[], titles: TestTitle[]): string {
  const rows = requirements.map(({ id, level }) => {
    const perFile = new Map<string, number>();
    for (const t of titles) if (titleIds(t.title).includes(id)) perFile.set(t.file, (perFile.get(t.file) ?? 0) + 1);
    const total = [...perFile.values()].reduce((a, b) => a + b, 0);
    const files = [...perFile].map(([f, n]) => `\`${f}\`${n > 1 ? ` (${n})` : ""}`).join(", ");
    return `| ${id} | ${level} | ${total} | ${files || "none"} |`;
  });
  return ["| ID | Level | Tests | Files |", "| --- | --- | ---: | --- |", ...rows, ""].join("\n");
}
