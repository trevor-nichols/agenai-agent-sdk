// ------------------------------------------------------------------------------------------------
//                options.ts - Cursor SDK ports and native session options
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';
import type { AgentOptions, LocalAgentOptions, LocalAgentStore, McpServerConfig, ModelSelection, Run, SDKAgent, SDKUserMessage, SendOptions, SettingSource } from '@cursor/sdk';
import type { ProviderDiagnostic, ProviderDisplayPolicy, ProviderLimits } from '@agen-ai/provider-kit';
import type { CursorControlModel, CursorControlSelection } from '../controlTypes.js';
import type { createCursorControlRequests } from './controlRequests.js';
import { cursorKeyEnvironment, type CursorKeyEnvironment } from './apiKeys.js';
import { awaitCursorApplication } from './rejections.js';
import { CURSOR_CONFIGURATION_FIELDS, CURSOR_DEFAULT_OPTION, CURSOR_DEFAULT_SETTING_SOURCES } from '../index.js';

export type CursorSettingSource = SettingSource;
export type CursorMcpServerConfig = McpServerConfig;
export type CursorLocalAgentStore = LocalAgentStore;
export type CursorProviderDiagnostic = ProviderDiagnostic & { readonly fieldPath?: string };
export type CursorRun = Pick<Run, 'stream' | 'wait' | 'cancel' | 'steer'>
  & Partial<Pick<Run, 'usage' | 'supports' | 'id' | 'agentId' | 'requestId' | 'model'>>;
export type CursorAgent = Pick<SDKAgent, 'agentId' | 'model' | 'close' | typeof Symbol.asyncDispose> & {
  readonly send: (message: string | SDKUserMessage, options?: SendOptions) => Promise<CursorRun>;
  readonly summarize?: () => Promise<CursorRun>;
  readonly reload?: SDKAgent['reload'];
};
type Native = typeof import('@cursor/sdk');
export interface CursorSdkModule {
  readonly Agent: {
    readonly create: (options: AgentOptions) => Promise<CursorAgent>;
    readonly listRuns?: Native['Agent']['listRuns'];
    readonly archive?: Native['Agent']['archive'];
    readonly unarchive?: Native['Agent']['unarchive'];
    readonly delete?: Native['Agent']['delete'];
    readonly resume?: (agentId: string, options?: Partial<AgentOptions>) => Promise<CursorAgent>;
  };
  readonly Cursor: {
    readonly auth?: Native['Cursor']['auth'];
    readonly models: Native['Cursor']['models'];
  };
  readonly getDefaultSdkAuthPath?: Native['getDefaultSdkAuthPath'];
  readonly version?: string;
  readonly RUN_LIMIT_REACHED_CODE?: string;
}

export interface CursorProviderOptions {
  /**
   * Defaults to ambient discovery. 'declared-only' skips adapter credential-file reads
   * and learned browser login values. The SDK still owns its login and native settings.
   * Unseen values in arbitrary output cannot be masked by the adapter.
   */
  readonly credentialDiscovery?: 'ambient' | 'declared-only';
  readonly credentials?: Readonly<{ apiKey: string }> | 'harness-login';
  readonly loginKeyName?: string;
  readonly settingSources?: readonly CursorSettingSource[];
  readonly mcpServers?: Readonly<Record<string, CursorMcpServerConfig>>;
  readonly agentStore?: CursorLocalAgentStore;
  readonly onMcpAuthRequest?: LocalAgentOptions['onMcpAuthRequest'];
  readonly sdk?: () => Promise<CursorSdkModule>;
  readonly displayPolicy?: ProviderDisplayPolicy;
  /** Additional exact credential values in caller-supplied native MCP configuration. */
  readonly extraSecretValues?: readonly string[];
  readonly onDiagnostic?: (diagnostic: CursorProviderDiagnostic) => void;
  /**
   * `closeTimeoutMs` and `disposeTimeoutMs` (default 30,000 each) bound how long a session's `close` and
   * the instance's `dispose` may take before they return `{ cleanup: 'owed' }`, owing what goes on past
   * them; each is a whole number of milliseconds up to 2,147,483,647.
   */
  readonly limits?: ProviderLimits & Readonly<{ maximumQueuedBytes?: number; maximumQueuedItems?: number;
    closeTimeoutMs?: number; disposeTimeoutMs?: number }>;
}

const instanceConfiguration = z.strictObject({});
export function parseCursorConfiguration(input: unknown): Record<string, never> {
  return instanceConfiguration.parse(input ?? {});
}

// `inheritedApiKey` is the environment key Cursor would use, `inheritedSource` its variable, and
// `inheritedKeys` every environment value Cursor can resolve as its key.
export type CursorCredentialRoute = Readonly<{
  inheritedApiKey: string | undefined; inheritedSource?: string; inheritedKeys?: readonly string[]; keyEnvironment?: CursorKeyEnvironment;
}> & (
  | Readonly<{ kind: 'api_key_option'; apiKey: string }>
  | Readonly<{ kind: 'environment'; apiKey: string }>
  | Readonly<{ kind: 'stored_login' }>
);

// Before the SDK's release is known, the route reads CURSOR_API_KEY exactly, as every release does.
export function credentialRoute(options: CursorProviderOptions,
  environment: CursorKeyEnvironment = cursorKeyEnvironment('exact')): CursorCredentialRoute {
  const { selected } = environment;
  const inherited = { inheritedApiKey: selected?.value, inheritedKeys: environment.values, keyEnvironment: environment,
    ...(selected ? { inheritedSource: selected.name } : {}) };
  if (options.credentials && options.credentials !== 'harness-login') {
    return { kind: 'api_key_option', apiKey: options.credentials.apiKey, ...inherited };
  }
  return selected === undefined ? { kind: 'stored_login', ...inherited } : { kind: 'environment', apiKey: selected.value, ...inherited };
}

export function credentialOptions(route: CursorCredentialRoute): { apiKey?: string } {
  return route.kind === 'api_key_option' ? { apiKey: route.apiKey } : {};
}

export function cursorModel(selections: ReadonlyMap<string, string>, approved?: CursorControlModel): ModelSelection {
  // The host sorts selectors by key. Keep the approved native order and the distinction between [] and omission.
  if (approved) return {
    id: approved.id,
    ...(approved.params !== undefined && { params: approved.params.map(({ id, value }) => ({ id, value })) }),
    ...(approved.maxMode !== undefined && { maxMode: approved.maxMode }),
  };
  const model = selections.get(CURSOR_CONFIGURATION_FIELDS.model) ?? CURSOR_DEFAULT_OPTION;
  const prefix = CURSOR_CONFIGURATION_FIELDS.parameterPrefix;
  const params = [...selections].flatMap(([key, value]) => key.startsWith(prefix) && value !== CURSOR_DEFAULT_OPTION
    ? [{ id: key.slice(prefix.length), value }]
    : []);
  return { id: model === CURSOR_DEFAULT_OPTION ? 'auto' : model,
    ...(params.length ? { params } : {}) };
}

export function cursorAgentOptions(input: {
  route: CursorCredentialRoute;
  options: CursorProviderOptions;
  cwd: string;
  selections: ReadonlyMap<string, string>;
  controls?: {
    readonly selection: CursorControlSelection;
    readonly cursorTeamId?: number;
    readonly localRequests: ReturnType<typeof createCursorControlRequests>['local'];
    readonly mcpApprovalGuard: () => (() => boolean) | undefined;
  };
  onConnectionStateChange: (value: unknown) => void;
  onMcpAuthFailure: () => void;
}): AgentOptions {
  const { route, options, cwd, selections } = input;
  const selection = input.controls?.selection;
  const mcpAuth = options.onMcpAuthRequest;
  const review = selections.get(CURSOR_CONFIGURATION_FIELDS.autoReview);
  return {
    ...credentialOptions(route),
    model: cursorModel(selections, selection?.model),
    ...(input.controls?.cursorTeamId !== undefined && { teamId: input.controls.cursorTeamId }),
    ...(selection?.tools !== undefined && { tools: [...selection.tools] }),
    ...(selection?.disallowedTools !== undefined && { disallowedTools: [...selection.disallowedTools] }),
    ...(options.mcpServers && Object.keys(options.mcpServers).length ? { mcpServers: { ...options.mcpServers } } : {}),
    local: {
      cwd,
      settingSources: [...(selection?.settingSources ?? options.settingSources ?? CURSOR_DEFAULT_SETTING_SOURCES)],
      ...(selection?.sandboxEnabled !== undefined && { sandboxOptions: { enabled: selection.sandboxEnabled } }),
      ...(selection?.enableAgentRetries !== undefined && { enableAgentRetries: selection.enableAgentRetries }),
      onConnectionStateChange: input.onConnectionStateChange,
      ...input.controls?.localRequests,
      ...(review === 'enabled' || review === 'disabled' ? { autoReview: review === 'enabled' } : {}),
      ...(options.agentStore ? { store: options.agentStore } : {}),
      ...(mcpAuth ? { async onMcpAuthRequest({ serverName, toolCallId }) {
        const approve = input.controls?.mcpApprovalGuard();
        const result = await awaitCursorApplication(() => mcpAuth({ serverName, toolCallId }), input.onMcpAuthFailure);
        const decision = result.kind === 'returned' ? result.value : undefined;
        const { controls } = input;
        if (!controls || !decision) return decision;
        // A pending host callback may outlive consent. Cursor rejects an unanswered request.
        // Return a detached decision so later caller mutation cannot turn a rejection into approval.
        if (decision.kind === 'rejected') return { kind: 'rejected', reason: decision.reason };
        return decision.kind === 'approved' && approve?.() ? { kind: 'approved' } : undefined;
      } } : {}),
    },
  };
}
