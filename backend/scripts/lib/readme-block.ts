import { readFileSync, writeFileSync } from "node:fs";

/** The repository's README.md. */
export const README_URL = new URL("../../../README.md", import.meta.url);

/**
 * Replaces the generated text between `<!-- <name>:start … -->` and `<!-- <name>:end -->` in README.md (tests check that the
 * README contains the current output). Throws when the markers are missing.
 */
export function writeReadmeBlock(name: string, content: string): void {
  const readme = readFileSync(README_URL, "utf8");
  const block = new RegExp(`(<!-- ${name}:start[^\\n]*-->\\n)[\\s\\S]*?(<!-- ${name}:end -->)`);
  if (!block.test(readme)) throw new Error(`README.md has no <!-- ${name}:start --> … <!-- ${name}:end --> block`);
  writeFileSync(README_URL, readme.replace(block, (_, start: string, end: string) => `${start}${content}\n${end}`));
}
