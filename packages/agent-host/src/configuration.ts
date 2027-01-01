// ------------------------------------------------------------------------------------------------
//                configuration.ts - Session configuration from the instance catalog - Dependencies: protocol, runtime
// ------------------------------------------------------------------------------------------------

import {
  agentProtocolSerializedJsonBytes,
  parseAgentConfigurationRevisionId,
  safeParseAgentOutputSchema,
  safeParseAgentSessionConfigurationFor,
  type AgentConfigurationCatalog,
  type AgentConfigurationField,
  type AgentConfigurationValue,
  type AgentSessionConfiguration,
  type AgentStructuredOutputRequest,
} from "@agen-ai/agent-protocol";

import { hostError } from "./errors.js";
import { inspect } from "./inspection.js";
import type { NativeInstance } from "./native/index.js";

// ------------------------------------------------------------------------------------------------
//                Catalog Reads
// ------------------------------------------------------------------------------------------------

const MANAGED_CATALOG: AgentConfigurationCatalog = Object.freeze({ revision: 1, fields: Object.freeze([]) });

/**
 * Managed providers offer no fields; a selectable provider must publish its catalog before a session. An opening's own
 * read is its `preflight`, which keeps logins waiting like the opening itself.
 */
export async function readInstanceCatalog(instance: NativeInstance, kind: "preflight" | "read", caller?: AbortSignal)
  : Promise<AgentConfigurationCatalog> {
  if (instance.capabilities.configuration.kind === "managed") return MANAGED_CATALOG;
  if (!instance.publishesCatalog) {
    throw hostError("agent_host_configuration_unavailable",
      `Instance ${instance.instanceId} publishes no configuration catalog before a session.`);
  }
  return instance.readCatalog(kind, caller);
}

function currentValue(field: AgentConfigurationField): AgentConfigurationValue {
  switch (field.fieldKind) {
    case "single_select":
      return { fieldKind: "single_select", optionId: field.currentValue };
    case "boolean":
      return { fieldKind: "boolean", value: field.currentValue };
    case "bounded_integer":
      return { fieldKind: "bounded_integer", value: field.currentValue };
    case "bounded_text":
      return { fieldKind: "bounded_text", value: field.currentValue };
  }
}

// ------------------------------------------------------------------------------------------------
//                Session Configuration
// ------------------------------------------------------------------------------------------------

/** Snapshot the caller's request before any catalog or store read. The runtime rechecks it on create. */
export function sessionOutput(instance: NativeInstance, output: unknown): AgentStructuredOutputRequest | undefined {
  if (output === undefined) return undefined;
  const capability = instance.capabilities.turns.structuredOutput;
  if (capability.kind !== "supported" || capability.scope !== "session") {
    throw hostError("agent_host_configuration_invalid", `Instance ${instance.instanceId} does not accept session-scoped output.`);
  }
  const request = inspect(() => {
    if (output === null || typeof output !== "object") return undefined;
    const prototype: unknown = Object.getPrototypeOf(output);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const keys = Reflect.ownKeys(output);
    if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("schema")) return undefined;
    const kind = Object.getOwnPropertyDescriptor(output, "kind");
    const schema = Object.getOwnPropertyDescriptor(output, "schema");
    if (!kind?.enumerable || !("value" in kind) || kind.value !== "json_schema"
      || !schema?.enumerable || !("value" in schema)) return undefined;
    const parsed = safeParseAgentOutputSchema(schema.value, { maxOutputBytes: capability.maxOutputBytes });
    if (!parsed.success || agentProtocolSerializedJsonBytes(parsed.data) > capability.maxSchemaBytes) return undefined;
    return Object.freeze({ kind: "json_schema" as const, schema: parsed.data });
  }, undefined);
  if (request === undefined) throw hostError("agent_host_configuration_invalid", "The session output request is invalid or exceeds the provider's limits.");
  return request;
}

function refusedChoice(instance: NativeInstance, key: string) {
  return hostError("agent_host_configuration_invalid",
    `Configuration choice ${JSON.stringify(key)} is not offered by instance ${instance.instanceId}.`);
}

/**
 * Every field starts at the harness default; a choice must name an offered, mutable field and value. The choices are
 * checked together, so a dependent option is offered when the chosen controlling option lists it.
 */
export async function buildSessionConfiguration(
  instance: NativeInstance,
  choices: Readonly<Record<string, string | AgentConfigurationValue>> = {},
): Promise<AgentSessionConfiguration> {
  const revision = parseAgentConfigurationRevisionId(`configuration:${globalThis.crypto.randomUUID()}`);
  if (instance.capabilities.configuration.kind === "managed") {
    if (Object.keys(choices).length > 0) {
      throw hostError("agent_host_configuration_invalid",
        `Instance ${instance.instanceId} manages its own configuration.`);
    }
    return { kind: "managed", revision };
  }
  const ownChoices: readonly (readonly [string, unknown])[] = Object.entries(choices);
  const catalog = await readInstanceCatalog(instance, "preflight");
  const chosen = new Map<string, unknown>();
  for (const [key, choice] of ownChoices) {
    const field = catalog.fields.find((candidate) => candidate.key === key);
    if (field === undefined || !field.mutable || choice === undefined) throw refusedChoice(instance, key);
    chosen.set(key, typeof choice === "string" ? { fieldKind: "single_select", optionId: choice } : choice);
  }
  const configuration = {
    kind: "selected",
    revision,
    catalogRevision: catalog.revision,
    selections: catalog.fields.map((field) => ({
      key: field.key,
      fieldRevision: field.revision,
      value: chosen.has(field.key) ? chosen.get(field.key) : currentValue(field),
    })),
  };
  const parsed = safeParseAgentSessionConfigurationFor(catalog, configuration);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.issues;
  const [scope, index] = issue?.path ?? [];
  const key = scope === "selections" && typeof index === "number" ? configuration.selections[index]?.key : undefined;
  if (key === undefined) {
    throw hostError("agent_host_configuration_invalid",
      `The configuration for instance ${instance.instanceId} is not valid: ${issue?.message ?? "no issue reported"}`);
  }
  if (chosen.has(key)) throw refusedChoice(instance, key);
  const remedy = catalog.fields.find((field) => field.key === key)?.mutable === false
    ? "choose options that offer its fixed value"
    : "choose a value for it";
  throw hostError("agent_host_configuration_invalid",
    `Configuration field ${JSON.stringify(key)} keeps a value the chosen options do not offer on instance `
    + `${instance.instanceId}; ${remedy}.`);
}
