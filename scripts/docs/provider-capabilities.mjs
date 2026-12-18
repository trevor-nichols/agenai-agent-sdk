// ------------------------------------------------------------------------------------------------
//                provider-capabilities.mjs - Generated native provider capability matrix
// ------------------------------------------------------------------------------------------------

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkCapabilities, checkDescription, fieldIssue, fieldName, Issue, isProviderKey, isRecord, related, shown, snapshot,
} from "./provider-capability-contract.mjs";
import { cell, code, list, normalized, NOT_EXPORTED, prose, series, shownText } from "./provider-capability-markdown.mjs";
import { CAPABILITY_ROWS, DESCRIPTION_ROWS, FieldProblem, PROVIDER_KEY_ROW, reader } from "./provider-capability-rows.mjs";

// ------------------------------------------------------------------------------------------------
//                Sources
// ------------------------------------------------------------------------------------------------

const OUTPUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../docs/provider-capabilities.md");
const PROVIDERS = Object.freeze([
  { packageName: "@agen-ai/provider-codex", label: "Codex" },
  { packageName: "@agen-ai/provider-grok-build", label: "Grok Build" },
  { packageName: "@agen-ai/provider-opencode", label: "OpenCode" },
  { packageName: "@agen-ai/provider-cursor", label: "Cursor" },
  { packageName: "@agen-ai/provider-claude-code", label: "Claude Code" },
]);
const LABELS = Object.freeze(["Package", PROVIDER_KEY_ROW.label, ...DESCRIPTION_ROWS.map(({ label }) => label),
  ...CAPABILITY_ROWS.map(({ label }) => label), "Capability source"]);

/** A cell with no value, and every problem that left it empty. */
class Missing {
  constructor(issues) {
    this.issues = issues;
  }
}

// ------------------------------------------------------------------------------------------------
//                Providers
// ------------------------------------------------------------------------------------------------

function sameList(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Renders a row only when no blocking problem touches a field it reads; `base` places its fields in the export. With no
 * `source` (capabilities the protocol parser rejected), an untouched row is empty for the `rejected` reason.
 */
function renderRow({ fields, render }, source, root, base, issues, rejected) {
  const reads = fields.map((field) => [...base, ...field.split(".")]);
  const names = reads.map((read) => fieldName(root, read));
  const blocking = issues.filter((issue) => issue.blocking && issue.path !== null && reads.some((read) => related(read, issue.path)));
  if (blocking.length > 0) return { value: new Missing(blocking), fields: names };
  if (source === null) return { value: new Missing([rejected]), fields: names };
  try {
    return { value: render(reader(source, root, base)), fields: names };
  } catch (error) {
    const issue = error instanceof FieldProblem ? error.issue
      : new Issue({ key: `failure:${names[0]}`, field: names[0], path: reads[0],
        reason: `${code(names[0])} could not be rendered: ${prose(error?.message ?? error)}` });
    return { value: new Missing([issue]), fields: names };
  }
}

function agreement(note, name, description, capabilities, rootKeys, issues) {
  const usable = (field) => !issues.some((issue) => issue.blocking && issue.path !== null && related(field, issue.path));
  const keys = [
    [`${name}.providerKey`, usable(["providerKey"]) ? description.providerKey : undefined],
    [`${name}.capabilities.providerKey`, capabilities?.providerKey],
    ...rootKeys,
  ].filter(([, key]) => key !== undefined);
  if (keys.some(([, key]) => key !== keys[0][1])) {
    note(new Issue({ key: "keys", reason: `The provider keys disagree: ${keys.map(([source, key]) => `${code(source)} is ${code(key)}`).join(", ")}` }));
  }
  if (capabilities === null || !usable(["authentication", "harnessLogin"])) return;
  const described = description.authentication.harnessLogin.map(({ flow }) => flow);
  const declared = capabilities.authentication.kind === "supported" ? capabilities.authentication.flows : [];
  if (!sameList(described, declared)) {
    note(new Issue({ key: "flows", reason: `The login flows disagree: ${code(`${name}.authentication.harnessLogin`)} lists ${list(described)}, `
      + `but ${code(`${name}.capabilities.authentication`)} declares ${list(declared)}` }));
  }
}

function factoryCapabilities(exported) {
  const factories = exported.filter(([name, value]) => /^create\w*Capabilities$/u.test(name) && typeof value === "function");
  if (factories.length !== 1) {
    return { issues: [new Issue({ key: "capabilities", reason: "The root entry exports no capability object or capability factory" })] };
  }
  const root = `${factories[0][0]}()`;
  let created;
  try {
    created = factories[0][1]();
  } catch (error) {
    return { root, issues: [fieldIssue(root, [], `failed: ${prose(error?.message ?? error)}`)] };
  }
  if (!isRecord(created)) return { root, issues: [fieldIssue(root, [], `is ${shown(created)}, not an object`)] };
  const checked = checkCapabilities(created, root, []);
  return { root, source: `${code(root)} with default options`, data: checked.data, issues: checked.issues };
}

const rejectedBy = (root, base) => {
  const field = fieldName(root, base);
  return new Issue({ key: `${field}#rejected`, field, reason: `${code(field)} was rejected by the protocol parser` });
};

/** Builds every cell as a value or a `Missing`, after checking the exports against their contracts. */
function describeProvider({ packageName, label }, entry) {
  const issues = new Map();
  const note = (issue) => {
    if (!issues.has(issue.key)) issues.set(issue.key, { issue, rows: [] });
  };
  const exported = Object.entries(entry);
  const keyExports = exported.filter(([name]) => /_PROVIDER_KEY$/u.test(name));
  const rootKeys = keyExports.filter(([, value]) => isProviderKey(value));
  const noRootKey = new Issue({ key: "root-key", reason: "The root entry exports no provider key (`*_PROVIDER_KEY`)" });
  if (keyExports.length === 0) note(noRootKey);
  for (const [name, value] of keyExports) {
    if (!isProviderKey(value)) note(new Issue({ key: name, field: name, reason: `${code(name)} is not ${typeof value === "string" ? "a provider key" : "a string"}` }));
  }

  const descriptions = exported.filter(([name]) => /_PROVIDER_DESCRIPTION$/u.test(name));
  if (descriptions.length > 1) {
    note(new Issue({ key: "descriptions", reason: `The root entry exports more than one \`*_PROVIDER_DESCRIPTION\`: ${list(descriptions.map(([name]) => name))}` }));
  }
  const cells = new Map([["Package", { value: code(packageName), fields: [] }]]);
  if (descriptions.length === 0) {
    const absent = new Issue({ key: "description", reason: "The root entry exports no `ProviderDescription`" });
    note(absent);
    for (const { label: row } of DESCRIPTION_ROWS) cells.set(row, { value: new Missing([absent]), fields: [] });
    const capabilities = factoryCapabilities(exported);
    capabilities.issues.forEach(note);
    const missing = new Missing(capabilities.issues);
    for (const capabilityRow of CAPABILITY_ROWS) {
      cells.set(capabilityRow.label, capabilities.source === undefined ? { value: missing, fields: [] }
        : renderRow(capabilityRow, capabilities.data, capabilities.root, [], capabilities.issues, rejectedBy(capabilities.root, [])));
    }
    cells.set("Capability source", { value: capabilities.source ?? missing, fields: [] });
    cells.set(PROVIDER_KEY_ROW.label, capabilities.data
      ? renderRow(PROVIDER_KEY_ROW, capabilities.data, capabilities.root, [], capabilities.issues)
      : { value: rootKeys.length > 0 ? code(rootKeys[0][1]) : new Missing([noRootKey]), fields: [] });
    return { packageName, label, cells, issues, providerKey: capabilities.data?.providerKey ?? rootKeys[0]?.[1] };
  }

  const [name, exportedDescription] = descriptions[0];
  const copied = snapshot(exportedDescription, name, ["capabilities"]);
  const description = copied.value;
  const readFailures = [];
  let capabilityValue;
  if (isRecord(exportedDescription)) {
    try {
      capabilityValue = exportedDescription.capabilities;
    } catch (error) {
      readFailures.push(fieldIssue(name, ["capabilities"], `could not be read: ${prose(error?.message ?? error)}`));
    }
  }
  if (isRecord(description)) description.capabilities = capabilityValue;
  const capabilities = checkCapabilities(capabilityValue, name, ["capabilities"]);
  const found = [...copied.issues, ...readFailures, ...checkDescription(description, name), ...capabilities.issues];
  found.forEach(note);
  agreement(note, name, description, capabilities.data, rootKeys, found);
  cells.set(PROVIDER_KEY_ROW.label, renderRow(PROVIDER_KEY_ROW, description, name, [], found));
  for (const descriptionRow of DESCRIPTION_ROWS) cells.set(descriptionRow.label, renderRow(descriptionRow, description, name, [], found));
  for (const capabilityRow of CAPABILITY_ROWS) {
    cells.set(capabilityRow.label, renderRow(capabilityRow, capabilities.data, name, ["capabilities"], found, rejectedBy(name, ["capabilities"])));
  }
  const source = isRecord(capabilityValue) ? `${code(`${name}.capabilities`)} (default options)`
    : new Missing(found.filter((issue) => issue.path !== null && issue.path.length <= 1 && related(issue.path, ["capabilities"])));
  cells.set("Capability source", { value: source, fields: [fieldName(name, ["capabilities"])] });
  const providerKey = cells.get(PROVIDER_KEY_ROW.label).value instanceof Missing ? undefined : description.providerKey;
  return { packageName, label, cells, issues, providerKey };
}

/** Every finished cell without a visible value is a gap naming its fields; a cause several cells share is reported once. */
function completeProvider({ packageName, label, cells, issues, providerKey }) {
  const record = (issue, row) => {
    if (!issues.has(issue.key)) issues.set(issue.key, { issue, rows: [] });
    if (row !== undefined && !issues.get(issue.key).rows.includes(row)) issues.get(issue.key).rows.push(row);
  };
  const rendered = new Map();
  for (const row of LABELS) {
    const { value, fields } = cells.get(row);
    if (value instanceof Missing && value.issues.length > 0) {
      value.issues.forEach((issue) => record(issue, row));
      rendered.set(row, NOT_EXPORTED);
    } else if (typeof value !== "string" || normalized(shownText(value)) === "" || normalized(shownText(value)) === NOT_EXPORTED) {
      record(new Issue({ key: `rendered:${row}`, field: fields[0] ?? null,
        reason: `${fields.length > 0 ? fields.map(code).join(", ") : `The ${row} row`} rendered no visible value` }), row);
      rendered.set(row, NOT_EXPORTED);
    } else {
      rendered.set(row, value);
    }
  }
  const gaps = [...issues.values()].map(({ issue, rows }) => rows.length === 0
    ? `${issue.reason}.`
    : `${issue.reason}: the ${series(rows)} ${rows.length === 1 ? "row has" : "rows have"} no value.`);
  return { packageName, label, cells: rendered, gaps, providerKey };
}

function duplicateKeys(providers) {
  const owners = new Map();
  for (const provider of providers) {
    if (provider.providerKey !== undefined) owners.set(provider.providerKey, [...(owners.get(provider.providerKey) ?? []), provider]);
  }
  return [...owners].filter(([, sharing]) => sharing.length > 1).map(([key, sharing]) =>
    `${series(sharing.map(({ label, packageName }) => `${label} (${code(packageName)})`))} share the provider key ${code(key)}.`);
}

// ------------------------------------------------------------------------------------------------
//                Document
// ------------------------------------------------------------------------------------------------

export async function renderProviderCapabilities() {
  const providers = [];
  for (const provider of PROVIDERS) providers.push(completeProvider(describeProvider(provider, await import(provider.packageName))));
  const header = `| Feature | ${providers.map(({ label }) => label).join(" | ")} |`;
  const divider = `| --- | ${providers.map(() => "---").join(" | ")} |`;
  const rows = LABELS.map((label) => `| ${label} | ${providers.map(({ cells }) => cell(cells.get(label))).join(" | ")} |`);
  const gaps = [
    ...providers.flatMap(({ label, packageName, gaps: providerGaps }) => providerGaps.map((gap) => `${label} (${code(packageName)}): ${gap}`)),
    ...duplicateKeys(providers),
  ];
  const markdown = [
    "# Provider capabilities",
    "",
    "<!-- Generated by `pnpm docs:capabilities` from each provider's root entry. Do not edit by hand. -->",
    "",
    "This table is generated from what each provider package's root entry exports, so it changes only when a",
    "package changes. `pnpm check:capabilities` fails when it is out of date or when a root entry leaves a gap.",
    "",
    "Each provider describes itself with a `ProviderDescription` constant exported from its root entry (the type is",
    "exported by `@agen-ai/provider-kit`). The capability rows show that description's `capabilities`: what the",
    "provider declares with its default options, signed in through the harness's own login rather than an API key.",
    "A materialized instance reports its own capabilities at run time, and they can differ from these defaults by",
    "sign-in route and by what the installed harness offers; read them from the instance when it matters.",
    "",
    "\"Recorded against\" identifies the versions used for reviewed recordings and compatibility checks.",
    "Each provider runs the installed harness and adapts to its version. For Claude Code, the SDK and CLI",
    "pair in the table covers [specific cases on Linux x64](../UPGRADING-TO-0.5.2.md#what-recorded-against-means).",
    "The public `/testing` examples still use the `claude-code-2.1.328` recordings.",
    "",
    "The Approvals row shows the normalized approval modes. Where \"Approval remembrance\" says \"kept by the",
    "harness\", an approval request can also offer the harness's own remembered options beside those modes, and the",
    "harness decides what each option covers.",
    "",
    "The harness guides in [harnesses](harnesses/) explain each row in context.",
    "",
    header,
    divider,
    ...rows,
    "",
    "## Gaps",
    "",
    ...(gaps.length === 0 ? ["Every provider exports a complete `ProviderDescription`."] : [
      "These cells are missing or inconsistent because of what the root entry exports. They are never written",
      "by hand, and `pnpm check:capabilities` fails until each is fixed in the provider:",
      "",
      ...gaps.map((gap) => `- ${gap}`),
    ]),
    "",
  ].join("\n");
  return { markdown, gaps };
}

async function main() {
  const check = process.argv.includes("--check");
  const unknown = process.argv.slice(2).filter((argument) => argument !== "--check");
  if (unknown.length > 0) throw new Error(`Unknown argument: ${unknown.join(" ")}`);
  const { markdown, gaps } = await renderProviderCapabilities();
  let failed = false;
  if (!check) {
    await writeFile(OUTPUT, markdown);
    process.stdout.write(`Wrote ${path.basename(OUTPUT)}.\n`);
  } else {
    const current = await readFile(OUTPUT, "utf8").catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (current !== markdown) {
      process.stderr.write("docs/provider-capabilities.md is out of date. Run `pnpm docs:capabilities`.\n");
      failed = true;
    }
  }
  if (gaps.length > 0) {
    process.stderr.write(["The provider capability matrix has gaps:", ...gaps.map((gap) => `- ${gap}`), ""].join("\n"));
    failed = true;
  }
  if (failed) process.exitCode = 1;
  else if (check) process.stdout.write("Provider capability matrix is current.\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
