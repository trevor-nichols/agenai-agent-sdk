// ------------------------------------------------------------------------------------------------
//                initialRun.ts - Cursor's reserved initial run belongs to the creating handle
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import type { CursorAgent, CursorSdkModule } from './options.js';
import { createCursorJoinedWrite, type CursorJoinedWrite } from './joinedWrite.js';
import type { CursorNative } from './native.js';

export function ownCursorInitialRun(input: {
  agent: CursorAgent;
  /** For a controlled opening the creation receipt owns cleanup even if the handle subsequently changes. */
  createdAgentId?: string;
  sdk: CursorSdkModule;
  native: CursorNative;
  cwd: string;
  store?: import('@cursor/sdk').LocalAgentStore;
}) {
  const { agent, sdk, native, cwd, store } = input;
  const list = sdk.Agent.listRuns;
  let claimed = false;
  let sending: Promise<unknown> | undefined;
  let releasing: Promise<void> | undefined;

  async function releaseReservation(write: CursorJoinedWrite, signal?: AbortSignal) {
    await sending?.catch(() => undefined);
    if (claimed) return;
    const controlled = input.createdAgentId !== undefined;
    if (typeof list !== 'function') {
      if (controlled) throw new ControlError('incomplete', 'cleanup');
      return;
    }
    const { items, nextCursor } = await native.call('read initial run', () => list.call(sdk.Agent, input.createdAgentId ?? agent.agentId, {
      runtime: 'local', cwd, limit: 2, ...(store ? { store } : {}),
    }));
    const [run] = items;
    const agentId = run?.agentId;
    const status = run?.status;
    // Never guess which reservation to cancel or treat an incomplete page as proof of release.
    if (controlled && (nextCursor != null || !Array.isArray(items) || items.length > 1
      || (items.length === 1 && (agentId !== input.createdAgentId || (status !== 'running'
        && status !== 'finished' && status !== 'error' && status !== 'cancelled'))))) {
      throw new ControlError('ambiguous', 'cleanup');
    }
    if (items.length === 1 && !nextCursor && run && agentId === (input.createdAgentId ?? agent.agentId) && status === 'running') {
      signal?.throwIfAborted();
      await native.dispatch('cancel unclaimed initial run', 'run.cancel', () => run.cancel(), write);
    }
    claimed = true;
  }

  return {
    get pending() { return !claimed; },
    // Controlled sessions confirm the creating agent from the Run's single identity read.
    // Without that confirmation release() still owns the original reservation.
    confirmAgent() { claimed = true; },
    claim<T>(send: () => Promise<T>): Promise<T> {
      if (claimed) return send();
      const operation = send().then((run) => {
        if (input.createdAgentId === undefined) claimed = true;
        return run;
      });
      sending = operation;
      return operation;
    },
    release(write: CursorJoinedWrite = createCursorJoinedWrite(), signal?: AbortSignal) {
      // Opening cleanup and instance disposal can both own this reservation.
      // Join the entire read and cancellation. A failed attempt is retryable.
      return releasing ??= releaseReservation(write, signal).finally(() => { releasing = undefined; });
    },
  };
}

export type CursorInitialRun = ReturnType<typeof ownCursorInitialRun>;
