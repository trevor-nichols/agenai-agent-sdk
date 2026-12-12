// ------------------------------------------------------------------------------------------------
//                instance.ts - Sessionless Grok workspace inventory
// ------------------------------------------------------------------------------------------------

import type { AgentEnvironmentId, AgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import type { AgentEnvironmentDiscoveryInput, AgentEnvironmentDiscoveryPort } from '@agen-ai/agent-runtime';
import type { GrokBuildEnvironmentRuntime } from './runtime.js';
import type { ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import { createAbortScope } from '@agen-ai/provider-kit';
import type { ProviderStartupCleanupOwner } from '@agen-ai/provider-kit';
import { GROK_BUILD_ENVIRONMENT_CAPABILITY } from '../../harnessProfile.js';
import type { AcpClient } from '@agen-ai/acp-transport';
import { createGrokBuildEnvironmentTransport } from './transport.js';
import { readGrokBuildNativeEnvironment } from './read.js';
import { createGrokBuildEnvironmentSnapshot, grokBuildEnvironmentSemanticFingerprint, reviseGrokBuildEnvironmentSnapshot } from './snapshot.js';

/** A sessionless Grok connection: discovery never creates a Grok session or runs session hooks. */
export interface GrokBuildEnvironmentControl {
  readonly client: Pick<AcpClient, 'request'>;
  readonly workspaceRoot: string;
  readonly assertAuthority: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

export function createGrokBuildInstanceEnvironment(input: {
  readonly source: GrokBuildEnvironmentRuntime;
  readonly startupCleanup: ProviderStartupCleanupOwner;
  readonly openControl: (read: AgentEnvironmentDiscoveryInput, source: ProviderEnvironmentSourceLease) => Promise<GrokBuildEnvironmentControl>;
  readonly now?: () => Date;
  readonly deadlineMs?: number;
}): { readonly port: AgentEnvironmentDiscoveryPort; readonly dispose: () => Promise<void> } {
  const deadlineMs = input.deadlineMs ?? 30_000;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 30_000) {
    throw new Error('grok_build_environment_deadline_invalid');
  }
  const lifetime = new AbortController();
  let disposed = false;
  let active: Promise<AgentEnvironmentSnapshot> | null = null;
  let pending: GrokBuildEnvironmentControl | null = null;
  let disposal: Promise<void> | null = null;
  let cache: Readonly<{ environmentId: AgentEnvironmentId; cwd: string; source: string; revision: number; fingerprint: string }> | null = null;

  function assertCurrent(source: ProviderEnvironmentSourceLease, signal: AbortSignal) {
    signal.throwIfAborted();
    if (disposed || !source.isCurrent()) {
      cache = null;
      throw new Error('grok_build_environment_source_changed');
    }
  }

  async function closePending() {
    const retained = pending;
    if (!retained) return;
    // Keep the exact control owner after either cleanup failure. Discovery
    // allocations have no retained session history and must be removed too.
    await retained.dispose();
    if (pending === retained) pending = null;
  }

  function readEnvironment(read: AgentEnvironmentDiscoveryInput): Promise<AgentEnvironmentSnapshot> {
    read.signal.throwIfAborted();
    if (disposed) throw new Error('grok_build_instance_environment_disposed');
    if (active) throw new Error('grok_build_environment_read_in_progress');
    const scope = createAbortScope({
      ownerSignal: lifetime.signal, callerSignal: read.signal,
      deadline: new Date(Date.now() + deadlineMs),
    });
    const signal = scope.signal;
    const operation = (async () => {
      const source = await input.source.refresh(signal);
      let candidate: AgentEnvironmentSnapshot | null = null;
      let fingerprint: string | null = null;
      let failed = false;
      let failure: unknown;
      try {
        await closePending();
        assertCurrent(source, signal);
        pending = await input.startupCleanup.run(() => input.openControl({ ...read, signal }, source));
        assertCurrent(source, signal);
        const control = pending;
        const transport = createGrokBuildEnvironmentTransport({
          client: control.client, sessionId: null, workspaceRoot: control.workspaceRoot,
          assertCurrent() { assertCurrent(source, signal); },
        });
        const native = await readGrokBuildNativeEnvironment({ transport, cwd: control.workspaceRoot, sessionId: null, signal });
        assertCurrent(source, signal);
        await pending.assertAuthority();
        const observedAt = (input.now ?? (() => new Date()))().toISOString();
        const provisional = createGrokBuildEnvironmentSnapshot({
          environmentId: read.environmentId, revision: 1, observedAt, extent: 'workspace_discovery', native, commands: null,
          invocationQualified: () => false,
        });
        fingerprint = grokBuildEnvironmentSemanticFingerprint(provisional);
        const previous = cache?.environmentId === read.environmentId && cache.source === source.generation
          && cache.cwd === read.workingDirectory ? cache : null;
        const revision = previous ? previous.revision + (previous.fingerprint === fingerprint ? 0 : 1) : 1;
        if (!Number.isSafeInteger(revision)) throw new Error('grok_build_environment_revision_exhausted');
        candidate = reviseGrokBuildEnvironmentSnapshot(provisional, revision);
      } catch (error) { failed = true; failure = error; }
      try { await closePending(); }
      catch (error) {
        if (failed) throw new AggregateError([failure, error], 'GrokBuild discovery and native cleanup failed.');
        throw error;
      }
      if (failed) throw failure;
      assertCurrent(source, signal);
      if (!candidate || fingerprint === null) throw new Error('grok_build_environment_snapshot_missing');
      cache = { environmentId: read.environmentId, cwd: read.workingDirectory, source: source.generation,
        revision: candidate.revision, fingerprint };
      return candidate;
    })();
    active = operation;
    const settle = () => { scope.dispose(); if (active === operation) active = null; };
    void operation.then(settle, settle);
    return operation;
  }

  function dispose(): Promise<void> {
    if (disposal) return disposal;
    disposed = true;
    cache = null;
    lifetime.abort(new Error('grok_build_instance_environment_disposed'));
    const attempt = (async () => {
      if (active) await Promise.allSettled([active]);
      await closePending();
    })();
    disposal = attempt;
    void attempt.then(() => undefined, () => { if (disposal === attempt) disposal = null; });
    return attempt;
  }

  return Object.freeze({
    port: { ...GROK_BUILD_ENVIRONMENT_CAPABILITY, readEnvironment }, dispose,
  });
}
