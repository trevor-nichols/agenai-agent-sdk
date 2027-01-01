// ------------------------------------------------------------------------------------------------
//                admission.ts - A single logical session's approval and native connection checks
// ------------------------------------------------------------------------------------------------

import type { AgentConfigurationCatalog, AgentSessionConfiguration } from '@agen-ai/agent-protocol';

import { readControlSnapshot } from '../controls/discovery.js';
import { needsThreadFeatures, verifyThreadFeatures } from '../controls/featureReadback.js';
import { matchesControlThread, matchesControlWorkspace, observeOpeningApproval } from '../controls/opening.js';
import { matchesControlSettings } from '../controls/observation.js';
import type { CodexControlBinding, CodexControlRuntime } from '../controls/runtime.js';
import { readCodexCallback } from '../applicationCallbacks.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import type { CodexAppServerClient } from '../client.js';
import { codexSessionSelections, codexSelectionChosen } from '../configurationCatalog.js';
import { codexRecord, type CodexJsonObject, type CodexJsonValue } from '../protocol.js';
import { codexAccountEvidence } from './identity.js';
import { verifiedCatalogOffers } from './catalog.js';
import { observeVerifiedCodex, type CodexVerificationPrivacy, type CodexVerificationSource } from './comparison.js';
import type { CodexAccountBinding, CodexApproval, CodexApprovalScope, VerifiedCodexProviderOptions } from './types.js';

export interface CodexApprovalSnapshot {
  readonly workingDirectory: string;
  readonly generation: string;
  readonly identity: string;
  readonly signature: string;
  readonly catalog: AgentConfigurationCatalog;
  readonly effective: CodexEffectiveSettings;
  readonly privacy: CodexVerificationPrivacy;
}

interface SessionAuthority {
  readonly scope: CodexApprovalScope;
  readonly source: CodexVerificationSource;
  readonly home: string;
  readonly readApproval: VerifiedCodexProviderOptions['readApproval'];
  readonly take: (binding: CodexAccountBinding) => CodexApprovalSnapshot | undefined;
  readonly assertGeneration: (generation: string) => void;
  readonly now: () => Date;
}

export interface CodexSessionVerification {
  readonly controls?: CodexControlRuntime;
  readonly effectiveSettings: () => CodexEffectiveSettings;
  readonly assertSelection: (configuration: AgentSessionConfiguration) => void;
  readonly verify: (client: CodexAppServerClient, signal: AbortSignal, params?: CodexJsonObject) => Promise<void>;
  readonly assertCurrent: () => void;
  readonly protects: (value: unknown) => boolean;
  readonly protectsAccount: (value: string) => boolean;
  readonly canSend: () => boolean;
  readonly admissionAtCompletion: () => 'checked_before_send' | 'invalidated';
  readonly invalidate: () => void;
}

function refuse(): never {
  throw new Error('codex_verification_refused');
}

/** Read accessors once. No callback exception or returned promise may escape as native or application data. */
function readChoice({ readApproval, scope }: SessionAuthority): CodexApproval {
  const value = readCodexCallback(() => readApproval(scope),
    (entry): entry is CodexApproval => !!entry && typeof entry === 'object');
  if (!value) refuse();
  try {
    const { binding, model, reasoningEffort, expiresAtMs } = value;
    if (!binding || typeof binding !== 'object' || typeof model !== 'string' || typeof reasoningEffort !== 'string'
      || !Number.isSafeInteger(expiresAtMs)) refuse();
    return { binding, model, reasoningEffort, expiresAtMs };
  } catch {
    return refuse();
  }
}

function checkProposal(params: CodexJsonObject, approval: CodexApproval, cwd: string): void {
  const { model, reasoningEffort } = approval;
  if (params.cwd !== cwd || params.model !== model || params.effort !== reasoningEffort) refuse();
  if (params.collaborationMode !== undefined) {
    const { mode, settings } = codexRecord(params.collaborationMode);
    const selected = codexRecord(settings);
    if ((mode !== 'plan' && mode !== 'default') || selected.model !== model || selected.reasoning_effort !== reasoningEffort) refuse();
  }
}

/** A partial update can disprove the snapshot, but cannot establish a pair by itself. */
function contradictsCompaction(settings: CodexJsonObject, approval: CodexApproval): boolean {
  const nested = codexRecord(codexRecord(settings.collaborationMode).settings);
  const { model, reasoningEffort } = approval;
  return (settings.model !== undefined && settings.model !== model)
    || (settings.reasoningEffort !== undefined && settings.reasoningEffort !== reasoningEffort)
    || (settings.effort !== undefined && settings.effort !== reasoningEffort)
    || (nested.model !== undefined && nested.model !== model)
    || (nested.reasoning_effort !== undefined && nested.reasoning_effort !== reasoningEffort);
}

/** Consuming the binding before any await prevents a competing open, branch or resume from borrowing it. */
export function claimCodexApproval(
  authority: SessionAuthority, configuration: AgentSessionConfiguration, binding?: CodexControlBinding,
): CodexSessionVerification {
  const controls = binding?.current();
  const approval = readChoice(authority);
  const snapshot = authority.take(approval.binding);
  const { source, scope: { workingDirectory } } = authority;
  if (!snapshot || snapshot.workingDirectory !== workingDirectory
    || !verifiedCatalogOffers(snapshot.catalog, approval.model, approval.reasoningEffort)) refuse();
  const { generation, identity, signature, effective, privacy } = snapshot;
  let revoked = false;
  let checking = false;
  let current: CodexAppServerClient | undefined;
  const replaced = new WeakSet<CodexAppServerClient>();
  const invalidate = () => { revoked = true; };

  // The kit calls this after the last consent and source callbacks, including
  // on reservation. Only read latched state here. Never reenter a host callback.
  binding?.guard(() => {
    current?.assertVerifiedAuthentication(source.route);
    current?.assertControlAdmissionCurrent();
    const receipt = controls?.observer.receipt();
    if (receipt?.send === 'prepared' && receipt.ids.sessionId
      && !current?.selectionWatch?.allowsFirstStart(receipt.ids.sessionId)) refuse();
    if (revoked) refuse();
  });

  // Runs synchronously at native ingress. A canceled steer cannot erase an observed account change.
  function acceptsAccount(result: CodexJsonValue): boolean {
    try {
      const observed = codexAccountEvidence(result, source.route, privacy.remember);
      if (observed.identity === identity && (!controls?.selection.imageGeneration || observed.imageAccount)) return true;
    } catch {
      // Missing or malformed identity also breaks continuity.
    }
    invalidate();
    return false;
  }

  function assertSelection(selected: AgentSessionConfiguration) {
    const choices = codexSessionSelections(selected);
    if (codexSelectionChosen(choices, 'permission_profile') && (!Array.isArray(effective.permissionProfiles)
      || !effective.permissionProfiles.some((profile) => profile.id === choices.get('permission_profile')))) refuse();
    if (choices.get('model') !== approval.model || choices.get('reasoning_effort') !== approval.reasoningEffort
      || selected.kind !== 'selected' || choices.size !== selected.selections.length) refuse();
  }
  function assertAuthority() {
    if (revoked) refuse();
    try {
      const checkedAt = performance.now();
      const now = authority.now().getTime();
      const selected = readChoice(authority);
      if (selected.binding !== approval.binding || selected.model !== approval.model || selected.reasoningEffort !== approval.reasoningEffort
        || selected.expiresAtMs !== approval.expiresAtMs) refuse();
      authority.assertGeneration(generation);
      if (revoked || !Number.isFinite(now) || now + (performance.now() - checkedAt) >= approval.expiresAtMs) refuse();
      current?.assertVerifiedAuthentication(source.route);
      controls?.check();
    } catch {
      invalidate();
      refuse();
    }
  }

  // During a recheck only the reads establishing continuity may proceed. Refusals and
  // interrupts do not need this gate. Reject competing grants without queuing them for later.
  function assertCurrent() {
    if (checking) refuse();
    assertAuthority();
    if (checking) refuse();
  }

  assertSelection(configuration);
  assertCurrent();
  return Object.freeze<CodexSessionVerification>({
    ...(controls && { controls }),
    assertSelection, assertCurrent, invalidate,
    effectiveSettings: () => effective,
    protects: privacy.protects, protectsAccount: privacy.protectsAccount,
    canSend() {
      try { assertCurrent(); return true; }
      catch { return false; }
    },
    // A pending steering check blocks new writes. It does not revoke the turn already admitted.
    admissionAtCompletion() {
      try { assertAuthority(); return 'checked_before_send'; }
      catch { return 'invalidated'; }
    },
    async verify(client, signal, params) {
      signal.throwIfAborted();
      if (checking) refuse();
      checking = true;
      try {
        assertAuthority();
        if (replaced.has(client)) refuse();
        if (params) checkProposal(params, approval, workingDirectory);
        client.guardVerifiedAccountReads(acceptsAccount);
        const previous = current;
        const observe = controls ? readControlSnapshot : observeVerifiedCodex;
        const read = await observe(source, client, workingDirectory, signal, assertAuthority, privacy);
        if (previous !== current || read.identity !== identity || read.signature !== signature) refuse();
        read.assertCurrent();
        if (params && controls && needsThreadFeatures(controls.selection)) {
          if (params.threadId !== controls.observer.receipt().ids.sessionId) refuse();
          await verifyThreadFeatures(controls, client, signal, read.assertCurrent, 'send');
        }
        if (current && current !== client) replaced.add(current);
        current = client;
        // Each recheck precedes the compaction snapshot. Keep conflicting updates latched
        // until dispatch, even if the host's start callback or a later update races the read.
        const watch = client.selectionWatch;
        let compactionCurrent = true;
        watch?.guardThread({
          invalidate,
          ...(controls && {
            matchesSettings: (settings: CodexJsonObject) => matchesControlSettings(controls, settings),
            observeOpeningApproval: (early, data, source) => observeOpeningApproval(controls, early, data, source),
            matchesThread: (thread: CodexJsonObject) => matchesControlThread(controls, thread),
          }),
          matchesScope: (settings) => (settings.modelProvider === undefined || settings.modelProvider === 'openai')
            && (controls ? matchesControlWorkspace(controls, settings)
              : settings.cwd === undefined || settings.cwd === workingDirectory),
          observe(settings) {
            if (contradictsCompaction(settings, approval)) compactionCurrent = false;
          },
          busy() { compactionCurrent = false; },
        });
        client.guardVerifiedSession(workingDirectory, authority.home, privacy.protects, (method, request) => {
          assertCurrent();
          if (current !== client) refuse();
          if ((method === 'turn/start' || method === 'thread/compact/start') && !watch?.allowsStart(request?.threadId)) refuse();
          if (method === 'thread/compact/start' && !compactionCurrent) refuse();
          if (method === 'turn/steer' && !watch?.allowsSteer(request?.expectedTurnId)) refuse();
          if (method === 'turn/start') checkProposal(request ?? {}, approval, workingDirectory);
        }, controls);
      } catch {
        // A late destination or menu response may contradict the approval even after a caller leaves.
        invalidate();
        signal.throwIfAborted();
        refuse();
      } finally {
        checking = false;
      }
    },
  });
}
