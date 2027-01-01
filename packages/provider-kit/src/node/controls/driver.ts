// ------------------------------------------------------------------------------------------------
//                driver.ts - Bind one native discovery and proposal to a materialized provider
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { parseAgentInstanceId, parseAgentSessionId, type AgentConfigurationCatalog, type AgentInstanceId,
  type AgentProviderKey, type AgentSessionConfiguration, type AgentSessionId, type AgentStructuredOutputCapability,
  type AgentStructuredOutputRequest, type AgentTurnId, type AgentTurnInteractionMode } from '@agen-ai/agent-protocol';
import type { AgentProviderInstanceDefinition, MaterializedAgentProviderInstance, MaybePromise } from '@agen-ai/agent-runtime';
import { awaitSignal } from '../../lifecycle/awaitSignal.js';
import { checkControlSource, createControlAdmission, readControlAuthority, readControlInput } from '../../controls/admission.js';
import { prepareControlOutput, type ControlOutputBinding } from '../../controls/structuredOutput.js';
import { observeReceipt } from '../../controls/receiptReplay.js';
import { CONTROL_MENU_BYTES, snapshotControlData } from '../../controls/data.js';
import { projectControlConfiguration } from '../../controls/projection.js';
import { restrictControlPorts, type ControlPortHooks } from '../../controls/ports.js';
import { createControlReceipt, type ControlReceiptSpec, type ControlReceiptObserver } from '../../controls/receipt.js';
import {
  ControlError, controlReason, type ControlApproval, type ControlDiscovery, type ControlDiscoveryInput, type ControlledProvider,
  type ControlLaunch, type ControlOptions, type ControlPhase, type ControlPreparation, type ControlReason, type ControlResult,
  type ControlRuntime, type ControlUnavailable,
} from '../../controls/types.js';

// ------------------------------------------------------------------------------------------------
//                Provider integration
// ------------------------------------------------------------------------------------------------

type DispatchOutput = Readonly<{ turnId: AgentTurnId; output: AgentStructuredOutputRequest }>;

/** Only a trusted native writer receives this port. Reserve synchronously at the final write. */
export interface ControlExecution<S, F extends string, P extends string> {
  readonly selection: S;
  readonly sessionId: AgentSessionId;
  readonly expiresAtMs: number;
  readonly observer: ControlReceiptObserver<P, F>;
  /** Retire outstanding private decisions on revocation. Does not cancel the primary Task. */
  readonly approvalSignal?: AbortSignal;
  readonly check: () => void;
  /** Required at the query writer for a session-scoped structured Task. */
  readonly checkSessionOutput?: (output: AgentStructuredOutputRequest) => void;
  /** Compare the actual native request and active turn during final consent. Never include the schema in sent. */
  readonly reserveSend: (sent?: Parameters<ControlReceiptObserver<P, F>['dispatch']>[0], structured?: DispatchOutput) => void;
}

export interface ControlSource<M, S, F extends string> {
  readonly instance: MaterializedAgentProviderInstance;
  /** Opt in only when this route's native writer and final result mapping support the declared scope. */
  readonly structuredOutput?: 'session' | 'turn';
  /** Capture private provider observations in this materialization's closure. Discovery must own probe cleanup. */
  readonly discover: (input: {
    readonly workingDirectory: string;
    readonly signal: AbortSignal;
    readonly check: () => void;
  }) => Promise<Readonly<{ menu: M; runtime: ControlRuntime }>>;
  /** Validate the entire selection and return the ordinary provider projection and safe receipt values. */
  readonly prepare: (input: {
    readonly menu: M;
    readonly selection: S;
    readonly sessionId: AgentSessionId;
    readonly requireBeforeInput: readonly F[];
    readonly structuredOutput?: 'session' | 'turn';
  }) => Readonly<{
    catalog: AgentConfigurationCatalog;
    sessionConfiguration: AgentSessionConfiguration;
    interactionMode: AgentTurnInteractionMode;
    fields: Readonly<Partial<Record<F, unknown>>>;
  }>;
  /** Recheck provider-owned observations synchronously, including immediately before dispatch. */
  readonly check?: () => void;
}

export interface ControlProviderSpec<P extends string, M, S, F extends string> {
  readonly providerKey: AgentProviderKey;
  readonly schema: ControlReceiptSpec<P, F>;
  readonly materialize: (definition: AgentProviderInstanceDefinition, current: () => ControlExecution<S, F, P>) =>
    MaybePromise<ControlSource<M, S, F>>;
}

type Prepared<P extends string, S, F extends string> = {
  readonly output?: ControlOutputBinding;
  readonly launch: ControlLaunch<P, S, F>;
  readonly execution: ControlExecution<S, F, P>;
  readonly projection: ReturnType<typeof projectControlConfiguration>;
  readonly admission: ReturnType<typeof createControlAdmission<P>>;
};

// Check the physical directory too. A path can be removed and replaced while a chooser is open.
function directoryIdentity(cwd: string): string {
  if (typeof cwd !== 'string' || cwd !== realpathSync.native(cwd)) throw new ControlError('invalid', 'discover');
  const stat = statSync(cwd, { bigint: true });
  if (!stat.isDirectory()) throw new ControlError('invalid', 'discover');
  return `${stat.dev}:${stat.ino}`;
}

// ------------------------------------------------------------------------------------------------
//                Materialization
// ------------------------------------------------------------------------------------------------

export function createControlledProvider<P extends string, M, S, F extends string>(
  options: ControlOptions<P>, spec: ControlProviderSpec<P, M, S, F>,
): ControlledProvider<P, M, S, F> {
  const { version, readAuthority, readApproval } = options;
  if (version !== 1 || typeof readAuthority !== 'function' || typeof readApproval !== 'function') {
    throw new TypeError('Native controls require version 1 and two synchronous host callbacks.');
  }
  const { providerKey, schema } = spec;
  const instances = new Map<AgentInstanceId, ReturnType<typeof registration>>();
  const discoveries = new WeakMap<ControlDiscovery<M>, ReturnType<typeof registration>>();
  function reason(error: unknown, phase: ControlPhase): ControlReason<F> {
    if (error instanceof ControlError) {
      const { code, field } = error.reason;
      return controlReason(code, phase, field && Object.hasOwn(schema.fields, field) ? field as F : undefined);
    }
    return controlReason<F>(phase === 'prepare' ? 'invalid' : 'unavailable', phase);
  }
  function reject(error: unknown): ControlResult<P, S, F> {
    const refusal = reason(error, 'prepare');
    return Object.freeze({ kind: 'rejected', reason: refusal, receipt: createControlReceipt(schema, { refusal }).receipt() });
  }

  function registration(instanceId: AgentInstanceId) {
    const retired = new AbortController();
    let source: ControlSource<M, S, F> | undefined;
    let state: 'idle' | 'discovering' | 'discovered' | 'preparing' | 'ready' | 'opening' | 'opened' | 'sending' | 'closed' = 'idle';
    let capability: AgentStructuredOutputCapability = { kind: 'unsupported' };
    let turnId: AgentTurnId | undefined;
    let sessionOutputChecked = false;
    let choice: Prepared<P, S, F> | undefined;
    let discovery: ControlDiscovery<M> | undefined;
    let runtime: ControlRuntime;
    let authority: string;
    let cwd: string;
    let identity: string;
    let openingSignal: AbortSignal | undefined;
    let sendingSignal: AbortSignal | undefined;
    let reading = false;
    let reserving = false;

    function available(phase: ControlPhase) {
      if (retired.signal.aborted) throw new ControlError('canceled', phase);
      if (reading) {
        retired.abort();
        throw new ControlError('denied', phase);
      }
    }
    function read(phase: 'discover' | 'prepare') {
      available(phase);
      reading = true;
      try {
        const revision = readControlAuthority(readAuthority, instanceId, phase);
        if (retired.signal.aborted) throw new ControlError('canceled', phase);
        return revision;
      } finally {
        reading = false;
      }
    }
    function checkScope(phase: ControlPhase) {
      available(phase);
      if (openingSignal?.aborted || sendingSignal?.aborted) throw new ControlError('canceled', phase);
      try {
        if (directoryIdentity(cwd) !== identity) throw new ControlError('stale', phase);
      } catch { throw new ControlError('stale', phase); }
    }
    function checkSource(phase: ControlPhase) {
      checkScope(phase);
      if (source?.check) checkControlSource(source.check, phase);
      checkScope(phase);
    }

    async function discover(input: ControlDiscoveryInput): Promise<ControlDiscovery<M>> {
      available('discover');
      if (!source || state !== 'idle') throw new ControlError('reused', 'discover');
      state = 'discovering';
      const signal = input.signal ? AbortSignal.any([retired.signal, input.signal]) : retired.signal;
      cwd = input.workingDirectory;
      try {
        if (signal.aborted) throw new ControlError('canceled', 'discover');
        identity = directoryIdentity(cwd);
        authority = read('discover');
        const check = () => {
          if (signal.aborted) throw new ControlError('canceled', 'discover');
          if (read('discover') !== authority || directoryIdentity(cwd) !== identity) throw new ControlError('stale', 'discover');
          if (signal.aborted) throw new ControlError('canceled', 'discover');
        };
        check();
        const observed = await awaitSignal({ operation: source.discover({ workingDirectory: cwd, signal, check }), signal });
        const menu = snapshotControlData(observed.menu, CONTROL_MENU_BYTES);
        runtime = snapshotControlData(observed.runtime);
        check();
        discovery = Object.freeze({ kind: 'available', revision: randomUUID(), menu });
        discoveries.set(discovery, registered);
        state = 'discovered';
        return discovery;
      } catch (error) {
        state = 'closed';
        if (signal.aborted) throw new ControlError('canceled', 'discover');
        throw error;
      }
    }

    function prepare(input: ControlPreparation<M, S, F>): ControlResult<P, S, F> {
      available('prepare');
      if (!source || !discovery || discovery !== input.discovery || state !== 'discovered') throw new ControlError('reused', 'prepare');
      state = 'preparing';
      try {
        const sessionId = parseAgentSessionId(input.sessionId);
        if ('output' in input && input.output === undefined) throw new ControlError('invalid', 'prepare');
        const output = input.output === undefined ? undefined : prepareControlOutput(capability, input.output);
        const selection = snapshotControlData(input.selection);
        const required = snapshotControlData(input.requireBeforeInput === undefined ? [] : input.requireBeforeInput);
        if (!Array.isArray(required) || new Set(required).size !== required.length) throw new ControlError('invalid', 'prepare');
        for (const field of required as readonly F[]) {
          if (typeof field !== 'string' || !Object.hasOwn(schema.fields, field)) throw new ControlError('invalid', 'prepare');
          if (schema.fields[field].earliest !== 'before_input') throw new ControlError('unsupported', 'prepare', field);
        }
        if (read('prepare') !== authority) throw new ControlError('stale', 'prepare');
        checkSource('prepare');
        const { expiresAtMs } = input;
        const scope = Object.freeze({ instanceId, workingDirectory: cwd, sessionId });
        const approval = Object.freeze({}) as ControlApproval<P>;
        const admission = createControlAdmission({ scope, authority, approval, readAuthority, readApproval, expiresAtMs });
        const projectionInput = source.prepare({ menu: discovery.menu, sessionId, selection, requireBeforeInput: required,
          ...(output && { structuredOutput: output.scope }) });
        const { interactionMode, fields } = projectionInput;
        if (interactionMode !== 'default' && interactionMode !== 'plan') throw new ControlError('invalid', 'prepare');
        const projection = projectControlConfiguration(projectionInput.catalog, projectionInput.sessionConfiguration);
        const revision = randomUUID();
        let dispatchOutput: DispatchOutput | undefined;
        const observer = observeReceipt(schema, { proposalRevision: revision, launchId: randomUUID(), runtime,
          selection: fields, requireBeforeInput: required }, () => {
          if (state !== 'sending') throw new ControlError('denied', 'send');
          admission.reserveSend(() => {
            checkSource('send');
            if (output) {
              if (!dispatchOutput) throw new ControlError('mismatch', 'send');
              const checked = readControlInput(dispatchOutput, ['turnId', 'output']);
              if (checked.turnId !== turnId) throw new ControlError('mismatch', 'send');
              output.match(checked.output, 'send');
              checkScope('send');
            } else if (dispatchOutput !== undefined) throw new ControlError('unsupported', 'send');
          });
        });
        const proposal = Object.freeze({ version: 1 as const, provider: schema.provider, revision, discoveryRevision: discovery.revision,
          scope, runtime, selection, requireBeforeInput: required, expiresAtMs, ...(output && { structuredOutput: output.scope }) });
        const execution = Object.freeze({
          selection, sessionId, observer, expiresAtMs, approvalSignal: admission.approvalSignal,
          check() {
            const phase = state === 'sending' ? 'send' : 'open';
            checkScope(phase);
            admission.check(() => checkSource(phase), phase);
          },
          ...(output?.scope === 'session' && {
            checkSessionOutput(request: AgentStructuredOutputRequest) {
              if (state !== 'opening' || sessionOutputChecked) throw new ControlError('reused', 'open');
              admission.check(() => {
                checkSource('open');
                output.match(request, 'open');
                checkScope('open');
              });
              sessionOutputChecked = true;
            },
          }),
          reserveSend(sent?: Parameters<ControlExecution<S, F, P>['reserveSend']>[0], structured?: DispatchOutput) {
            if (state !== 'sending') throw new ControlError('denied', 'send');
            if (reserving) {
              admission.revoke();
              throw new ControlError('reused', 'send');
            }
            reserving = true;
            try {
              checkScope('send');
              dispatchOutput = structured;
              observer.dispatch(sent);
            } catch (error) {
              failed('send', error);
              throw error;
            } finally {
              dispatchOutput = undefined;
              reserving = false;
            }
          },
        });
        const launch = Object.freeze({ proposal, approval, interactionMode, configuration: projection.configuration,
          ...(output && { readOutput: output.read }), sessionConfiguration: projection.sessionConfiguration,
          receipt: observer.receipt, revoke: admission.revoke });
        if (read('prepare') !== authority) throw new ControlError('stale', 'prepare');
        checkScope('prepare');
        choice = { launch, admission, projection, execution, ...(output && { output }) };
        state = 'ready';
        return Object.freeze({ kind: 'ready', launch });
      } catch (error) {
        state = 'discovered';
        throw error;
      }
    }

    function failed(phase: 'open' | 'send' | 'observe', error: unknown) {
      if (!choice) return;
      choice.admission.revoke();
      const { observer } = choice.execution;
      const current = observer.receipt();
      if (phase === 'open' && retired.signal.aborted && current.send === 'prepared' && current.cleanup !== 'confirmed') {
        // Disposal can already owe the pending opening when its last native reply arrives.
        observer.refuse(controlReason('canceled', 'open'));
      } else if (current.send === 'prepared' && current.cleanup === 'pending') {
        observer.refuse(reason(error, phase === 'observe' ? 'send' : phase));
      } else if (current.send === 'dispatched') observer.uncertain();
      else if (phase === 'observe' && current.send === 'settled') observer.invalidate(reason(error, phase));
      state = 'closed';
    }
    function closing() {
      choice?.admission.revoke();
      // A consent callback can start cleanup during dispatch. The reservation will
      // record its refusal when the observer unwinds. Never interrupt that cleanup.
      if (reserving) return;
      // An opening can still receive proof of which reservation to close.
      // Its failure path seals the refusal after recording that ownership.
      if (state === 'sending' && choice?.execution.observer.receipt().send === 'prepared') {
        failed('send', new ControlError('canceled', 'send'));
      }
    }
    const hooks: ControlPortHooks = {
      output: () => choice?.output,
      catalog() {
        if (!choice || retired.signal.aborted) throw new ControlError('unavailable', 'open');
        return choice.projection.catalog;
      },
      claim(input) {
        if (!choice || state !== 'ready') throw new ControlError('reused', 'open');
        state = 'opening';
        try {
          const { scope } = choice.launch.proposal;
          const configuration = choice.projection.match(input.configuration);
          if (input.sessionId !== scope.sessionId || input.workingDirectory !== scope.workingDirectory
            || !configuration) throw new ControlError('mismatch', 'open');
          openingSignal = input.signal;
          checkScope('open');
          choice.admission.claim(() => checkSource('open'));
          return configuration;
        } catch (error) {
          failed('open', error);
          throw error;
        }
      },
      opened() {
        if (!choice || state !== 'opening') throw new ControlError('denied', 'open');
        if (choice.output?.scope === 'session' && !sessionOutputChecked) throw new ControlError('incomplete', 'open');
        choice.execution.check();
        openingSignal = undefined;
        state = 'opened';
      },
      begin(input) {
        if (!choice || state !== 'opened') throw new ControlError('reused', 'send');
        state = 'sending';
        try {
          if (input.interactionMode !== choice.launch.interactionMode) throw new ControlError('mismatch', 'send');
          turnId = input.turnId;
          sendingSignal = input.signal;
          if (input.deadlineAt !== undefined) choice.admission.limitTo(Date.parse(input.deadlineAt));
          choice.execution.check();
        } catch (error) {
          failed('send', error);
          throw error;
        }
      },
      failed,
      terminal(outcome) {
        if (!choice) return;
        const { observer } = choice.execution;
        if (choice.output && outcome === 'completed' && observer.receipt().send !== 'dispatched') {
          throw new ControlError('incomplete', 'observe');
        }
        if (observer.receipt().send === 'prepared') failed('send', new ControlError('unavailable', 'send'));
        else if (!observer.receipt().terminal && observer.receipt().send !== 'refused') observer.settle(outcome);
        state = 'closed';
      },
      cleanup(status) {
        const observer = choice?.execution.observer;
        if (observer && observer.receipt().cleanup !== status) observer.cleanup(status);
      },
      closing,
      retire() {
        closing();
        state = 'closed';
        retired.abort();
      },
      release() { if (instances.get(instanceId) === registered) instances.delete(instanceId); },
    };
    const registered = {
      discover, prepare,
      async materialize(definition: AgentProviderInstanceDefinition) {
        source = await spec.materialize(definition, () => {
          if (!choice || state === 'ready') throw new ControlError('denied', 'open');
          return choice.execution;
        });
        const instance = restrictControlPorts(source.instance, hooks, source.structuredOutput);
        capability = instance.capabilities.turns.structuredOutput;
        return instance;
      },
    };
    return registered;
  }

  const driver = Object.freeze({
    providerKey, supportsMultipleInstances: true,
    async materialize(definition: AgentProviderInstanceDefinition) {
      const id = parseAgentInstanceId(definition.instanceId);
      if (definition.providerKey !== providerKey || instances.has(id)) throw new ControlError('invalid', 'discover');
      const instance = registration(id);
      instances.set(id, instance);
      try {
        return await instance.materialize({ providerKey, instanceId: id, driverConfiguration: definition.driverConfiguration });
      } catch (error) {
        instances.delete(id);
        throw error;
      }
    },
  });
  return Object.freeze({
    driver,
    async discover(input: ControlDiscoveryInput): Promise<ControlDiscovery<M> | ControlUnavailable<F>> {
      try {
        const value = readControlInput(input, ['instanceId', 'workingDirectory', 'signal']);
        const instance = instances.get(value.instanceId);
        if (!instance) throw new ControlError('unavailable', 'discover');
        return await instance.discover(value);
      } catch (error) {
        return Object.freeze({ kind: 'unavailable', reason: reason(error, 'discover') });
      }
    },
    prepare(input: ControlPreparation<M, S, F>) {
      try {
        const value = readControlInput(input, ['sessionId', 'discovery', 'selection', 'expiresAtMs', 'requireBeforeInput', 'output']);
        const instance = discoveries.get(value.discovery);
        if (!instance) throw new ControlError('stale', 'prepare');
        return instance.prepare(value);
      } catch (error) { return reject(error); }
    },
  });
}
