// ------------------------------------------------------------------------------------------------
//                materializationTypes.ts - What one provider session's OpenCode connection offers its work - Dependencies: teardown, eventRouter
// ------------------------------------------------------------------------------------------------

import type { ProviderSessionIdentity } from '@agen-ai/provider-kit';

import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import type { OpenCodeDescendant, OpenCodeEventRouter } from './eventRouter.js';
import type { OpenCodeTokenUsage } from './events/usage.js';
import type { OpenCodeCallerLeave, OpenCodeOutcome, OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeRawText } from './raw.js';
import type { OpenCodeReplyReceipt } from './requests/delivery.js';
import type { OpenCodeRequestReply } from './requests/types.js';
import type { OpenCodeSessionTarget } from './sessionBinding.js';
import type { OpenCodeExecutionSettled, OpenCodeInboxObligations, OpenCodeTeardown } from './teardown.js';
import type { OpenCodeHttpClient } from './transport/client.js';

/** An optional resume check a binding may add: what it writes into OpenCode's session metadata, and how it refuses. */
export interface OpenCodeSessionMarker {
  readonly write: (input: ProviderSessionIdentity) => Readonly<Record<string, unknown>>;
  /** Throws or rejects to refuse a session whose metadata it does not accept. */
  readonly check: (sessionMetadata: unknown, input: ProviderSessionIdentity) => unknown;
}

export interface OpenCodeMaterialization {
  readonly revision: string;
  readonly nativeSessionId: string;
  readonly workspace: string;
  readonly client: OpenCodeHttpClient;
  /** The provider spawned this server; stopping it ends everything OpenCode was doing. */
  readonly owned: boolean;
  /** Every prompt, steer and compaction OpenCode accepts is registered here; teardown holds it until OpenCode settles it. */
  readonly inbox: OpenCodeInboxObligations;
  readonly interrupt: OpenCodeTeardown['interrupt'];
  readonly activeSessions: OpenCodeTeardown['activeSessions'];
  readonly version: string | undefined;
  readonly usage: OpenCodeTokenUsage;
  readonly router: OpenCodeEventRouter;
  /** OpenCode's catalogs as last read: at opening, then by each turn for the next. */
  readonly effective: () => OpenCodeEffectiveSettings;
  readonly refreshSettings: (signal?: AbortSignal) => Promise<OpenCodeEffectiveSettings>;
  readonly mcpServers: () => readonly OpenCodeRawText[];
  readonly refreshMcpServers: (signal?: AbortSignal) => Promise<void>;
  /** OpenCode's saved accounts read again, as each turn begins: output waits for the read, bounded, and a failed one never fails the turn. */
  readonly refreshSavedAccounts: () => Promise<void>;
  readonly attach: OpenCodeEventRouter['attach'];
  /** `admit` is checked as the answer is sent, after any writer before it on the same request; `owner` owns the reply. */
  readonly reply: (input: Readonly<{ kind: 'permission' | 'question'; sessionId: string; nativeId: string }>, reply: OpenCodeRequestReply,
    admit: (() => void) | undefined, owner: OpenCodeWriteOwner) => Promise<OpenCodeReplyReceipt>;
  /** A subagent session OpenCode already held or reported, which this provider session did not see created. */
  readonly descendant: (sessionId: string) => OpenCodeDescendant | undefined;
  readonly assertAlive: () => void;
  /** Whether its server is gone: exited, failed, or failing within the wait an exiting OpenCode needs, after a request it left unanswered. */
  readonly lost: () => Promise<boolean>;
  /** Settles once its server's exit is observed, or an attached connection was released. */
  readonly ended: Promise<unknown>;
  /** Keeps its server for `work` (a receipt OpenCode has yet to answer): the instance's disposal stops it only once `work` settled. */
  readonly keep: (work: Promise<unknown>) => void;
}

export interface OpenCodeMaterializationRuntime {
  readonly current: () => OpenCodeMaterialization | undefined;
  readonly onExecutionSettled: (listener: OpenCodeExecutionSettled) => void;
  readonly ensureStarted: (input: OpenCodeSessionTarget & { readonly signal?: AbortSignal }) => Promise<OpenCodeMaterialization>;
  /**
   * Settles every connection this runtime opened and has not released (the current one and failed ones): see
   * `OpenCodeTeardown.settle`. Rejects, keeping them, until OpenCode confirmed; the next turn starts OpenCode again.
   * With `revision`, the current connection is stopped only if it is that one: work that used an earlier connection
   * never stops a later one. `signal` (a close's deadline) decides only what is still sent, as `OpenCodeTeardown.settle` describes.
   */
  readonly stopCurrent: (revision: string | undefined, signal: AbortSignal | undefined, owner: OpenCodeWriteOwner) => Promise<void>;
  /** As `stopCurrent`, and no server starts again. */
  readonly dispose: (signal: AbortSignal | undefined, owner: OpenCodeWriteOwner) => Promise<void>;
  /** The writes every server it started sent that are still owed (`client.ts`): what a cleanup of its own waits for. */
  readonly owed: OpenCodeHttpClient['owed'];
  /** The cleanup work joined by close and disposal, including writes dispatched after either returns. */
  readonly cleanupWrites: OpenCodeWriteOwner;
  /**
   * A public cleanup observes its own writes and has its own pass over the inbox obligations. `signal` (its deadline) ends
   * only the pass; the observation ends with cleanup's receipt, or with `depart` as its caller leaves first, owed
   * `outcome` once for every cleanup write settling after (09:37).
   */
  readonly observeCleanup: (signal: AbortSignal, outcome?: OpenCodeOutcome) => OpenCodeCallerLeave;
  /** A spawned server's session tree is the provider's alone; an attached server serves other clients too. */
  readonly server: 'spawned' | 'attached';
}
