// ------------------------------------------------------------------------------------------------
//                acpLifecycle.ts - ACP initialize, authenticate and Grok session new/load
// ------------------------------------------------------------------------------------------------

import {
  ACP_PROTOCOL_VERSION,
  AcpRemoteError,
  type AcpClient,
  type AcpJsonValue,
  type AcpRequestOptions,
} from "@agen-ai/acp-transport";
import { createAcpStandardSessionOperations } from "@agen-ai/acp-transport/client";

import { controlledGrokBuildAttestation, openControlledGrokBuildSession, verifyGrokBuildAuth } from './controls/ownership.js';
import type { GrokBuildControlRuntime } from './controls/runtime.js';
import { GROK_BUILD_REQUEST_TIMEOUT_MS } from "./constants.js";
import {
  grokBuildModelList,
  grokBuildModelState,
  grokBuildOptionId,
  nextGrokBuildObservationSequence,
  type GrokBuildEffectiveSettings,
  type GrokBuildModel,
} from "./effectiveSettings.js";
import type { GrokBuildAuthMode } from "../authenticationRoute.js";
import type { GrokBuildAcpBoundary } from "./acpBoundary.js";
import { grokBuildConfigurationReport } from './sessionState.js';
import { grokBuildCredentialText, verifyGrokBuildCredentialPublication } from './credentials.js';
import { forkGrokBuildSession, GROK_BUILD_SESSION_ID_PATTERN } from './sessionBranch.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface GrokBuildAcpAttestation {
  readonly protocolVersion: typeof ACP_PROTOCOL_VERSION;
  readonly agentVersion?: string;
  readonly agentInfoVersion?: string;
  readonly loadSession: boolean;
  readonly closeSession: boolean;
  readonly imageInput: boolean;
  readonly authentication?: GrokBuildAcpAuthentication;
  /** Grok's own model, models and image prompts, read before any session exists. */
  readonly settings: Pick<GrokBuildEffectiveSettings, "currentModel" | "models" | "imageInput">;
  /** When the provider received this initialize, among everything Grok's processes report (`nextGrokBuildObservationSequence`). */
  readonly observationSequence: number;
}

interface GrokBuildAcpAuthentication {
  readonly id: string;
  readonly method: 'api_key' | 'external_command' | 'harness_login';
}
export interface GrokBuildAcpSession {
  readonly providerThreadId: string;
  readonly resumed: boolean;
  readonly attestation: GrokBuildAcpAttestation;
}

export interface InitializeGrokBuildAcpSessionInput {
  readonly client: AcpClient;
  readonly boundary: GrokBuildAcpBoundary;
  readonly control?: GrokBuildControlRuntime;
  readonly onInitialized?: () => void;
  readonly clientInfo: Readonly<{ name: string; version: string }>;
  readonly authMode: GrokBuildAuthMode;
  readonly workspaceRoot: string;
  readonly env: Readonly<Record<string, string>>;
  readonly providerThreadId: string | null;
  readonly branchSource?: import('@agen-ai/agent-protocol').AgentSessionBranchSource;
  readonly pluginDirs?: readonly string[];
  readonly onProviderThreadCreated?: (providerThreadId: string) => void;
  readonly signal?: AbortSignal;
  readonly requestTimeoutMs?: number;
}

export class GrokBuildAcpLifecycleError extends Error {
  constructor(readonly reasonCode: string) {
    super("Grok Build ACP lifecycle response is incompatible.");
    this.name = "GrokBuildAcpLifecycleError";
  }
}

export class GrokBuildAuthenticationProbeError extends Error {
  constructor(readonly status: "rejected" | "unknown", readonly version?: string,
    readonly method?: GrokBuildAcpAuthentication['method']) {
    super("Grok Build did not confirm authentication.");
    this.name = "GrokBuildAuthenticationProbeError";
  }
}

// ------------------------------------------------------------------------------------------------
//                Response Reading
// ------------------------------------------------------------------------------------------------

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

/**
 * Only the method of the bound credential source: `xai.api_key` for an API key, the one external auth
 * provider for a subscription. Grok's cached login or default method could bill another account.
 */
function authMethodFor(authMode: GrokBuildAuthMode, response: Readonly<Record<string, unknown>>): GrokBuildAcpAuthentication | undefined {
  const methods = (Array.isArray(response.authMethods) ? response.authMethods : []).map(record);
  if (authMode === "api_key") {
    return methods.some((method) => method.id === "xai.api_key") ? { id: "xai.api_key", method: "api_key" } : undefined;
  }
  const external = methods.flatMap((method) => (
    record(method._meta).external_provider === true && typeof method.id === "string" ? [method.id] : []
  ));
  if (authMode === "auth_provider") {
    return external.length === 1 ? { id: external[0]!, method: "external_command" } : undefined;
  }
  const preferred = record(response._meta).defaultAuthMethodId;
  if (typeof preferred === "string" && methods.some((method) => method.id === preferred
    && (preferred !== "grok.com" || external.includes(preferred)))) {
    return { id: preferred, method: external.includes(preferred) ? "external_command"
      : preferred === "xai.api_key" ? "api_key" : "harness_login" };
  }
  if (external.length === 1) return { id: external[0]!, method: "external_command" };
  return methods.some((method) => method.id === "cached_token") ? { id: "cached_token", method: "harness_login" } : undefined;
}

function readInitialize(value: AcpJsonValue, authMode: GrokBuildAuthMode, control?: GrokBuildControlRuntime): GrokBuildAcpAttestation {
  const observationSequence = nextGrokBuildObservationSequence();
  const response = record(value);
  if (response.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new GrokBuildAcpLifecycleError("grok_build_acp_protocol_version_unsupported");
  }
  const capabilities = record(response.agentCapabilities);
  const closeCapability = record(capabilities.sessionCapabilities).close;
  const meta = record(response._meta);
  const rawVersion = grokBuildOptionId(meta.agentVersion);
  const agentVersion = rawVersion && grokBuildCredentialText(rawVersion) === rawVersion ? rawVersion : undefined;
  const strict = control && controlledGrokBuildAttestation(control, response, authMode);
  const authentication = strict?.authentication ?? authMethodFor(authMode, response);
  const imageInput = record(capabilities.promptCapabilities).image === true;
  return Object.freeze({
    protocolVersion: ACP_PROTOCOL_VERSION,
    ...(strict?.agentInfoVersion && { agentInfoVersion: strict.agentInfoVersion }),
    ...(agentVersion === undefined ? {} : { agentVersion }),
    loadSession: capabilities.loadSession === true,
    closeSession: closeCapability !== null && typeof closeCapability === "object" && !Array.isArray(closeCapability),
    imageInput,
    ...(authentication === undefined ? {} : { authentication }),
    settings: Object.freeze({ ...grokBuildModelState(meta.modelState), imageInput }),
    observationSequence,
  });
}

function recordSessionResponse(boundary: GrokBuildAcpBoundary, value: AcpJsonValue) {
  const response = record(value);
  const options = grokBuildConfigurationReport(response.configOptions);
  boundary.recordModels(grokBuildModelList(response.models));
  const model = options.model ?? grokBuildOptionId(record(response.models).currentModelId);
  const mode = options.mode ?? grokBuildOptionId(record(response.modes).currentModeId);
  boundary.recordConfiguration(options, Array.isArray(response.configOptions));
  if (options.model === undefined && model !== undefined) boundary.recordConfiguration({ model }, false);
  if (options.mode === undefined && mode !== undefined) boundary.recordMode(mode);
}

// ------------------------------------------------------------------------------------------------
//                Lifecycle
// ------------------------------------------------------------------------------------------------

/** the provider advertises no client `fs` or `terminal`, so Grok runs its own tools. */
export async function initializeGrokBuildAcpConnection(
  input: Pick<InitializeGrokBuildAcpSessionInput, "client" | "clientInfo" | "authMode" | "requestTimeoutMs" | "signal" | "control" | "onInitialized">
    & { readonly authenticate: boolean | "if_available"; readonly interactiveTrust?: boolean;
      readonly recordModels?: (models: readonly GrokBuildModel[] | undefined) => void },
): Promise<GrokBuildAcpAttestation> {
  const { control } = input;
  const requestOptions = { timeoutMs: input.requestTimeoutMs ?? GROK_BUILD_REQUEST_TIMEOUT_MS, signal: input.signal,
    ...(control && { onBeforeWrite: () => control.check() }) };
  const standardOperations = createAcpStandardSessionOperations(input.client);
  const initialize = await standardOperations.initialize(
    {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: input.interactiveTrust ? { _meta: { 'x.ai/folderTrust': { interactive: true } } } : {},
      clientInfo: input.clientInfo,
      // Applications answer prompts, so Grok treats the provider as an interactive client and escalates instead of denying.
      _meta: { clientType: "extension" },
    },
    { ...requestOptions, onResponseReceived(response) {
      if (response.kind === 'result') input.recordModels?.(grokBuildModelList(record(record(response.result)._meta).modelState));
    } },
  );
  const attestation = readInitialize(initialize, input.authMode, control);
  input.onInitialized?.();
  const authentication = attestation.authentication;
  if (input.authenticate) {
    if (authentication === undefined && input.authenticate === true) {
      throw new GrokBuildAcpLifecycleError(input.authMode === "harness_login"
        ? "grok_build_login_required" : "grok_build_auth_method_unavailable");
    }
    if (authentication !== undefined) {
      try {
        const reply = await input.client.request("authenticate", { methodId: verifyGrokBuildCredentialPublication(authentication.id),
          ...(control && { _meta: { headless: true } }) }, requestOptions);
        if (control) {
          const result = record(reply);
          if (!reply || typeof reply !== 'object' || Array.isArray(reply)
            || (result.methodId !== undefined && result.methodId !== authentication.id)
            || (result.authenticated !== undefined && result.authenticated !== true)
            || (result.success !== undefined && result.success !== true) || 'error' in result) {
            throw new GrokBuildAcpLifecycleError("grok_build_auth_method_unavailable");
          }
          await verifyGrokBuildAuth(input.client, control, input.signal, input.requestTimeoutMs);
        }
      } catch (error) {
        if (input.authenticate === "if_available") {
          const rejected = error instanceof AcpRemoteError && error.code === -32000; // ACP Authentication required.
          throw new GrokBuildAuthenticationProbeError(rejected ? "rejected" : "unknown", attestation.agentVersion, authentication.method);
        }
        throw error;
      }
    }
  }
  return attestation;
}

export async function initializeGrokBuildAcpSession(
  input: InitializeGrokBuildAcpSessionInput,
): Promise<GrokBuildAcpSession> {
  verifyGrokBuildCredentialPublication(input.providerThreadId);
  const requestOptions: AcpRequestOptions = {
    timeoutMs: input.requestTimeoutMs ?? GROK_BUILD_REQUEST_TIMEOUT_MS, signal: input.signal,
    onResponseReceived(response) {
      if (response.kind === "result") recordSessionResponse(input.boundary, response.result);
    },
  };
  const standardOperations = createAcpStandardSessionOperations(input.client);
  const attestation = await initializeGrokBuildAcpConnection({ ...input, authenticate: true,
    interactiveTrust: input.control ? input.boundary.interactiveTrust === true : true,
    recordModels: input.boundary.recordModels });
  if (input.control) {
    const providerThreadId = await openControlledGrokBuildSession(input, input.control, value => recordSessionResponse(input.boundary, value));
    return Object.freeze({ providerThreadId, resumed: false, attestation });
  }
  const meta: Readonly<Record<string, AcpJsonValue>> = input.pluginDirs && input.pluginDirs.length > 0
    ? { _meta: { pluginDirs: [...input.pluginDirs] } }
    : {};

  const branch = input.branchSource;
  const providerThreadToLoad = branch === undefined ? input.providerThreadId : await (async () => {
    if (!attestation.loadSession) throw new GrokBuildAcpLifecycleError("grok_build_session_load_unsupported");
    if (!input.onProviderThreadCreated) throw new GrokBuildAcpLifecycleError("grok_build_provider_thread_observer_missing");
    const forked = await forkGrokBuildSession({
      client: input.client, source: branch, newCwd: input.workspaceRoot, env: input.env,
      options: { signal: input.signal, timeoutMs: requestOptions.timeoutMs },
    });
    input.onProviderThreadCreated(forked);
    return forked;
  })();

  if (providerThreadToLoad !== null) {
    if (!attestation.loadSession) throw new GrokBuildAcpLifecycleError("grok_build_session_load_unsupported");
    input.boundary.bindSession(providerThreadToLoad, "loading");
    await standardOperations.loadSession(
      { cwd: input.workspaceRoot, mcpServers: [], sessionId: providerThreadToLoad, ...meta },
      requestOptions,
    );
    input.boundary.markReady();
    return Object.freeze({ providerThreadId: providerThreadToLoad, resumed: true, attestation });
  }
  if (!input.onProviderThreadCreated) {
    throw new GrokBuildAcpLifecycleError("grok_build_provider_thread_observer_missing");
  }
  input.boundary.bindSession(null, "new");
  const result = await standardOperations.newSession({ cwd: input.workspaceRoot, mcpServers: [], ...meta }, requestOptions);
  const providerThreadId = record(result).sessionId;
  if (typeof providerThreadId !== "string" || !GROK_BUILD_SESSION_ID_PATTERN.test(providerThreadId)) {
    throw new GrokBuildAcpLifecycleError("grok_build_provider_thread_id_invalid");
  }
  verifyGrokBuildCredentialPublication(providerThreadId);
  input.boundary.bindSession(providerThreadId, "new");
  input.onProviderThreadCreated(providerThreadId);
  input.boundary.markReady();
  return Object.freeze({ providerThreadId, resumed: false, attestation });
}


export async function closeGrokBuildAcpSession(client: AcpClient, sessionId: string, options: AcpRequestOptions, strict = false): Promise<void> {
  const response = await client.request('session/close', { sessionId }, options);
  const { sessionId: returnedId, _meta } = record(response);
  if (strict && (!response || typeof response !== 'object' || Array.isArray(response)
    || (returnedId !== undefined && returnedId !== sessionId)
    || Object.keys(response).some(key => key !== 'sessionId' && key !== '_meta')
    || (record(_meta).sessionId !== undefined && record(_meta).sessionId !== sessionId)
    || (_meta !== undefined && (!_meta || typeof _meta !== 'object' || Array.isArray(_meta))))) {
    throw new GrokBuildAcpLifecycleError('grok_build_session_close_unconfirmed');
  }
  const outcome = record(_meta)['x.ai/closeOutcome'];
  // Standard ACP permits an empty acknowledgement. Grok reports why a resident session did or did not close.
  if (outcome !== undefined && outcome !== 'closed' && outcome !== 'notResident') {
    throw new GrokBuildAcpLifecycleError('grok_build_session_close_unconfirmed');
  }
}
