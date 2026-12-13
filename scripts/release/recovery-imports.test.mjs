import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Original-artifact recovery runs `node --test scripts/release/*.test.mjs` and the release scripts before any
// install, so every module they load may use only Node built-ins and relative files. This static scan rejects the
// common import forms; the pristine pre-install run remains the behavioral proof.
const RELEASE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(RELEASE_DIRECTORY, "../..");
const FIXTURES = path.join(RELEASE_DIRECTORY, "fixtures/recovery-imports");
// An import clause may hold comments; comments are not stripped from the whole file, where `/*` also opens globs.
const STATIC_IMPORT = /^[ \t]*(?:import|export)(?:(?:[\s\w*{},$]|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*?\bfrom)?\s*["']([^"'\n]+)["']/gmu;
const CALL = /\b(import\.meta\.resolve|import|require)\s*\(\s*([^)]*?)\s*\)/gu;
const LITERAL = /^(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)$/u;

function scan(source) {
  const relative = [];
  const violations = [];
  const admit = (specifier, form) => {
    if (specifier.startsWith("./") || specifier.startsWith("../")) relative.push(specifier);
    else if (!isBuiltin(specifier)) violations.push(`${form} loads package "${specifier}"`);
  };
  for (const [, specifier] of source.matchAll(STATIC_IMPORT)) admit(specifier, "import");
  for (const [, form, argument] of source.matchAll(CALL)) {
    const literal = argument.match(LITERAL);
    if (literal) admit(literal[1] ?? literal[2] ?? literal[3], form);
    else violations.push(`${form} of a computed specifier`);
  }
  if (/\bcreateRequire\s*\(/u.test(source)) violations.push("createRequire resolves packages at run time");
  return { relative, violations };
}

// This guard's own fixture tree is scanned only when a scanned module imports from it.
async function modulesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return entryPath === FIXTURES ? [] : modulesUnder(entryPath);
    return entry.name.endsWith(".mjs") ? [entryPath] : [];
  }));
  return nested.flat();
}

async function walk(roots) {
  const pending = [...roots];
  const visited = new Set();
  const violations = [];
  while (pending.length > 0) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const label = path.relative(REPOSITORY_ROOT, file);
    const { relative, violations: found } = scan(await readFile(file, "utf8"));
    violations.push(...found.map((violation) => `${label}: ${violation}`));
    for (const specifier of relative) {
      const target = path.resolve(path.dirname(file), specifier);
      if (!existsSync(target)) violations.push(`${label}: imports missing "${specifier}"`);
      else if (/\.[cm]?js$/u.test(target)) pending.push(target);
    }
  }
  return { visited, violations };
}

test("the scan reports each way a module can load a package", async () => {
  const { relative, violations } = scan(await readFile(path.join(FIXTURES, "forms.txt"), "utf8"));
  assert.deepEqual(relative, ["./helper.mjs", "../shared.mjs"]);
  assert.deepEqual(violations, [
    'import loads package "yaml"',
    'import loads package "remark"',
    'import loads package "mdast-util-to-string"',
    'import loads package "js-yaml"',
    'import loads package "marked"',
    'import loads package "tsx"',
    "import of a computed specifier",
    'import.meta.resolve loads package "@agen-ai/provider-kit/package.json"',
    'require loads package "semver"',
    "createRequire resolves packages at run time",
  ]);
});

test("the walk follows relative imports outside its starting directory", async () => {
  const { visited, violations } = await walk(await modulesUnder(path.join(FIXTURES, "root")));
  assert.deepEqual([...visited].map((file) => path.relative(FIXTURES, file)).sort(), ["outside/reader.mjs", "root/entry.mjs"]);
  assert.deepEqual(violations, ['scripts/release/fixtures/recovery-imports/outside/reader.mjs: import loads package "yaml"']);
});

test("every module the release tooling loads uses only Node built-ins and relative files", async () => {
  const { visited, violations } = await walk(await modulesUnder(RELEASE_DIRECTORY));
  assert.ok(visited.has(fileURLToPath(import.meta.url)));
  for (const script of ["restore-release-artifact.mjs", "verify-package-publication.mjs", "verify-release-set.mjs"]) {
    assert.ok(visited.has(path.join(RELEASE_DIRECTORY, script)), `${script} must be scanned`);
  }
  assert.deepEqual(violations, []);
});
