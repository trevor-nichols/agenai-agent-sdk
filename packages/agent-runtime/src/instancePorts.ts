// ------------------------------------------------------------------------------------------------
//                instancePorts.ts - Instance configuration and authentication state ports - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONTENT_REFERENCE_TEXT_FORMATS,
  parseAgentCapabilities,
  type AgentCapabilities,
  type AgentContentReferenceInputCapability,
  type AgentImageInputCapability,
  type AgentOperationInputCapability,
  type AgentProviderKey,
} from "@agen-ai/agent-protocol";

import type { AgentAuthenticationState, AgentInstanceAuthenticationStatePort } from "./authentication/types.js";
import { createAgentAuthenticationState } from "./authentication/validation.js";
import { throwAgentProviderContractError } from "./contractErrors.js";
import { throwIfAgentOperationAborted } from "./foundation.js";
import { validateAgentConfigurationCatalogForCapabilities } from "./interactionValidation.js";
import type { AgentInstanceConfigurationPort, AgentInstanceReadInput } from "./providerDriver.js";

// ------------------------------------------------------------------------------------------------
//                Lifetime-Bound Reads
// ------------------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readSignal(lifetime: AbortSignal, signal: unknown): AbortSignal {
  if (signal === undefined) return lifetime;
  if (!(signal instanceof AbortSignal)) throw new TypeError("Instance port signal must be an AbortSignal.");
  return AbortSignal.any([lifetime, signal]);
}

/**
 * Rejects when the instance is disposed or the caller aborts, even if the provider ignores its signal. The caller's
 * `onProviderSettled` observes the provider's own read: it runs once that read settles, or at once when none started.
 * An observer that throws or rejects is ignored; it never changes the read's outcome or escapes it.
 */
async function readWithin<Value>(
  lifetime: AbortSignal,
  input: Readonly<{ signal?: AbortSignal; onProviderSettled?: unknown }> | undefined,
  read: (signal: AbortSignal) => Value | Promise<Value>,
): Promise<Value> {
  const observer = input?.onProviderSettled;
  if (observer !== undefined && typeof observer !== "function") throw new TypeError("Instance port onProviderSettled must be a function.");
  let observed = false;
  const settled = () => {
    if (observed) return;
    observed = true;
    if (observer === undefined) return;
    void new Promise((resolve) => { resolve((observer as () => unknown)()); }).catch(() => undefined);
  };
  let signal: AbortSignal;
  try {
    signal = readSignal(lifetime, input?.signal);
    throwIfAgentOperationAborted(signal);
  } catch (error) {
    settled();
    throw error;
  }
  const providerResult = Promise.resolve().then(() => read(signal));
  void providerResult.then(settled, settled);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The agent operation was aborted.", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([providerResult, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    providerResult.catch(() => undefined);
  }
}

function portContractError(providerKey: AgentProviderKey, port: string): never {
  return throwAgentProviderContractError(
    providerKey,
    "capability_port_mismatch",
    `Provider ${providerKey} returned an invalid instance ${port} port.`,
  );
}

// ------------------------------------------------------------------------------------------------
//                Input Capability Narrowing
// ------------------------------------------------------------------------------------------------

function subset<Value>(candidate: readonly Value[], declared: readonly Value[]): boolean {
  return candidate.every((value) => declared.includes(value));
}

function imagesWithin(candidate: AgentImageInputCapability, declared: AgentImageInputCapability): boolean {
  if (candidate.kind === "unsupported") return true;
  return declared.kind === "supported"
    && subset(candidate.sourceKinds, declared.sourceKinds)
    && subset(candidate.mediaTypes, declared.mediaTypes)
    && candidate.maxImages <= declared.maxImages
    && candidate.maxBytesPerImage <= declared.maxBytesPerImage
    && candidate.maxTotalBytes <= declared.maxTotalBytes
    && candidate.maxWidthPixels <= declared.maxWidthPixels
    && candidate.maxHeightPixels <= declared.maxHeightPixels
    && candidate.maxPixelsPerImage <= declared.maxPixelsPerImage
    && (!candidate.supportsImageOnly || declared.supportsImageOnly);
}

function referencesWithin(
  candidate: AgentContentReferenceInputCapability,
  declared: AgentContentReferenceInputCapability,
): boolean {
  if (candidate.kind === "unsupported") return true;
  const strictness = (format: (typeof AGENT_CONTENT_REFERENCE_TEXT_FORMATS)[number]) =>
    AGENT_CONTENT_REFERENCE_TEXT_FORMATS.indexOf(format);
  return declared.kind === "supported"
    && candidate.maxReferences <= declared.maxReferences
    && (!candidate.arguments || declared.arguments)
    && strictness(candidate.textFormats.prompt) >= strictness(declared.textFormats.prompt)
    && strictness(candidate.textFormats.arguments) >= strictness(declared.textFormats.arguments);
}

export function isAgentOperationInputCapabilityWithin(
  candidate: AgentOperationInputCapability,
  declared: AgentOperationInputCapability,
): boolean {
  return imagesWithin(candidate.images, declared.images)
    && referencesWithin(candidate.contentReferences, declared.contentReferences);
}

// ------------------------------------------------------------------------------------------------
//                Port Validation
// ------------------------------------------------------------------------------------------------

export function validateAgentInstanceConfigurationPort(input: Readonly<{
  capabilities: AgentCapabilities;
  port: unknown;
  signal: AbortSignal;
}>): AgentInstanceConfigurationPort | undefined {
  const { capabilities, port } = input;
  const providerKey = capabilities.providerKey;
  if (port === undefined) return undefined;
  if (
    capabilities.configuration.kind === "managed"
    || !isRecord(port)
    || typeof port.listConfiguration !== "function"
    || (port.readInputCapability !== undefined && typeof port.readInputCapability !== "function")
  ) {
    return portContractError(providerKey, "configuration");
  }
  const listConfiguration = port.listConfiguration.bind(port) as AgentInstanceConfigurationPort["listConfiguration"];
  const readInputCapability = port.readInputCapability?.bind(port) as AgentInstanceConfigurationPort["readInputCapability"];
  return Object.freeze({
    listConfiguration: async (listInput?: AgentInstanceReadInput) => {
      const catalog = await readWithin(input.signal, listInput, (signal) => listConfiguration({ signal }));
      return validateAgentConfigurationCatalogForCapabilities(capabilities, catalog);
    },
    ...(readInputCapability === undefined ? {} : {
      readInputCapability: async (readInput: AgentInstanceReadInput = {}) => {
        const declared = capabilities.input;
        const candidate = await readWithin(input.signal, readInput, (signal) => readInputCapability({ signal, declared }));
        let narrowed: AgentOperationInputCapability;
        try {
          narrowed = parseAgentCapabilities({ ...capabilities, input: candidate }).input;
        } catch {
          return throwAgentProviderContractError(providerKey, "input_capability_mismatch",
            `Provider ${providerKey} reported an invalid input capability.`);
        }
        if (!isAgentOperationInputCapabilityWithin(narrowed, declared)) {
          return throwAgentProviderContractError(providerKey, "input_capability_mismatch",
            `Provider ${providerKey} reported input wider than its declared capability.`);
        }
        return narrowed;
      },
    }),
  });
}

export function validateAgentInstanceAuthenticationStatePort(input: Readonly<{
  providerKey: AgentProviderKey;
  port: unknown;
  signal: AbortSignal;
}>): AgentInstanceAuthenticationStatePort | undefined {
  const { providerKey, port } = input;
  if (port === undefined) return undefined;
  if (!isRecord(port) || typeof port.read !== "function") {
    return portContractError(providerKey, "authentication state");
  }
  const read = port.read.bind(port) as AgentInstanceAuthenticationStatePort["read"];
  return Object.freeze({
    read: async (readInput?: AgentInstanceReadInput) => {
      const candidate = await readWithin(input.signal, readInput, (signal) => read({ signal }));
      let state: AgentAuthenticationState;
      try {
        state = createAgentAuthenticationState(candidate);
      } catch {
        return throwAgentProviderContractError(providerKey, "invalid_inventory",
          `Provider ${providerKey} returned an invalid authentication state.`);
      }
      return state;
    },
  });
}
