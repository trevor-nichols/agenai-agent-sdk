// ------------------------------------------------------------------------------------------------
//                provider-capability-fixtures.mjs - Fixture provider packages and the generator CLI for tests
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ------------------------------------------------------------------------------------------------
//                Fixture Providers
// ------------------------------------------------------------------------------------------------

const UNSUPPORTED = Object.freeze({ kind: "unsupported" });
const PROVIDERS = [
  ["provider-codex", "CODEX", "codex"],
  ["provider-grok-build", "GROK_BUILD", "grok_build"],
  ["provider-opencode", "OPENCODE", "opencode"],
  ["provider-cursor", "CURSOR", "cursor_sdk"],
  ["provider-claude-code", "CLAUDE_CODE", "claude_code"],
];

/** Capabilities the protocol accepts, with every optional capability unsupported. */
export function capabilities(providerKey, flows) {
  return {
    protocolVersion: 14,
    providerKey,
    sessions: { create: true, resume: true, branch: UNSUPPORTED },
    turns: { interactionModes: ["default"], interrupt: true, structuredOutput: UNSUPPORTED, steer: UNSUPPORTED },
    requests: { approval: UNSUPPORTED, elicitation: UNSUPPORTED },
    context: { usage: UNSUPPORTED, compaction: UNSUPPORTED },
    tokenUsage: UNSUPPORTED,
    input: { text: true, images: UNSUPPORTED, contentReferences: UNSUPPORTED },
    output: { streaming: true, plans: false, fileChanges: "none", artifactKinds: [] },
    configuration: { kind: "managed" },
    operations: UNSUPPORTED,
    managedContent: UNSUPPORTED,
    integrations: UNSUPPORTED,
    environment: { instance: UNSUPPORTED, session: UNSUPPORTED },
    collaboration: UNSUPPORTED,
    generatedResources: UNSUPPORTED,
    authentication: flows.length === 0 ? UNSUPPORTED : { kind: "supported", flows },
    versionReporting: true,
  };
}

/** A complete description whose text holds nothing Markdown could read as markup, so each probe is the only change. */
function description(providerKey) {
  const name = providerKey.replaceAll("_", "-");
  return {
    providerKey,
    displayName: name,
    harness: { kind: "cli", command: providerKey, installation: `Install ${name}.` },
    platforms: ["darwin", "linux"],
    authentication: {
      apiKey: [`${providerKey.toUpperCase()}_API_KEY`],
      harnessLogin: [{ flow: "browser", label: `${name} login` }],
    },
    recordedRelease: "1.0.0",
    capabilities: capabilities(providerKey, ["browser"]),
  };
}

/** JavaScript source written into a fixture module as is. */
export class Raw {
  constructor(source) {
    this.source = source;
  }
}

/** Module source for a fixture value, keeping list holes that JSON cannot express. */
export function toSource(value) {
  if (value instanceof Raw) return value.source;
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) {
    const items = Array.from({ length: value.length }, (_, index) => Object.hasOwn(value, index) ? toSource(value[index]) : "");
    return `[${items.join(", ")}${value.length > 0 && !Object.hasOwn(value, value.length - 1) ? "," : ""}]`;
  }
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${toSource(item)}`).join(", ")}}`;
  }
  return JSON.stringify(value);
}

const protocolRoot = (async () => {
  const name = "@agen-ai/agent-protocol";
  for (let directory = path.dirname(fileURLToPath(import.meta.resolve(name))); ; directory = path.dirname(directory)) {
    const manifest = await readFile(path.join(directory, "package.json"), "utf8").catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (manifest !== null && JSON.parse(manifest).name === name) return directory;
    if (path.dirname(directory) === directory) throw new Error(`No package root for ${name}`);
  }
})();

/** Installs five root entries, each a complete description unless `change` edits its exports, beside a copy of the generator. */
export async function generator(t, change = () => {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "sdk-capabilities-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = path.join(root, "scripts/docs");
  await mkdir(scripts, { recursive: true });
  await mkdir(path.join(root, "docs"));
  await mkdir(path.join(root, "node_modules/@agen-ai"), { recursive: true });
  await symlink(await protocolRoot, path.join(root, "node_modules/@agen-ai/agent-protocol"), "dir");
  const here = fileURLToPath(new URL("..", import.meta.url));
  for (const script of (await readdir(here)).filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))) {
    await cp(path.join(here, script), path.join(scripts, script));
  }
  for (const [directory, prefix, providerKey] of PROVIDERS) {
    const exports = {
      [`${prefix}_PROVIDER_KEY`]: providerKey,
      [`${prefix}_PROVIDER_DESCRIPTION`]: description(providerKey),
    };
    change(directory, exports);
    const packageRoot = path.join(root, "node_modules/@agen-ai", directory);
    await mkdir(packageRoot, { recursive: true });
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
      name: `@agen-ai/${directory}`, type: "module", exports: "./index.js",
    }));
    await writeFile(path.join(packageRoot, "index.js"), Object.entries(exports).map(([name, value]) => name.startsWith("create")
      ? `export function ${name}() { return ${toSource(value)}; }\n`
      : `export const ${name} = ${toSource(value)};\n`).join(""));
  }
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scripts, "provider-capabilities.mjs"), ...args], { cwd: root });
    const output = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output.stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { output.stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, ...output }));
  });
  const exported = (directory) => import(pathToFileURL(path.join(root, "node_modules/@agen-ai", directory, "index.js")).href);
  return { run, read: () => readFile(path.join(root, "docs/provider-capabilities.md"), "utf8"), exported };
}

// ------------------------------------------------------------------------------------------------
//                Independent Table Reading
// ------------------------------------------------------------------------------------------------

// GFM gives these ASCII characters a meaning in table text, so none may appear raw outside an entity. `:`, `@` and a
// word-initial `www.` start autolinks in parsers that read the source, such as micromark.
const ACTIVE = /[\\`*_[\]<>&#~!|:@]|(?:^|[^\p{L}\p{N}])www\./iu;

function decodeEntities(source) {
  assert.doesNotMatch(source.replace(/&#(?:\d+|x[0-9a-f]+);/giu, " "), ACTIVE, `raw markup in ${JSON.stringify(source)}`);
  return source.replace(/&#(\d+);|&#x([0-9a-f]+);/giu, (_, decimal, hex) => String.fromCodePoint(decimal ? Number(decimal) : Number.parseInt(hex, 16)));
}

/** The literal text of one cell: raw safe text, numeric entities, a `<code>` element of either, or a plain code span. */
export function decodeCell(source) {
  let decoded = "";
  const token = /`([^`|\\]+)`|<code>([^<]*)<\/code>|([^`<]+)/uy;
  while (token.lastIndex < source.length) {
    const match = token.exec(source);
    assert.ok(match, `unreadable cell ${JSON.stringify(source)} at ${token.lastIndex}`);
    const [, span, element, text] = match;
    decoded += span ?? decodeEntities(element ?? text);
  }
  return decoded;
}

/** A table line split where GFM splits it: at each pipe not preceded by an odd run of backslashes. */
function splitRow(line) {
  const cells = [""];
  let escaped = false;
  for (const character of line) {
    if (character === "|" && !escaped) cells.push("");
    else cells[cells.length - 1] += character;
    escaped = character === "\\" && !escaped;
  }
  return cells;
}

const PLATFORM_NAMES = Object.freeze({ darwin: "macOS", linux: "Linux" });

/** The text each description row should show for description `value` exported as `name`. */
export function expectedDescriptionCells(name, value) {
  const { harness, authentication } = value;
  const parts = [harness.sdkPackage && `package ${harness.sdkPackage}`, harness.command && `command ${harness.command}`].filter(Boolean);
  if (harness.kind === "cli") parts.reverse();
  return {
    "Provider key": value.providerKey,
    "Harness": parts.length === 0 ? harness.kind : `${harness.kind}: ${parts.join(", ")}`,
    "Installation": harness.installation,
    "Platforms": value.platforms.map((platform) => PLATFORM_NAMES[platform]).join(", "),
    "API-key route": authentication.apiKey.join(", ") || "none",
    "Logged-in harness logins": authentication.harnessLogin.map(({ flow, label }) => `${flow}: ${label}`).join("; ") || "none",
    "Other harness-documented credentials": (authentication.external ?? []).join(", ") || "none",
    "Recorded against": value.recordedRelease,
    "Capability source": `${name}.capabilities (default options)`,
  };
}

/** Every table row split into its label and five provider cells, each decoded to text. */
export function decodeTable(markdown) {
  const rows = new Map();
  for (const line of markdown.split("\n").filter((candidate) => candidate.startsWith("|") && !candidate.startsWith("| --- |"))) {
    const cells = splitRow(line).slice(1, -1);
    assert.equal(cells.length, 6, `expected six cells in ${line}`);
    const decoded = cells.map((cell) => {
      assert.ok(cell.startsWith(" ") && cell.endsWith(" "), line);
      return decodeCell(cell.slice(1, -1));
    });
    rows.set(decoded[0], decoded.slice(1));
  }
  return rows;
}

export function cells(markdown, label) {
  const line = markdown.split("\n").find((candidate) => candidate.startsWith(`| ${label} |`));
  return line.slice(2, -2).split(" | ").slice(1);
}

/** Writing fails with exactly these gaps, and so does checking the file that write produced. */
export async function assertGaps(run, gaps) {
  const stderr = ["The provider capability matrix has gaps:", ...gaps.map((gap) => `- ${gap}`), ""].join("\n");
  const written = await run([]);
  assert.equal(written.status, 1);
  assert.equal(written.stderr, stderr);
  const checked = await run(["--check"]);
  assert.equal(checked.status, 1);
  assert.equal(checked.stderr, stderr);
}

/** The row labels a gap line says have no value. */
export function namedRows(gap) {
  const [, rows] = /: the (.+) rows? (?:has|have) no value\.$/u.exec(gap) ?? [];
  return rows === undefined ? [] : rows.split(/, | and /u).sort();
}

/** The table's row labels, read from the written matrix. */
export function rowLabels(markdown) {
  return markdown.split("\n").filter((line) => line.startsWith("| ") && !/^\| (?:Feature|---) \|/u.test(line))
    .map((line) => line.slice(2, line.indexOf(" |")));
}
