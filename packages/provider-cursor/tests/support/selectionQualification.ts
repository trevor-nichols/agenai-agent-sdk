// ------------------------------------------------------------------------------------------------
//                selectionQualification.ts - Attended exercise shared with the offline lifecycle controls
// ------------------------------------------------------------------------------------------------

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderRegistry } from '@agen-ai/agent-runtime';
import { CURSOR_PROVIDER_KEY, parseCursorRunSelection } from '@agen-ai/provider-cursor';
import { createCursorProviderDriver, type CursorSdkModule } from '@agen-ai/provider-cursor/node';
import type { SDKModel } from '@cursor/sdk';
import { selectionCase, stillAdvertised, type SelectionCase, type SelectionReceipt, type SelectionSettings } from './selectionCases.js';
import { selectionProbe } from './selectionProbe.js';

const instanceId = parseAgentInstanceId('cursor:selection');
const definitions = [{ providerKey: CURSOR_PROVIDER_KEY, instanceId, driverConfiguration: {} }];

function requireProof(condition: unknown): asserts condition {
  if (!condition) throw new Error('Cursor qualification condition failed.');
}

type Release = { owner: 'session' | 'registry'; run: () => unknown };
type Outcome = { receipt: SelectionReceipt; retryCleanup?: () => Promise<Outcome> };

export async function qualifySelection(native: CursorSdkModule, settings: SelectionSettings,
  scratch: string, show: (url: string) => Promise<void>): Promise<Outcome> {
  const probe = selectionProbe(native, settings.maximumSends);
  const counts = probe.counts;
  let rows: SDKModel[] = [];
  requireProof(native.Cursor.auth);
  const sdk: CursorSdkModule = { ...native, Agent: probe.sdk.Agent, Cursor: { auth: native.Cursor.auth, models: {
    async list(input) {
      const result = await native.Cursor.models.list(input);
      rows = result;
      return result;
    },
  } } };
  const summary: SelectionReceipt = {
    stage: 'signed-out', loginStarted: false, signedIn: false, rematerialized: false,
    discoveryOnly: false, advertised: false, counts, terminals: 0, completed: 0, settled: 0, verified: 0,
    additionalParams: 0, explicit: false, resolution: 'unverified', closed: 0, signedOut: false, disposed: false,
  };
  const signal = AbortSignal.timeout(900_000);
  const pending: Release[] = [];

  // Each call has the provider's own deadline. Allow one automatic retry,
  // then return control with the same owners in close-before-dispose order.
  async function drain() {
    while (pending.length) {
      const step = pending[0]!;
      try {
        if (await step.run() !== undefined) {
          await pause(500);
          if (await step.run() !== undefined) return;
        }
      } catch { return; }
      if (step.owner === 'session') summary.closed++;
      pending.shift();
    }
  }

  async function release(step: Release) {
    pending.push(step);
    if (pending.length === 1) await drain();
    requireProof(!pending.length);
  }

  async function withOwner(action: (registry: AgentProviderRegistry) => Promise<void>) {
    const driver = createCursorProviderDriver({ credentialDiscovery: 'declared-only', credentials: 'harness-login', sdk: async () => sdk });
    const registry = await createAgentProviderRegistry({ drivers: [driver], definitions });
    try { await action(registry); }
    finally { await release({ owner: 'registry', run: () => registry.dispose() }); }
  }

  async function readiness(registry: AgentProviderRegistry, deadline: AbortSignal) {
    const ready = await registry.checkReadiness(instanceId, { signal: deadline });
    const data = ready.diagnostics?.data;
    requireProof(ready.version && ready.version === native.version && !ready.diagnostics.truncated && data && typeof data === 'object'
      && 'maskingMode' in data && data.maskingMode === 'declared-only'
      && 'authSource' in data && data.authSource === 'stored_login' && !('authSourceUndetermined' in data));
    return ready;
  }

  async function enroll(registry: AgentProviderRegistry) {
    const instance = registry.requireInstance(instanceId);
    const auth = instance.adapter.authentication;
    requireProof(auth.kind === 'supported' && auth.signOut);
    requireProof((await readiness(registry, signal)).status === 'missing_credentials');
    summary.stage = 'browser';
    summary.loginStarted = true;
    let shown = false, completed = false;
    for await (const output of auth.start({ attemptId: 'cursor-selection-login', flow: 'browser', signal })) {
      if (output.kind !== 'authentication') continue;
      const progress = output.progress;
      if (progress.status === 'awaiting_user') {
        requireProof(!shown && progress.verificationUrl);
        await show(progress.verificationUrl);
        shown = true;
      }
      if (progress.status === 'completed') completed = true;
    }
    requireProof(shown && completed);
    const account = await instance.authenticationState?.read({ signal });
    requireProof(account?.status === 'authenticated' && account.method === 'harness_login');
    summary.signedIn = true;
  }

  async function execute(registry: AgentProviderRegistry, choice: SelectionCase, initial: AgentConfigurationCatalog) {
    const ordinal = counts.sends + 1;
    summary.stage = 'opening';
    const workingDirectory = join(scratch, `workspace-${ordinal}`);
    await mkdir(workingDirectory, { mode: 0o700 });
    const instance = registry.requireInstance(instanceId);
    let catalog = initial;
    const checkChoice = () => {
      summary.advertised = stillAdvertised(catalog, rows, choice);
      requireProof(summary.advertised);
    };
    probe.begin(choice.requested, checkChoice);
    const session = await instance.adapter.createSession({
      sessionId: parseAgentSessionId(`cursor:selection:${ordinal}`), workingDirectory, signal,
      configuration: choice.configuration, onBindingCreated() {},
    });
    try {
      // Creation can outlive the catalog used for opening. Require a fresh
      // response before starting a turn, even if the SDK replaces its array.
      summary.advertised = false;
      rows = [];
      const refreshed = await instance.configuration?.listConfiguration({ signal });
      requireProof(refreshed);
      catalog = refreshed;
      checkChoice();
      summary.stage = 'turn';
      const turnId = parseAgentTurnId(`cursor:turn:${ordinal}`);
      const execution = session.startTurn({ turnId, signal, interactionMode: 'default',
        parts: [{ type: 'text', text: 'Reply with only OK. Do not use tools or modify files.' }] });
      let evidence: unknown;
      for await (const output of execution.outputs) {
        if (output.kind !== 'event' || output.event.type !== 'turn.completed') continue;
        summary.terminals++;
        if (output.event.turnId === turnId && output.event.payload.outcome === 'completed') summary.completed++;
        evidence = output.evidence;
      }
      summary.settled++;
      summary.stage = 'comparison';
      requireProof(summary.terminals === ordinal && summary.completed === ordinal && summary.settled === ordinal);
      const selection = parseCursorRunSelection(evidence);
      requireProof(selection.kind === 'reported' && selection.model.id === choice.expectedId);
      const observed = probe.verify(session.binding.conversationId, selection);
      requireProof([counts.creates, counts.sends, counts.streams, counts.waits].every(count => count === ordinal));
      if (choice.kind === 'explicit') summary.explicit = true;
      if (choice.kind === 'alias') requireProof(observed.resolvedAlias);
      if (choice.kind === 'max') requireProof(observed.derivedMaxMode);
      if (observed.derivedMaxMode) summary.resolution = 'max';
      if (observed.resolvedAlias) summary.resolution = 'alias';
      summary.additionalParams += observed.additionalParams;
      summary.verified++;
    } finally {
      await release({ owner: 'session', run: () => session.close({ reason: 'other' }) });
    }
  }

  async function discover(registry: AgentProviderRegistry) {
    summary.stage = 'discovery';
    const instance = registry.requireInstance(instanceId);
    const account = await instance.authenticationState?.read({ signal });
    requireProof(account?.status === 'authenticated' && account.method === 'harness_login');
    summary.rematerialized = true;
    const ready = await readiness(registry, signal);
    requireProof(ready.status === 'ready' || ready.reason?.code === 'cursor_model_required');
    const catalog = await instance.configuration?.listConfiguration({ signal });
    requireProof(catalog && !counts.creates && !counts.sends);
    summary.discoveryOnly = true;
    summary.stage = 'catalog';
    const choice = selectionCase(catalog, rows, settings.model, settings.mode);
    requireProof(choice);
    summary.advertised = true;
    const control = settings.mode === 'explicit' ? selectionCase(catalog, rows, settings.model, 'control') : undefined;
    await execute(registry, choice, catalog);
    if (summary.resolution === 'unverified') {
      if (!control) summary.resolution = 'unavailable';
      else if (settings.mode === 'explicit' && settings.maximumSends === 2) await execute(registry, control, catalog);
      else summary.resolution = 'outside_budget';
    }
  }

  let passed = false;
  try {
    await withOwner(enroll);
    await withOwner(discover);
    summary.stage = 'cleanup';
    passed = true;
  } catch { /* Report the fixed stage only. */ }

  // Cleanup retries never continue enrollment, discovery or execution.
  let signOutStarted = false;
  async function finish(): Promise<Outcome> {
    if (!pending.length && summary.loginStarted && !signOutStarted) {
      signOutStarted = true;
      try {
        await withOwner(async registry => {
          const auth = registry.requireInstance(instanceId).adapter.authentication;
          const deadline = AbortSignal.timeout(60_000);
          requireProof(auth.kind === 'supported' && (await auth.signOut?.({ signal: deadline }))?.status === 'completed');
          requireProof((await readiness(registry, deadline)).status === 'missing_credentials');
          summary.signedOut = true;
        });
      } catch { passed = false; }
    }
    if (pending.length) {
      passed = false;
      summary.stage = 'cleanup';
      let retry: Promise<Outcome> | undefined;
      return {
        receipt: { ...structuredClone(summary), cleanupOwed: pending[0]!.owner },
        retryCleanup: () => retry ??= drain().then(finish),
      };
    }
    summary.disposed = !summary.loginStarted || summary.signedOut;
    if (passed && summary.disposed) summary.stage = 'complete';
    return { receipt: summary };
  }
  return finish();
}
