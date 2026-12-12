// ------------------------------------------------------------------------------------------------
//                provider-capability-contract.mjs - Provider descriptions checked against their contracts
// ------------------------------------------------------------------------------------------------
// The capabilities are judged by the protocol's parser and the rest by the `ProviderDescription` type. On top of
// those, the matrix applies its own policy, and its diagnostics say so:
// - provider text is well-formed Unicode with a visible character, no control or format character, no noncharacter,
//   no leading or trailing whitespace, no run of whitespace (the blank Braille pattern U+2800 counts as whitespace),
//   and does not read as the "not exported" placeholder once invisible characters are dropped;
// - provider text shows literally: the matrix encodes every `:`, `@` and word-initial `www.` it shows, so a renderer
//   that links from the source finds no link; one that links after decoding entities may still make a URL clickable;
// - each platform and each login flow appears once, since a repeat is an authoring error;
// - a description object has no field beyond the type's, since the matrix would silently leave it out.

import { AGENT_AUTHENTICATION_FLOWS, safeParseAgentCapabilities, safeParseAgentProviderKey } from "@agen-ai/agent-protocol";

import { code, list, normalized, NOT_EXPORTED, prose } from "./provider-capability-markdown.mjs";

// ------------------------------------------------------------------------------------------------
//                Issues and Fields
// ------------------------------------------------------------------------------------------------

/** A problem with an export; `path` locates a field, and a blocking problem empties every row that reads it. */
export class Issue {
  constructor({ key, field = null, reason, path = null, blocking = true }) {
    Object.assign(this, { key: key ?? field, field, reason, path, blocking });
  }
}

const IDENTIFIER = /^(?:[A-Za-z_$][\w$]*|\d+)$/u;

export function fieldName(root, segments) {
  return segments.reduce((name, segment) => IDENTIFIER.test(segment) ? `${name}.${segment}` : `${name}[${JSON.stringify(segment)}]`, root);
}

export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether one path contains the other, so a problem at either affects both. */
export function related(left, right) {
  return left.slice(0, Math.min(left.length, right.length)).every((segment, index) => segment === right[index]);
}

export function shown(value) {
  if (Array.isArray(value)) return "a list";
  if (isRecord(value)) return "an object";
  if (typeof value === "string" || typeof value === "boolean" || value === null || Number.isFinite(value)) return code(JSON.stringify(value));
  return typeof value === "number" ? "a non-finite number" : `a ${typeof value}`;
}

export function fieldIssue(root, path, reason) {
  const field = fieldName(root, path);
  return new Issue({ field, reason: `${code(field)} ${reason}`, path });
}

const INVISIBLE = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cs}\u2800]$/u;

/** Provider text the matrix can show as written; every rule here is matrix policy. */
export function textProblem(value) {
  if (value === undefined) return "is missing";
  if (typeof value !== "string") return `is ${shown(value)}, not text`;
  if (!value.isWellFormed()) return "is not well-formed Unicode (matrix policy)";
  if (/\p{Noncharacter_Code_Point}/u.test(value)) return "contains a Unicode noncharacter (matrix policy)";
  if (/\p{Cc}/u.test(value)) return "contains a control character (matrix policy)";
  if (/\p{Cf}/u.test(value)) return "contains an invisible format character (matrix policy)";
  if (Array.from(value).every((character) => INVISIBLE.test(character))) return "has no visible character (matrix policy)";
  if (/^[\p{White_Space}\u2800]|[\p{White_Space}\u2800]$/u.test(value)) return "starts or ends with whitespace (matrix policy)";
  if (/[\p{White_Space}\u2800]{2}/u.test(value)) return "has a run of whitespace (matrix policy)";
  if (normalized(value) === NOT_EXPORTED) return `reads as the placeholder "${NOT_EXPORTED}" (matrix policy)`;
  return null;
}

export const isProviderKey = (value) => typeof value === "string" && safeParseAgentProviderKey(value).success;

// ------------------------------------------------------------------------------------------------
//                Snapshot
// ------------------------------------------------------------------------------------------------

/**
 * A plain copy for reading fields safely: own properties (enumerable or not) and enumerable inherited ones, each read
 * once, with getters that throw and cycles reported and list holes left missing. Top-level fields in `skip` are not
 * read at all; the capabilities are read once by the caller and judged only by the protocol parser.
 */
export function snapshot(value, root, skip = []) {
  const issues = [];
  const read = (path, produce) => {
    try {
      return { value: produce() };
    } catch (error) {
      issues.push(fieldIssue(root, path, `could not be read: ${prose(error?.message ?? error)}`));
      return null;
    }
  };
  const copy = (item, path, ancestors) => {
    if (typeof item !== "object" || item === null) return item;
    if (ancestors.has(item)) {
      issues.push(fieldIssue(root, path, "refers back to an object that contains it"));
      return undefined;
    }
    const inner = new Set(ancestors).add(item);
    const child = (key) => {
      const result = read([...path, key], () => key in item ? item[key] : undefined);
      return result === null ? undefined : copy(result.value, [...path, key], inner);
    };
    if (Array.isArray(item)) {
      const length = read(path, () => item.length)?.value ?? 0;
      return Array.from({ length }, (_, index) => child(String(index)));
    }
    const keys = read(path, () => {
      const names = new Set(Object.getOwnPropertyNames(item));
      for (const key in item) names.add(key);
      return [...names];
    })?.value ?? [];
    const kept = path.length === 0 ? keys.filter((key) => !skip.includes(key)) : keys;
    return Object.fromEntries(kept.map((key) => [key, child(key)]));
  };
  return { value: copy(value, [], new Set()), issues };
}

// ------------------------------------------------------------------------------------------------
//                ProviderDescription
// ------------------------------------------------------------------------------------------------

const DESCRIPTION_FIELDS = ["providerKey", "displayName", "harness", "platforms", "authentication", "recordedRelease", "capabilities"];
const HARNESS_FIELDS = ["kind", "command", "sdkPackage", "installation"];
const AUTHENTICATION_FIELDS = ["apiKey", "harnessLogin", "external"];

function checker(root) {
  const issues = [];
  const fail = (path, reason) => {
    issues.push(fieldIssue(root, path, reason));
    return false;
  };
  const wrong = (path, value, expected) => fail(path, value === undefined ? "is missing" : `is ${shown(value)}, not ${expected}`);
  return {
    issues,
    record(path, value, fields) {
      if (!isRecord(value)) return wrong(path, value, "an object");
      const unknown = fields === undefined ? [] : Object.keys(value).filter((key) => !fields.includes(key));
      if (unknown.length > 0) {
        const field = fieldName(root, path);
        issues.push(new Issue({ key: `${field}#unknown`, field, path, blocking: false,
          reason: `${code(field)} has fields the matrix would leave out, ${list(unknown)} (matrix policy: no field beyond ProviderDescription)` }));
      }
      return true;
    },
    text(path, value, optional = false) {
      const problem = optional && value === undefined ? null : textProblem(value);
      return problem === null || fail(path, problem);
    },
    oneOf(path, value, choices) {
      return choices.includes(value) || wrong(path, value, `one of ${list(choices)}`);
    },
    providerKey(path, value) {
      return isProviderKey(value) || wrong(path, value, "a provider key");
    },
    list(path, value, element, { optional = false, identity } = {}) {
      if (optional && value === undefined) return true;
      if (!Array.isArray(value)) return wrong(path, value, "a list");
      const seen = new Set();
      value.forEach((item, index) => {
        const at = [...path, String(index)];
        if (!element(at, item) || identity === undefined) return;
        const [key, where, what] = identity(item, at);
        if (seen.has(key)) fail(where, `repeats ${shown(key)} (matrix policy: each ${what} once)`);
        seen.add(key);
      });
      return true;
    },
  };
}

/** Checks the `ProviderDescription` type (provider-kit) and the matrix policy above; the capabilities go to the protocol parser. */
export function checkDescription(description, root) {
  const check = checker(root);
  if (!check.record([], description, DESCRIPTION_FIELDS)) return check.issues;
  const { harness, authentication } = description;
  check.providerKey(["providerKey"], description.providerKey);
  check.text(["displayName"], description.displayName);
  if (check.record(["harness"], harness, HARNESS_FIELDS)) {
    check.oneOf(["harness", "kind"], harness.kind, ["cli", "sdk"]);
    check.text(["harness", "command"], harness.command, true);
    check.text(["harness", "sdkPackage"], harness.sdkPackage, true);
    check.text(["harness", "installation"], harness.installation);
  }
  check.list(["platforms"], description.platforms, (path, platform) => check.oneOf(path, platform, ["darwin", "linux"]), {
    identity: (platform, path) => [platform, path, "platform"],
  });
  if (check.record(["authentication"], authentication, AUTHENTICATION_FIELDS)) {
    check.list(["authentication", "apiKey"], authentication.apiKey, (path, name) => check.text(path, name));
    check.list(["authentication", "harnessLogin"], authentication.harnessLogin, (path, login) =>
      check.record(path, login, ["flow", "label"])
        && [check.oneOf([...path, "flow"], login.flow, AGENT_AUTHENTICATION_FLOWS), check.text([...path, "label"], login.label)].every(Boolean), {
      identity: (login, path) => [login.flow, [...path, "flow"], "login flow"],
    });
    check.list(["authentication", "external"], authentication.external, (path, name) => check.text(path, name), { optional: true });
  }
  check.text(["recordedRelease"], description.recordedRelease);
  check.record(["capabilities"], description.capabilities);
  return check.issues;
}

/**
 * The protocol parser's verdict on the capability object, read once by the caller and passed here as that same
 * reference; the matrix renders capabilities only from the parser's result. Each issue names its field under `root`
 * and `base`.
 */
export function checkCapabilities(capabilities, root, base) {
  if (!isRecord(capabilities)) return { data: null, issues: [] };
  let result;
  try {
    result = safeParseAgentCapabilities(capabilities);
  } catch (error) {
    return { data: null, issues: [fieldIssue(root, base, `could not be read by the protocol parser: ${prose(error?.message ?? error)}`)] };
  }
  if (result.success) return { data: result.data, issues: [] };
  return {
    data: null,
    issues: result.issues.map(({ code: issueCode, path, message }) => {
      const segments = [...base, ...path.map(String)];
      const field = fieldName(root, segments);
      const blocking = issueCode !== "unrecognized_keys";
      return new Issue({
        key: blocking ? field : `${field}#unknown`, field, path: segments, blocking,
        reason: `${code(field)} ${blocking ? "breaks the capability contract" : "has unknown fields"}: ${prose(message.replace(/\.$/u, ""))}`,
      });
    }),
  };
}
