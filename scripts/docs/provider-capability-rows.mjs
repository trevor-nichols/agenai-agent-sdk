// ------------------------------------------------------------------------------------------------
//                provider-capability-rows.mjs - The matrix rows, each read from validated fields
// ------------------------------------------------------------------------------------------------

import { fieldIssue, isRecord, shown, textProblem } from "./provider-capability-contract.mjs";
import { code, list, text } from "./provider-capability-markdown.mjs";

// ------------------------------------------------------------------------------------------------
//                Typed Reads
// ------------------------------------------------------------------------------------------------

const TYPES = Object.freeze({
  record: { expected: "an object", accepts: isRecord },
  list: { expected: "a list", accepts: Array.isArray },
  boolean: { expected: "true or false", accepts: (value) => typeof value === "boolean" },
  number: { expected: "a number", accepts: Number.isFinite },
});

export class FieldProblem extends Error {
  constructor(issue) {
    super(issue.reason);
    this.issue = issue;
  }
}

/** Reads typed fields of `value`, the object at `base` under the export named `root`; strings must be visible text. */
export function reader(value, root, base = []) {
  const fail = (segments, reason) => { throw new FieldProblem(fieldIssue(root, [...base, ...segments], reason)); };
  const walk = (field, type, optional) => {
    const segments = field.split(".");
    let current = value;
    for (const [index, segment] of segments.entries()) {
      const container = /^\d+$/u.test(segment) ? TYPES.list : TYPES.record;
      if (!container.accepts(current)) fail(segments.slice(0, index), `is ${shown(current)}, not ${container.expected}`);
      current = Object.hasOwn(current, segment) ? current[segment] : undefined;
    }
    if (optional && current === undefined) return undefined;
    if (type === "string") {
      const problem = textProblem(current);
      if (problem !== null) fail(segments, problem);
    } else if (!TYPES[type].accepts(current)) {
      fail(segments, current === undefined ? "is missing" : `is ${shown(current)}, not ${TYPES[type].expected}`);
    }
    return current;
  };
  const read = (field, type) => walk(field, type, false);
  read.optional = (field, type) => walk(field, type, true);
  read.strings = (field, optional = false) => {
    const values = walk(field, "list", optional);
    values?.forEach((_, index) => read(`${field}.${index}`, "string"));
    return values;
  };
  read.at = (field) => reader(walk(field, "record", false), root, [...base, ...field.split(".")]);
  read.item = (field, index) => reader(read(`${field}.${index}`, "record"), root, [...base, ...field.split("."), String(index)]);
  return read;
}

// ------------------------------------------------------------------------------------------------
//                Rows
// ------------------------------------------------------------------------------------------------

const PLATFORM_NAMES = new Map([["darwin", "macOS"], ["linux", "Linux"]]);

/** Names such as `XAI_API_KEY` render as code, an optional parenthesized note as text, and prose as written. */
function credential(value) {
  const [, name, note] = /^(\S+)(?: \((.+)\))?$/u.exec(value) ?? [];
  if (name === undefined) return text(value);
  return note === undefined ? code(name) : `${code(name)} (${text(note)})`;
}

function harness(read) {
  const kind = read("harness.kind", "string");
  const sdkPackage = read.optional("harness.sdkPackage", "string");
  const command = read.optional("harness.command", "string");
  const sdk = sdkPackage ? [`package ${code(sdkPackage)}`] : [];
  const cli = command ? [`command ${code(command)}`] : [];
  const parts = kind === "sdk" ? [...sdk, ...cli] : [...cli, ...sdk];
  return parts.length === 0 ? kind : `${kind}: ${parts.join(", ")}`;
}

function supported(read, field, detail) {
  const kind = read(`${field}.kind`, "string");
  return kind === "supported" ? detail(read.at(field)) : code(kind);
}

const each = (read, field, render) => {
  const items = read(field, "list").map((_, index) => render(read.item(field, index)));
  return items.length === 0 ? "none" : items.join("; ");
};

const row = (label, fields, render) => Object.freeze({ label, fields, render });

export const PROVIDER_KEY_ROW = row("Provider key", ["providerKey"], (read) => code(read("providerKey", "string")));

/** Rows read from the description; `fields` are every field each row reads, relative to the description. */
export const DESCRIPTION_ROWS = Object.freeze([
  row("Harness", ["harness.kind", "harness.command", "harness.sdkPackage"], harness),
  row("Installation", ["harness.installation"], (read) => text(read("harness.installation", "string"))),
  row("Platforms", ["platforms"], (read) => read.strings("platforms").map((platform) => PLATFORM_NAMES.get(platform) ?? code(platform)).join(", ")),
  row("API-key route", ["authentication.apiKey"], (read) => read.strings("authentication.apiKey").map(credential).join(", ") || "none"),
  row("Logged-in harness logins", ["authentication.harnessLogin"], (read) => each(read, "authentication.harnessLogin", (login) =>
    `${code(login("flow", "string"))}: ${text(login("label", "string"))}`)),
  row("Other harness-documented credentials", ["authentication.external"], (read) =>
    (read.strings("authentication.external", true) ?? []).map(credential).join(", ") || "none"),
  row("Recorded against", ["recordedRelease"], (read) => text(read("recordedRelease", "string"))),
]);

/** Rows read from the capabilities; `fields` are relative to the capability object. */
export const CAPABILITY_ROWS = Object.freeze([
  row("Login flows the provider starts", ["authentication"], (read) => supported(read, "authentication", (a) => list(a.strings("flows")))),
  row("Resume", ["sessions.resume"], (read) => read("sessions.resume", "boolean") ? "supported" : "unsupported"),
  row("Branching", ["sessions.branch"], (read) => code(read("sessions.branch.kind", "string"))),
  row("Interrupt", ["turns.interrupt"], (read) => read("turns.interrupt", "boolean") ? "supported" : "unsupported"),
  row("Steering", ["turns.steer"], (read) => supported(read, "turns.steer", () => "supported")),
  row("Interaction modes", ["turns.interactionModes"], (read) => list(read.strings("turns.interactionModes"))),
  row("Approvals", ["requests.approval.kind", "requests.approval.modes"], (read) => supported(read, "requests.approval", (a) =>
    each(a, "modes", (mode) => `${code(mode("persistence", "string"))} for ${list(mode.strings("scopeKinds"))}`))),
  row("Approval remembrance", ["requests.approval.kind", "requests.approval.providerManagedRemembrance"], (read) =>
    supported(read, "requests.approval", (a) => a("providerManagedRemembrance", "boolean") ? "kept by the harness" : "none")),
  row("Questions", ["requests.elicitation"], (read) => supported(read, "requests.elicitation", (e) =>
    `up to ${e("maxFields", "number")} fields: ${list(e.strings("fieldKinds"))}`)),
  row("Collaboration control actions", ["collaboration"], (read) => supported(read, "collaboration", (s) => list(s.strings("controlActions")))),
  row("Usage views", ["tokenUsage"], (read) => supported(read, "tokenUsage", (u) => each(u, "views", (entry) =>
    `${code(entry("view.viewId", "string"))} (${text(entry("view.authority", "string"))}, `
      + `descendants ${text(entry("view.population.descendants", "string"))})`))),
  row("Context usage", ["context.usage"], (read) => supported(read, "context.usage", (u) => `scopes ${list(u.strings("measurementScopes"))}`)),
  row("Configuration", ["configuration"], (read) => read("configuration.kind", "string") === "selectable"
    ? `selectable, up to ${read("configuration.maxFields", "number")} fields: ${list(read.strings("configuration.fieldKinds"))}`
    : code(read("configuration.kind", "string"))),
  row("Compaction", ["context.compaction"], (read) => supported(read, "context.compaction", (s) => `triggers ${list(s.strings("triggers"))}`)),
  row("Session operations", ["operations"], (read) => supported(read, "operations", (o) =>
    `${list(o.strings("operationKinds"))}, up to ${o("maxOperations", "number")}`)),
  row("Image input", ["input.images"], (read) => supported(read, "input.images", (i) =>
    `${list(i.strings("mediaTypes"))} from ${list(i.strings("sourceKinds"))}, up to ${i("maxImages", "number")}`)),
  row("Structured output", ["turns.structuredOutput"], (read) => supported(read, "turns.structuredOutput", (s) =>
    `${text(s("mechanism", "string"))}, per ${text(s("scope", "string"))}`)),
  row("Generated resources", ["generatedResources"], (read) => supported(read, "generatedResources", (g) => list(g.strings("resourceKinds")))),
  row("Caller-managed integrations", ["integrations"], (read) => supported(read, "integrations", (i) => list(i.strings("integrationKinds")))),
  row("Managed content", ["managedContent"], (read) => supported(read, "managedContent", (m) => list(m.strings("contentKinds")))),
  row("Environment observation", ["environment"], (read) =>
    `instance ${code(read("environment.instance.kind", "string"))}, session ${code(read("environment.session.kind", "string"))}`),
  row("Version reporting", ["versionReporting"], (read) => read("versionReporting", "boolean") ? "supported" : "unsupported"),
]);
