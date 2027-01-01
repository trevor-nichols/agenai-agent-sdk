// ------------------------------------------------------------------------------------------------
//                client.ts - Minimal Codex app-server JSON-RPC client
// ------------------------------------------------------------------------------------------------

import type { AgentProviderExecutionStartedObserver } from "@agen-ai/agent-runtime";

import { codexRecord, type CodexJsonObject, type CodexJsonValue } from "./protocol.js";
import { initializeCodexApiKey } from './authentication/apiKey.js';
import { codexAccountEvidence } from './verification/identity.js';
import { readVerifiedCodexDestination, verifyCodexNativeHome } from './verification/destination.js';
import { CodexAppServerConfigurationClient } from './client/configurationClient.js';
import { codexVersionFromInitializeResult } from './version.js';
import type {
  CodexAppServerRequestOptions,
  CodexAppsInstalledInput,
  CodexAppsReadInput,
  CodexMcpServerStatusInput,
  CodexPluginInstalledInput,
  CodexPluginReadInput,
  CodexSkillsListInput,
  CodexTurnSteerInput,
} from "./client/contracts.js";

export {
  CodexAppServerRequestError,
  type CodexAppServerClientOptions,
  type CodexAppServerRequestOptions,
  type CodexAppsInstalledInput,
  type CodexAppsReadInput,
  type CodexMcpServerStatusDetail,
  type CodexMcpServerStatusInput,
  type CodexPluginInstalledInput,
  type CodexPluginReadInput,
  type CodexSkillsListInput,
  type CodexTurnSteerInput,
} from "./client/contracts.js";
export type { CodexReplyDelivery } from './client/nativeRequests.js';

export type { CodexConfigurationReadInput } from './client/configurationClient.js';

// ------------------------------------------------------------------------------------------------
//                Client
// ------------------------------------------------------------------------------------------------

export class CodexAppServerClient extends CodexAppServerConfigurationClient {
  private initializedVersion?: string;

  get observedVersion(): string | undefined {
    return this.initializedVersion;
  }

  guardVerifiedAccountReads(accept: (result: CodexJsonValue) => boolean): void {
    const guard = this.options.transport.guardAccountReads;
    if (!guard) throw new Error('route_unverified');
    guard(accept);
  }

  assertVerifiedAuthentication(route: 'chatgpt' | 'api_key'): void {
    const assertCurrent = this.options.transport.assertAccountCurrent;
    if (!assertCurrent || (route === 'api_key') !== (this.verifiedOpeningConfig !== undefined)) {
      throw new Error('route_unverified');
    }
    assertCurrent();
  }

  async initialize(signal?: AbortSignal): Promise<CodexJsonValue> {
    // A handshake that fails sends no configuration read: the process goes on with the credentials known. Once
    // closing has begun no opening is created; the close that follows releases the process's held output.
    const abandon = () => { if (!this.closingBegun()) this.opening.abandon(!this.options.transport.failure?.() && !signal?.aborted); };
    let result: CodexJsonValue;
    try {
      result = await this.request(
        "initialize",
        {
          clientInfo: {
            name: this.options.clientName ?? "agen_ai_provider_codex",
            title: this.options.clientTitle ?? "AgenAI Agents SDK",
            version: this.options.clientVersion ?? "0.1.0",
          },
          capabilities: {
            experimentalApi: true,
            requiredHumanApproval: true,
          },
        },
        { signal },
      );
      this.initializedVersion = codexVersionFromInitializeResult(result);
      await this.notify("initialized", {});
    } catch (error) {
      abandon();
      throw error;
    }

    try {
      const { transport } = this.options;
      if (transport.verifyAuthority) await verifyCodexNativeHome(transport.configuration, codexRecord(result).codexHome, signal);
      if (transport.takeApiKey) await this.loginWithApiKey(signal);
    } catch (error) {
      abandon();
      try { await this.close(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'codex_api_key_login_cleanup_failed'); }
      throw error;
    }

    // The opening uses the verified post-login read if available and still requests native requirements.
    if (this.closingBegun()) throw new Error('Codex app-server client is closed.');
    await this.opening.open(signal);
    return result;
  }

  private async loginWithApiKey(signal?: AbortSignal): Promise<void> {
    const transport = this.options.transport;
    const verify = transport.verifyAuthority;
    const cwd = transport.configuration?.cwd;
    if (verify) {
      if (!cwd) throw new Error('codex_api_key_destination_unverified');
      await readVerifiedCodexDestination(this, cwd, signal);
      verify();
      transport.assertAccountCurrent?.();
      signal?.throwIfAborted();
    }
    const apiKey = transport.takeApiKey?.();
    if (apiKey === undefined) {
      if (verify) throw new Error('codex_api_key_unavailable');
      return;
    }
    await initializeCodexApiKey({ apiKey, signal, verified: verify !== undefined,
      login: (value, authSignal) => this.request('account/login/start', { type: 'apiKey', apiKey: value }, { signal: authSignal }),
      read: (authSignal) => this.readMessage(authSignal),
      restore: (messages) => this.restoreMessages(messages),
    });
    if (verify && cwd) {
      await this.readAccount({ signal });
      const configuration = await readVerifiedCodexDestination(this, cwd, signal);
      verify();
      signal?.throwIfAborted();
      transport.finishVerifiedLogin?.();
      this.verifiedOpeningConfig = configuration;
    }
  }

  listModelProviders(signal?: AbortSignal): Promise<CodexJsonValue> {
    return this.request('modelProvider/list', {}, { signal });
  }

  // ----------------------------------------------------------------------------------------------
  //                Threads and turns
  // ----------------------------------------------------------------------------------------------

  async startThread(params: CodexJsonObject, signal?: AbortSignal, onAdmitted?: () => void, waiters?: CodexAppServerRequestOptions["waiters"]): Promise<CodexJsonValue> {
    return this.request("thread/start", params, { signal, waiters, ...(onAdmitted === undefined ? {} : { onAdmitted }) });
  }

  async resumeThread(params: CodexJsonObject, signal?: AbortSignal, onAdmitted?: () => void, waiters?: CodexAppServerRequestOptions["waiters"]): Promise<CodexJsonValue> {
    return this.request("thread/resume", params, { signal, waiters, ...(onAdmitted === undefined ? {} : { onAdmitted }) });
  }

  async readThread(input: {
    readonly threadId: string;
    readonly includeTurns?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<CodexJsonValue> {
    const { threadId, includeTurns = true, signal } = input;
    const params = { threadId, includeTurns };
    const watch = this.selectionWatch;
    if (includeTurns || !watch || !signal) return this.request('thread/read', params, { signal });
    // Both optional turn evidence and compaction read live metadata. Bind the read at
    // actual dispatch and retire that exact observation on success, failure or cancellation.
    let release: (() => void) | undefined;
    try {
      return await this.request('thread/read', params, {
        signal, selectionProbe: true, onAdmitted: (id) => { release = watch.beginRead(id, signal); },
      });
    } finally {
      release?.();
    }
  }

  async forkThread(
    params: CodexJsonObject & { readonly threadId: string; readonly lastTurnId: string; readonly cwd: string },
    signal?: AbortSignal,
    onAdmitted?: () => void,
    waiters?: CodexAppServerRequestOptions["waiters"],
  ): Promise<CodexJsonValue> {
    return this.request("thread/fork", params, { signal, waiters, ...(onAdmitted === undefined ? {} : { onAdmitted }) });
  }

  async listCollaborationModes(signal?: AbortSignal): Promise<CodexJsonValue> {
    return this.request("collaborationMode/list", {}, { signal });
  }

  async startTurn(params: CodexJsonObject, options: CodexAppServerRequestOptions = {}): Promise<CodexJsonValue> {
    return this.request("turn/start", params, options);
  }

  async steerTurn(input: CodexTurnSteerInput): Promise<CodexJsonValue> {
    return this.request("turn/steer", {
      threadId: input.threadId, input: input.input, expectedTurnId: input.expectedTurnId,
      ...(input.clientUserMessageId === undefined ? {} : { clientUserMessageId: input.clientUserMessageId }),
    }, input);
  }

  /** Codex acknowledges once the update is queued for the thread's later turns. */
  async updateThreadSettings(params: CodexJsonObject & { readonly threadId: string }, options: CodexAppServerRequestOptions = {}): Promise<CodexJsonValue> {
    return this.request("thread/settings/update", params, options);
  }

  async interruptTurn(input: Pick<CodexAppServerRequestOptions, "waiters"> & {
    readonly threadId: string;
    readonly turnId: string;
    readonly signal?: AbortSignal;
    readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
    readonly onReceiptDeferred?: () => void;
    readonly onDeferredRefusal?: () => void;
    /** The close's own interrupt, which its seal admits. */
    readonly beforeSeal?: boolean;
    /** Once sent, the signal no longer withdraws it: Codex's answer settles it. */
    readonly keepOnceSent?: boolean;
  }): Promise<void> {
    await this.request("turn/interrupt", { threadId: input.threadId, turnId: input.turnId },
      {
        signal: input.signal,
        waiters: input.waiters,
        onProviderExecutionStarted: input.onProviderExecutionStarted,
        onReceiptDeferred: input.onReceiptDeferred,
        onDeferredRefusal: input.onDeferredRefusal,
        ...(input.beforeSeal ? { beforeSeal: true } : {}),
        ...(input.keepOnceSent ? { keepOnceSent: true } : {}),
      });
  }

  async startThreadCompaction(input: Pick<CodexAppServerRequestOptions, "waiters"> & {
    readonly threadId: string;
    readonly signal?: AbortSignal;
    readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
    readonly onAdmitted?: () => void;
  }): Promise<CodexJsonValue> {
    return this.request("thread/compact/start", { threadId: input.threadId },
      { signal: input.signal, waiters: input.waiters, onProviderExecutionStarted: input.onProviderExecutionStarted, ...(input.onAdmitted ? { onAdmitted: input.onAdmitted } : {}) });
  }

  // ----------------------------------------------------------------------------------------------
  //                Account and configuration
  // ----------------------------------------------------------------------------------------------

  async readAccount(
    input: { readonly refreshToken?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<CodexJsonValue> {
    const account = await this.request("account/read", { refreshToken: input.refreshToken ?? false }, { signal: input.signal });
    // This route must remain unambiguous after login, including on readiness and account probes
    // that otherwise summarize away the native user and workspace fields.
    const { transport } = this.options;
    if (transport.verifyAuthority && transport.takeApiKey) {
      try { codexAccountEvidence(account, 'api_key'); }
      catch { throw new Error('codex_api_key_unconfirmed'); }
      transport.assertAccountCurrent?.();
    }
    return account;
  }

  async startChatGptDeviceCodeLogin(input: Pick<CodexAppServerRequestOptions, "signal" | "waiters"> = {}): Promise<CodexJsonValue> {
    return this.request("account/login/start", { type: "chatgptDeviceCode" }, input);
  }

  async startChatGptBrowserLogin(input: Pick<CodexAppServerRequestOptions, "signal" | "waiters"> = {}): Promise<CodexJsonValue> {
    return this.request("account/login/start", { type: "chatgpt" }, input);
  }

  async logoutAccount(input: Pick<CodexAppServerRequestOptions, "waiters" | "signal" | "keepOnceSent" | "onSettledDuringWait"> = {}): Promise<CodexJsonValue> {
    return this.request("account/logout", undefined, input);
  }

  async readAccountRateLimits(signal: AbortSignal): Promise<CodexJsonValue> {
    return this.request("account/rateLimits/read", undefined, { signal });
  }

  async cancelAccountLogin(input: Pick<CodexAppServerRequestOptions, "waiters" | "signal" | "keepOnceSent" | "onSettledAfterWait" | "onSettledDuringWait"> & { readonly loginId: string }): Promise<CodexJsonValue> {
    const { loginId, ...options } = input;
    return this.request("account/login/cancel", { loginId }, options);
  }

  // ----------------------------------------------------------------------------------------------
  //                Environment: skills, plugins, apps, MCP servers and hooks
  // ----------------------------------------------------------------------------------------------

  async listSkills(input: CodexSkillsListInput): Promise<CodexJsonValue> {
    return this.request("skills/list", {
      cwds: input.cwds,
      ...(input.forceReload === undefined ? {} : { forceReload: input.forceReload }),
    }, { signal: input.signal, onProviderExecutionStarted: input.onProviderExecutionStarted });
  }

  async setSkillExtraRoots(input: {
    readonly extraRoots: readonly string[];
    readonly signal: AbortSignal;
    readonly onProviderExecutionStarted: AgentProviderExecutionStartedObserver;
  }): Promise<CodexJsonValue> {
    return this.request('skills/extraRoots/set', { extraRoots: input.extraRoots }, {
      signal: input.signal,
      onProviderExecutionStarted: input.onProviderExecutionStarted,
    });
  }

  async listInstalledPlugins(input: CodexPluginInstalledInput = {}): Promise<CodexJsonValue> {
    return this.request("plugin/installed", {
      ...(input.cwds === undefined ? {} : { cwds: input.cwds }),
      ...(input.installSuggestionPluginNames === undefined
        ? {}
        : { installSuggestionPluginNames: input.installSuggestionPluginNames }),
    }, { signal: input.signal });
  }

  async readPlugin(input: CodexPluginReadInput): Promise<CodexJsonValue> {
    return this.request("plugin/read", {
      pluginName: input.pluginName,
      ...(input.marketplacePath === undefined ? {} : { marketplacePath: input.marketplacePath }),
      ...(input.remoteMarketplaceName === undefined ? {} : { remoteMarketplaceName: input.remoteMarketplaceName }),
    }, { signal: input.signal });
  }

  async installPlugin(input: {
    readonly marketplacePath: string;
    readonly pluginName: string;
    readonly installAttemptId: string;
    readonly signal: AbortSignal;
    readonly onProviderExecutionStarted: AgentProviderExecutionStartedObserver;
  }): Promise<CodexJsonValue> {
    return this.request('plugin/install', {
      marketplacePath: input.marketplacePath,
      pluginName: input.pluginName,
      installAttemptId: input.installAttemptId,
    }, { signal: input.signal, onProviderExecutionStarted: input.onProviderExecutionStarted });
  }

  async uninstallPlugin(input: {
    readonly pluginId: string;
    readonly signal: AbortSignal;
    readonly onProviderExecutionStarted: AgentProviderExecutionStartedObserver;
  }): Promise<CodexJsonValue> {
    return this.request('plugin/uninstall', { pluginId: input.pluginId }, {
      signal: input.signal, onProviderExecutionStarted: input.onProviderExecutionStarted,
    });
  }

  async listInstalledApps(input: CodexAppsInstalledInput = {}): Promise<CodexJsonValue> {
    return this.request("app/installed", {
      ...(input.forceRefresh === undefined ? {} : { forceRefresh: input.forceRefresh }),
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    }, { signal: input.signal });
  }

  async readApps(input: CodexAppsReadInput): Promise<CodexJsonValue> {
    return this.request("app/read", {
      appIds: input.appIds,
      ...(input.includeTools === undefined ? {} : { includeTools: input.includeTools }),
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    }, { signal: input.signal });
  }

  async listMcpServerStatus(input: CodexMcpServerStatusInput = {}): Promise<CodexJsonValue> {
    return this.request("mcpServerStatus/list", {
      detail: input.detail === undefined ? "toolsAndAuthOnly" : input.detail,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    }, { signal: input.signal });
  }

  async listHooks(input: { readonly cwds: readonly string[]; readonly signal?: AbortSignal }): Promise<CodexJsonValue> {
    return this.request("hooks/list", { cwds: input.cwds }, { signal: input.signal });
  }
}
