// ------------------------------------------------------------------------------------------------
//                ports.ts - One controlled session over a raw provider instance - Agent runtime
// ------------------------------------------------------------------------------------------------

import {
  parseAgentCapabilities, parseAgentConfigurationCatalog, safeParseAgentTurnRunInput, type AgentCapabilities, type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions, type AgentSessionId, type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import {
  agentCleanupOwed, combineAgentCleanupOutcomes, createAgentProviderSessionCleanupError, enterCleanupAttempt,
  isAgentProviderSessionCleanupErrorFor, parseAgentCleanupOutcome, requireAgentCleanupComplete, validateAgentProviderOutput,
  type AgentCleanupAttemptSlot, type AgentCleanupOutcome, type AgentProviderAdapter, type AgentProviderCloseSessionInput,
  type AgentProviderCreateSessionInput, type AgentProviderOutput, type AgentProviderSession, type AgentProviderStartTurnInput,
  type AgentProviderTurnExecution, type MaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';

import { snapshotControlData } from './data.js';
import { captureControlOutput, type ControlOutputBinding } from './structuredOutput.js';
import { ControlError } from './types.js';

export interface ControlPortHooks {
  readonly output?: () => ControlOutputBinding | undefined;
  readonly catalog: () => AgentConfigurationCatalog;
  readonly claim: (input: Pick<AgentProviderCreateSessionInput, 'sessionId' | 'workingDirectory' | 'configuration' | 'signal'>)
    => AgentSessionConfiguration;
  readonly opened: () => void;
  readonly begin: (input: Pick<AgentProviderStartTurnInput, 'turnId' | 'interactionMode' | 'signal' | 'deadlineAt'>) => void;
  readonly failed: (phase: 'open' | 'send' | 'observe', error: unknown) => void;
  readonly terminal: (outcome: 'completed' | 'failed' | 'canceled' | 'expired') => void;
  readonly cleanup: (status: 'owed' | 'confirmed') => void;
  readonly closing?: () => void;
  readonly retire: () => void;
  readonly release: () => void;
}

const unsupported = Object.freeze({ kind: 'unsupported' as const });

function controlledCapabilities(base: AgentCapabilities, scope?: 'session' | 'turn'): AgentCapabilities {
  const native = base.turns.structuredOutput;
  const structuredOutput = native.kind === 'supported' && native.scope === scope ? native : unsupported;
  const { collaboration, context: { compaction } } = base;
  const actions = collaboration.kind === 'supported'
    ? collaboration.controlActions.filter((action) => action === 'inspect' || action === 'stop') : [];
  return parseAgentCapabilities({
    ...base,
    sessions: { create: true, resume: false, branch: unsupported },
    turns: { ...base.turns, steer: unsupported, structuredOutput },
    input: { text: true, images: unsupported, contentReferences: unsupported },
    context: { ...base.context, compaction: compaction.kind === 'supported' && compaction.triggers.includes('automatic')
      ? { ...compaction, triggers: ['automatic'] } : unsupported },
    operations: unsupported,
    collaboration: actions.length ? { ...collaboration, controlActions: actions } : unsupported,
  });
}

function createInteractions(adapter: AgentProviderAdapter) {
  const support = adapter.sessionInteractions;
  if (support?.kind !== 'supported') return unsupported;
  const [first, ...rest] = support.mappings.filter((mapping) => mapping.openingOperation === 'create');
  return first ? Object.freeze({ ...support, mappings: Object.freeze([first, ...rest] as const) }) : unsupported;
}

function refuseMutation(): never {
  throw new ControlError('unsupported', 'send');
}

function openingInteractions(input: AgentProviderCreateSessionInput['interactions']) {
  if (input === undefined) return undefined;
  const { onRequest, ...policy } = input;
  return Object.freeze({ ...snapshotControlData(policy), onRequest });
}

/** The instance must still offer choices for host preflight. A session exposes only the fixed selection. */
function sessionCatalog(catalog: AgentConfigurationCatalog, configuration: AgentSessionConfiguration) {
  const selections = configuration.kind === 'selected' ? configuration.selections : [];
  const values = new Map(selections.map(({ key, value }) => [key, value]));
  // A dependent field may sort before its controller. Resolve all selected menus before projecting any field.
  const menus = new Map<string, AgentConfigurationDependentOptions['options']>();
  for (const field of catalog.fields) {
    if (field.fieldKind !== 'single_select') continue;
    const value = values.get(field.key);
    const current = value?.fieldKind === 'single_select' ? value.optionId : field.currentValue;
    const option = field.options.find(({ optionId }) => optionId === current);
    for (const entry of option?.dependentOptions ?? []) menus.set(entry.fieldKey, entry.options);
  }
  return parseAgentConfigurationCatalog({
    revision: catalog.revision,
    fields: catalog.fields.map((field) => {
      const selected = values.get(field.key);
      const currentValue = selected?.fieldKind === 'single_select' ? selected.optionId : selected?.value ?? field.currentValue;
      const options = menus.get(field.key);
      return { ...field, ...(options ? { options } : {}), currentValue, mutable: false };
    }),
  });
}

// ------------------------------------------------------------------------------------------------
//                Observe the existing reader. Forward return immediately, even during a pending pull.
// ------------------------------------------------------------------------------------------------

function observeExecution(
  execution: AgentProviderTurnExecution, sessionId: AgentSessionId, hooks: ControlPortHooks, binding?: ControlOutputBinding,
): AgentProviderTurnExecution {
  const { turnId } = execution;
  let acquired = false;
  let terminal = false;
  let reported = false;
  function failed(error: unknown) {
    if (reported) return;
    reported = true;
    hooks.failed('observe', error);
  }
  function observe(output: AgentProviderOutput) {
    if (output.kind !== 'event' || output.event.type !== 'turn.completed') return output;
    const candidate = validateAgentProviderOutput(output);
    if (candidate.kind !== 'event' || candidate.event.type !== 'turn.completed' || terminal
      || candidate.event.sessionId !== sessionId || candidate.event.turnId !== turnId) {
      const error = new ControlError('mismatch', 'observe');
      if (binding) throw error;
      failed(error);
      return output;
    }
    const event = binding?.terminal(candidate.event);
    if (!binding && candidate.event.payload.structuredOutput.kind !== 'not_requested') throw new ControlError('unsupported', 'observe');
    terminal = true;
    hooks.terminal(candidate.event.payload.outcome);
    return event ? Object.freeze({ ...candidate, event }) : output;
  }
  const outputs: AsyncIterable<AgentProviderOutput> = {
    [Symbol.asyncIterator]() {
      if (acquired) throw new ControlError('reused', 'observe');
      acquired = true;
      let source: AsyncIterator<AgentProviderOutput>;
      try { source = execution.outputs[Symbol.asyncIterator](); } catch (error) { failed(error); throw error; }
      // An async generator can yield from finally on either cleanup path. Finish the same
      // reader without publishing those values or certifying a terminal after abandonment.
      let abandoned = false;
      let closing: Promise<void> | undefined;
      const done = { done: true, value: undefined } as const;
      function abandon(reason?: { error: unknown }) {
        if (closing) return closing;
        abandoned = true;
        const completion = Promise.withResolvers<void>();
        closing = completion.promise;
        async function finish() {
          if (reason || !terminal) failed(reason ? reason.error : new ControlError('incomplete', 'observe'));
          let result = reason && source.throw ? await source.throw(reason.error) : await source.return?.();
          while (result && !result.done) result = await source.next();
        }
        void finish().then(completion.resolve, error => {
          // Only release the failed close attempt. The same reader still owns cleanup.
          closing = undefined;
          completion.reject(error);
        });
        return closing;
      }
      return {
        async next() {
          try {
            if (abandoned) return done;
            const result = await source.next();
            if (abandoned) return done;
            if (!result.done) return { done: false as const, value: observe(result.value) };
            if (!terminal) failed(new ControlError('incomplete', 'observe'));
            return done;
          } catch (error) { failed(error); throw error; }
        },
        async return() {
          await abandon();
          return done;
        },
        async throw(error) {
          await abandon({ error });
          throw error;
        },
      };
    },
  };
  return Object.freeze({ turnId, outputs, resolveRequest: execution.resolveRequest.bind(execution) });
}

// ------------------------------------------------------------------------------------------------
//                Retain every session, including one refused between native creation and publication.
// ------------------------------------------------------------------------------------------------

export function restrictControlPorts(
  instance: MaterializedAgentProviderInstance, hooks: ControlPortHooks, scope?: 'session' | 'turn',
): MaterializedAgentProviderInstance {
  const capabilities = controlledCapabilities(instance.capabilities, scope);
  const { adapter, configuration: _configuration, ...base } = instance;
  const closeSlot: AgentCleanupAttemptSlot = { current: null };
  const disposeSlot: AgentCleanupAttemptSlot = { current: null };
  let session: AgentProviderSession | undefined;
  let opening = false;
  let retryOpeningCleanup: (() => Promise<void>) | undefined;
  let closing = false;
  let retired = false;
  let disposed = false;
  let released = false;

  function debt(label: string) {
    hooks.cleanup('owed');
    return agentCleanupOwed([label]);
  }

  function close(input: AgentProviderCloseSessionInput) {
    const owner = session;
    return enterCleanupAttempt(closeSlot, {
      begin() {
        if (closing) return;
        closing = true;
        hooks.closing?.();
      },
      expired: () => debt('session close'),
      run: !owner ? null : async () => {
        try {
          const outcome = parseAgentCleanupOutcome(capabilities.providerKey, await owner.close(input));
          if (outcome) hooks.cleanup('owed');
          else session = undefined;
          return outcome;
        } catch (error) {
          hooks.cleanup('owed');
          throw error;
        }
      },
    });
  }

  function dispose() {
    return enterCleanupAttempt(disposeSlot, {
      begin: () => {
        if (retired) return;
        retired = true;
        hooks.retire();
      },
      expired: () => debt('instance disposal'),
      run: released ? null : async () => {
        // Join the same attempt as the opening caller before releasing its dependencies.
        // The runtime coalesces concurrent calls and remembers a successful retry.
        if (retryOpeningCleanup) {
          try { await retryOpeningCleanup(); }
          catch { return debt('session opening'); }
          retryOpeningCleanup = undefined;
        }
        const closingSession = session ? close({ reason: 'shutdown' }) : Promise.resolve(undefined);
        const disposingInstance = async (): Promise<AgentCleanupOutcome> => {
          if (disposed) return;
          const outcome = parseAgentCleanupOutcome(capabilities.providerKey, await instance.dispose());
          disposed = outcome === undefined;
          return outcome;
        };
        try {
          const [closed, disposedInstance] = await Promise.allSettled([closingSession, disposingInstance()]);
          if (closed.status === 'rejected') throw closed.reason;
          if (disposedInstance.status === 'rejected') throw disposedInstance.reason;
          const results = [closed.value, disposedInstance.value];
          // An opening can transfer its cleanup owner while raw disposal is running.
          if (opening || retryOpeningCleanup || (session && !closed.value)) results.push(agentCleanupOwed(['session opening']));
          const owed = combineAgentCleanupOutcomes(results);
          if (owed) hooks.cleanup('owed');
          else {
            released = true;
            hooks.cleanup('confirmed');
            hooks.release();
          }
          return owed;
        } catch (error) {
          hooks.cleanup('owed');
          throw error;
        }
      },
    });
  }

  async function closeRejectedSession() {
    requireAgentCleanupComplete(await close({ reason: 'contract_rejected' }));
  }

  async function createSession(request: AgentProviderCreateSessionInput): Promise<AgentProviderSession> {
    if (retired) throw new ControlError('canceled', 'open');
    // Capture the opening before any consent or binding callback can replace its
    // identity, handlers or wait policy. The claim returns the validated configuration.
    const { sessionId, workingDirectory, signal, onBindingCreated, approvalPolicy, hostBinding } = request;
    const binding = hooks.output?.();
    const output = captureControlOutput(binding, request, 'open');
    const interactions = openingInteractions(request.interactions);
    const scope = { sessionId, workingDirectory, ...(signal !== undefined && { signal }) };
    // A losing claim never enters the winner's error or cleanup path.
    const configuration = hooks.claim({ ...scope, configuration: request.configuration });
    opening = true;
    let input: AgentProviderCreateSessionInput | undefined;
    try {
      if (output instanceof ControlError) throw output;
      if (approvalPolicy !== undefined || hostBinding !== undefined) {
        throw new ControlError('unsupported', 'open');
      }
      if (retired) throw new ControlError('canceled', 'open');
      signal?.throwIfAborted();
      input = Object.freeze({ ...scope, configuration, onBindingCreated, ...(output && { output }), ...(interactions && { interactions }) });
      session = await adapter.createSession(input);
      signal?.throwIfAborted();
      if (retired) throw new ControlError('canceled', 'open');
      hooks.opened();
      if (retired) throw new ControlError('canceled', 'open');
      return wrapSession(session, input, binding);
    } catch (error) {
      const errors = [error];
      try { hooks.failed('open', error); } catch (observerError) { errors.push(observerError); }
      const { providerKey } = capabilities;
      if (session) {
        // A revoked session never reaches the caller. Its retry joins the same
        // close attempt as instance disposal, including when close returns debt.
        try { await closeRejectedSession(); } catch (cleanupError) {
          throw createAgentProviderSessionCleanupError({
            providerKey, openingInput: request, errors: [...errors, cleanupError], retryCleanup: closeRejectedSession,
          });
        }
      } else if (input && isAgentProviderSessionCleanupErrorFor(error, input) && error.providerKey === providerKey) {
        // The runtime recognizes ownership by the exact object at each boundary.
        const failure = createAgentProviderSessionCleanupError({
          providerKey, openingInput: request, errors, retryCleanup: error.retryCleanup,
        });
        retryOpeningCleanup = failure.retryCleanup;
        hooks.cleanup('owed');
        throw failure;
      }
      // Preserve the observer's failure when there is no cleanup owner to return.
      throw errors.at(-1);
    } finally {
      opening = false;
    }
  }

  function wrapSession(owner: AgentProviderSession, { sessionId, configuration }: AgentProviderCreateSessionInput,
    binding?: ControlOutputBinding): AgentProviderSession {
    const { collaboration } = owner;
    const actions = capabilities.collaboration;
    return Object.freeze<AgentProviderSession>({
      ...owner,
      steering: unsupported,
      operations: unsupported,
      configuration: capabilities.configuration.kind === 'managed' ? { kind: 'managed' } : {
        kind: 'selectable',
        listConfiguration: () => sessionCatalog(hooks.catalog(), configuration),
        applyConfigurationSelection: refuseMutation,
      },
      collaboration: actions.kind === 'supported' && collaboration.kind === 'supported' ? {
        kind: 'supported',
        spawnCollaboration: refuseMutation,
        controlCollaboration: (input) => {
          if (!actions.controlActions.includes(input.control.action)) return refuseMutation();
          return collaboration.controlCollaboration(input);
        },
      } : unsupported,
      startTurn(turn) {
        if (closing || retired) throw new ControlError('canceled', 'send');
        // Direct callers may bypass registry parsing. Capture the protocol data before
        // host consent callbacks run, preserving the live cancellation and start ports.
        const { turnId, interactionMode, parts, summary, deadlineAt, signal, onProviderExecutionStarted } = turn;
        const output = captureControlOutput(binding, turn, 'send');
        const parsed = safeParseAgentTurnRunInput({
          turnId, interactionMode, parts, ...(output && !(output instanceof ControlError) && { output }),
          ...(summary !== undefined && { summary }), ...(deadlineAt !== undefined && { deadlineAt }),
        });
        hooks.begin({
          turnId, interactionMode, ...(signal !== undefined && { signal }),
          ...(parsed.success && parsed.data.deadlineAt !== undefined && { deadlineAt: parsed.data.deadlineAt }),
        });
        try {
          if (closing || retired) throw new ControlError('canceled', 'send');
          if (output instanceof ControlError) throw output;
          if (!parsed.success) throw new ControlError('invalid', 'send');
          if (parsed.data.parts.some(part => part.type !== 'text')) return refuseMutation();
          signal?.throwIfAborted();
          const execution = owner.startTurn(Object.freeze({
            ...parsed.data, ...(output && { output }), ...(signal !== undefined && { signal }),
            ...(onProviderExecutionStarted !== undefined && { onProviderExecutionStarted }),
          }));
          if (execution.turnId !== parsed.data.turnId) throw new ControlError('mismatch', 'send');
          return observeExecution(execution, sessionId, hooks, binding);
        } catch (error) {
          hooks.failed('send', error);
          throw error;
        }
      },
      close,
    });
  }

  return Object.freeze({
    ...base, capabilities, dispose,
    ...(capabilities.configuration.kind === 'selectable' ? { configuration: { listConfiguration: hooks.catalog } } : {}),
    adapter: Object.freeze({
      authentication: adapter.authentication, sessionInteractions: createInteractions(adapter), createSession,
      resumption: unsupported, branching: unsupported, approvalPolicy: unsupported,
      executionInput: unsupported, hostBinding: unsupported, nativeContinuations: unsupported,
    }),
  });
}
