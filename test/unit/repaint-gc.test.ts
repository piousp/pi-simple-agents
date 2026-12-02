// The one defect class no other test can see: a repaint path that hangs off a
// reference the garbage collector is allowed to drop. `npm test` runs without
// --expose-gc, so the collection has to happen in a child process.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE = path.join(REPO_ROOT, "test", "fixtures", "gc-repaint-probe.ts");

test("repaint: the widget keeps painting after the callback's creating scope is gone", () => {
  const result = spawnSync(
    process.execPath,
    ["--expose-gc", "--experimental-strip-types", PROBE],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );

  assert.equal(result.status, 0, `probe failed:\n${result.stderr}`);
  const lastLine = result.stdout.trim().split("\n").at(-1) ?? "";
  const parsed = JSON.parse(lastLine) as { before: number; after: number; pushes: number[] };

  // Two launches: the second one can only paint if the callback the first one
  // registered is still reachable after the collection.
  assert.equal(parsed.before, 1, `the launch painted once: ${lastLine}`);
  assert.ok(
    parsed.after > parsed.before,
    `the callback survived the GC and painted the second launch: ${lastLine}`,
  );
});
