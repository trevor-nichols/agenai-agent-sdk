// ------------------------------------------------------------------------------------------------
//                selectionProbe.ts - Observe one original Cursor run per armed qualification case
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';
import type { CursorRunSelection } from '@agen-ai/provider-cursor';
import type { CursorRun, CursorSdkModule } from '@agen-ai/provider-cursor/node';
import type { ModelSelection, RunResult } from '@cursor/sdk';

type Model = Extract<CursorRunSelection, { kind: 'reported' }>['model'];

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error('Cursor selection proof failed.');
}

// Bind even uninstrumented methods (including cleanup) to their native owners.
// A separate target also works for frozen SDK objects.
function forward<T extends object>(native: T, overrides: Partial<T>): T {
  return new Proxy<T>(Object.create(native), {
    get(_, key) {
      if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key);
      const value: unknown = Reflect.get(native, key);
      return typeof value === 'function' ? value.bind(native) : value;
    },
  });
}

function modelCopy(model: Model | undefined) {
  requireProof(model);
  const { id, params, maxMode } = model;
  requireProof(typeof id === 'string' && id && (maxMode === undefined || typeof maxMode === 'boolean'));
  if (params === undefined) return { id, params, maxMode };
  const pairs = new Map<string, string>();
  for (const { id: key, value } of params) {
    requireProof(typeof key === 'string' && key && typeof value === 'string' && value && !pairs.has(key));
    pairs.set(key, value);
  }
  return { id, params: pairs, maxMode };
}

// A bad observation must fail verification without losing the run or changing wait settlement.
function snapshot(value: CursorRun | RunResult, handle: boolean) {
  try {
    const agentId = handle && 'agentId' in value ? value.agentId : undefined;
    return { agentId, runId: value.id, requestId: value.requestId, model: modelCopy(value.model) };
  } catch { return undefined; }
}

type Case = {
  requested: ReturnType<typeof modelCopy>;
  checkCatalog?: () => void;
  phase: 'armed' | 'created' | 'sent';
  streamed?: boolean;
  handle?: ReturnType<typeof snapshot>;
  result?: ReturnType<typeof snapshot>;
};

export function selectionProbe(sdk: CursorSdkModule, maximumSends: 1 | 2) {
  const counts = { creates: 0, sends: 0, streams: 0, waits: 0 };
  // The caller's live counters are observations, never authority to dispatch.
  let remaining: number = maximumSends;
  let active: Case | undefined;

  const Agent = forward(sdk.Agent, {
    async create(options) {
      const current = active;
      requireProof(current?.phase === 'armed' && remaining > 0);
      current.phase = 'created';
      requireProof(isDeepStrictEqual(modelCopy(options.model), current.requested));
      current.checkCatalog?.();
      counts.creates++;
      const agent = await sdk.Agent.create(options);
      return forward(agent, {
        async send(...args) {
          requireProof(current === active && current.phase === 'created' && remaining > 0);
          current.phase = 'sent';
          requireProof(args[1]?.model === undefined);
          current.checkCatalog?.();
          remaining--;
          counts.sends++;
          const run = await agent.send(...args);
          current.handle = snapshot(run, true);
          return forward(run, {
            stream() { counts.streams++; current.streamed = true; return run.stream(); },
            wait() {
              counts.waits++;
              const pending = run.wait();
              void pending.then(result => { current.result = snapshot(result, false); }, () => undefined);
              return pending;
            },
          });
        },
      });
    },
  });

  // Keep the module spreadable for the caller's catalog observer.
  const observed: CursorSdkModule = {
    Agent, Cursor: sdk.Cursor, version: sdk.version, getDefaultSdkAuthPath: sdk.getDefaultSdkAuthPath?.bind(sdk),
  };
  return {
    sdk: observed,
    counts,
    begin(requested: ModelSelection, checkCatalog?: () => void) {
      requireProof(!active && remaining > 0);
      active = { requested: modelCopy(requested), phase: 'armed', checkCatalog };
    },
    verify(agentId: string, selection: CursorRunSelection) {
      requireProof(active?.streamed && counts.streams === counts.sends && counts.waits === counts.sends);
      const { handle, result, requested } = active;
      requireProof(handle && result && selection.kind === 'reported' && selection.source === 'handle_and_result');
      requireProof(agentId && handle.agentId === agentId && selection.agentId === agentId);
      const model = modelCopy(selection.model);
      for (const surface of [handle, result]) {
        requireProof(surface.runId && surface.runId === selection.runId && surface.requestId && surface.requestId === selection.requestId);
        requireProof(isDeepStrictEqual(surface.model, model));
      }
      for (const [id, value] of requested.params ?? []) requireProof(model.params?.get(id) === value);
      requireProof(requested.maxMode === undefined || requested.maxMode === model.maxMode);
      active = undefined;
      // The caller must independently establish that an ID change is an advertised resolution.
      return {
        derivedMaxMode: requested.maxMode === undefined && model.maxMode === true,
        resolvedAlias: requested.id !== model.id,
        additionalParams: (model.params?.size ?? 0) - (requested.params?.size ?? 0),
      };
    },
  };
}
