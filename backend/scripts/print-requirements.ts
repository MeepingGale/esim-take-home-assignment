import { writeReadmeBlock } from "./lib/readme-block.js";
import { readRequirements, renderRequirementsTable, repoTestTitles } from "./lib/requirements.js";

// Rewrites the README's requirement → tests table from docs/requirements.md and the current test titles
// (backend/tests/readme.test.ts checks that the README holds the current output).
const requirements = readRequirements();
const titles = repoTestTitles();
writeReadmeBlock("requirements", renderRequirementsTable(requirements, titles));
console.log(`wrote the README requirement table (${requirements.length} requirements, ${titles.length} tests)`);
