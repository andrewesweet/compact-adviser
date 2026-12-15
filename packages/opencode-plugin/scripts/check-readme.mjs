// Keep the checkout README in sync with the shared generator.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generatePackageReadme } from "../../../scripts/generate-package-readme.mjs";

const PACKAGE_ROOT = join(import.meta.dirname, "..");
const committed = readFileSync(join(PACKAGE_ROOT, "README.md"), "utf8");
const generated = generatePackageReadme();

assert.equal(
  committed,
  generated,
  "packages/opencode-plugin/README.md has drifted from the root README. Run `npm run sync-readmes` from the repo root and commit the result.",
);

for (const brokenRef of ["](packages/", "](SECURITY.md)", "](docs/", 'href="LICENSE"']) {
  assert.ok(
    !committed.includes(brokenRef),
    `committed README still has a broken ref: ${brokenRef}`,
  );
}

console.log("packages/opencode-plugin/README.md matches the transformed root README.");
