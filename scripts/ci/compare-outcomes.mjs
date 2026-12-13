import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const [sequential, parallel, ...extra] = process.argv.slice(2);
assert(sequential && parallel && extra.length === 0,
  "Usage: compare-outcomes.mjs <sequential outcomes JSON> <parallel outcomes JSON>");

// Each input comes from one Node major. The collector supplies normalized identities for moved or split tests.
function multiset(filename) {
  const rows = JSON.parse(readFileSync(filename, "utf8"));
  assert(Array.isArray(rows) && rows.length > 0, `Empty or invalid outcomes: ${filename}`);
  const counts = new Map();
  for (const { step, file, name, outcome } of rows) {
    const isText = (value) => typeof value === "string" && value.trim().length > 0;
    assert(isText(step) && isText(file) && Array.isArray(name) && name.length > 0 && name.every(isText)
      && (outcome === "pass" || outcome === "skip"), `Invalid outcome identity in ${filename}`);
    const key = JSON.stringify([step, file, name, outcome]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

const before = multiset(sequential);
const after = multiset(parallel);
const keys = new Set([...before.keys(), ...after.keys()]);
const differences = [];
for (const key of keys) {
  const expected = before.get(key) ?? 0;
  const actual = after.get(key) ?? 0;
  if (expected !== actual) differences.push(`${key}: sequential=${expected} parallel=${actual}`);
}

if (differences.length > 0) {
  process.stderr.write(differences.join("\n") + "\n");
  process.exitCode = 1;
} else {
  process.stdout.write(`Matched ${keys.size} outcome identities, including multiplicities.\n`);
}
