// ------------------------------------------------------------------------------------------------
//                initialRun.ts - Cursor's reserved initial run belongs to the creating handle
// ------------------------------------------------------------------------------------------------

import type { CursorAgent, CursorSdkModule } from './options.js';
import { createCursorJoinedWrite, type CursorJoinedWrite } from './joinedWrite.js';
import type { CursorNative } from './native.js';

export function ownCursorInitialRun(input: {
  agent: CursorAgent;
  sdk: CursorSdkModule;
  native: CursorNative;
  cwd: string;
  store?: import('@cursor/sdk').LocalAgentStore;
}) {
  const { agent, sdk, native, cwd, store } = input;
  const list = sdk.Agent.listRuns;
  let claimed = false;
  let sending: Promise<unknown> | undefined;

  return {
    get pending() { return !claimed; },
    claim<T>(send: () => Promise<T>): Promise<T> {
      if (claimed) return send();
      const operation = send().then((run) => {
        claimed = true;
        return run;
      });
      sending = operation;
      return operation;
    },
    async release(write: CursorJoinedWrite = createCursorJoinedWrite(), signal?: AbortSignal) {
      await sending?.catch(() => undefined);
      if (claimed || typeof list !== 'function') return;
      const { items, nextCursor } = await native.call('read initial run', () => list.call(sdk.Agent, agent.agentId, {
        runtime: 'local', cwd, limit: 2, ...(store ? { store } : {}),
      }));
      const [run] = items;
      if (items.length === 1 && !nextCursor && run?.agentId === agent.agentId && run.status === 'running') {
        signal?.throwIfAborted();
        await native.dispatch('cancel unclaimed initial run', 'run.cancel', () => run.cancel(), write);
      }
      claimed = true;
    },
  };
}

export type CursorInitialRun = ReturnType<typeof ownCursorInitialRun>;
