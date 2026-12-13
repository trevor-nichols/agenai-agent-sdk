// ------------------------------------------------------------------------------------------------
//                publicRecording.ts - Replay a Grok recording through the public driver and reader
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseAgentEnvironmentId, parseAgentSessionId, parseAgentTurnId, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { GrokBuildProviderOptions } from '@agen-ai/provider-grok-build';
import { replayGrokBuildTurn, type GrokBuildJson, type GrokBuildPeerMessage } from '@agen-ai/provider-grok-build/testing';
import { type CorpusFixture, object } from './nativeCorpus.js';
import { createGrokBuildAdapterHarness, grokBuildSessionContext, grokBuildTurnCommand } from './grokBuildAdapterTestHarness.js';
import { createReplayWire, type RecordedResponse, type WireExpectation } from './replayWire.js';

export const FOLLOWUP = 'Known text in the follow-up turn.';

function choose(request: AgentRequest, preferredOption?: number): AgentRequestResolution {
  if (request.requestKind === 'approval') {
    const option = (preferredOption === undefined ? undefined : request.options[preferredOption]) ?? request.options.find(({ optionId }) => optionId === 'allow-once' || optionId === 'approve') ?? request.options[0]!;
    return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
  }
  const field = request.fields[0]!;
  if (field.kind !== 'single_select') return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' };
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ kind: 'single_select', fieldId: field.fieldId, value: field.options[0]!.value }] };
}

export async function replayPublicGrokRecording(fixture: CorpusFixture, options: {
  readonly provider?: GrokBuildProviderOptions;
  readonly interactionMode?: 'plan';
  readonly checkInstance?: boolean;
  readonly temporaryDirectory?: string;
  readonly catalogReadOnly?: boolean;
  readonly observationTimeoutMs?: number;
  readonly additiveWire?: boolean;
  readonly wireMarker?: WireExpectation;
  readonly responseEnvelope?: { readonly response: RecordedResponse; readonly value: string };
  readonly sessionInfoFallback?: GrokBuildJson;
  readonly fragmentCredential?: string;
  readonly interruptStopReason?: string;
  readonly preferredOption?: { readonly request: number; readonly option: number };
} = {}) {
  let promptCount = 0;
  let cwd = '';
  let sessionInfoReads = 0;
  const fork = object(fixture.fork);
  const forkParameters = object(fork.params);
  const output: AgentProviderOutput[] = [];
  const publicReads: unknown[] = [];
  const diagnostics: ProviderDiagnostic[] = [];
  const cancelReceived = Promise.withResolvers<void>();
  const steerReceived = Promise.withResolvers<void>();
  const reverse: Array<Pick<GrokBuildPeerMessage, 'result' | 'error'>> = [];
  const nativeMenus: Array<Array<readonly [GrokBuildJson | undefined, GrokBuildJson | undefined, GrokBuildJson | undefined]>> = [];
  const additiveErrors: unknown[] = [];
  const wire = createReplayWire({ ...options, promptError: fixture.promptError });
  const failures: unknown[] = [];
  const withWorkspace = (value: GrokBuildJson): GrokBuildJson =>
    JSON.parse(JSON.stringify(value).replaceAll('{{WORKSPACE}}', cwd).replaceAll('{{WORKSPACE_KEY}}', encodeURIComponent(cwd))) as GrokBuildJson;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    temporaryDirectory: options.temporaryDirectory,
    provider: {
      limits: { cancelGraceMs: options.interruptStopReason ? 1_000 : 50, requestTimeoutMs: 1_000 }, now: () => new Date(0), ...options.provider,
      onDiagnostic(diagnostic) {
        diagnostics.push(diagnostic);
        options.provider?.onDiagnostic?.(diagnostic);
      },
      ...(wire.needed ? { processFactory(launch) { return wire.apply(harness.peer.processFactory(launch)); } } : {}),
    },
    script: {
      onCancel: () => cancelReceived.resolve(),
      ...(fixture.initialize === undefined ? {} : { initialize() { return withWorkspace(fixture.initialize!); } }),
      ...(fixture.sessionNew !== undefined ? { sessionNew: fixture.sessionNew }
        : typeof forkParameters.sourceSessionId === 'string' ? { sessionNew: { sessionId: forkParameters.sourceSessionId } }
        : options.interactionMode === 'plan' ? { sessionNew: {
          sessionId: 'public-plan-recording',
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
        } } : {}),
      onRequest(message, _notify, request): GrokBuildJson | Promise<GrokBuildJson> | undefined {
        if (message.method === 'initialize' && fixture.initialize !== undefined) wire.correlateResponse(message.id, ['initialize']);
        if (message.method === 'session/new' && fixture.sessionNew !== undefined) wire.correlateResponse(message.id, ['sessionNew']);
        if (fixture.surface && message.method === 'session/new') {
          return request('_x.ai/folder_trust/request', withWorkspace(fixture.surface.trust)).then((answer) => {
            reverse.push({ result: answer.result, error: answer.error });
            return { sessionId: 'public-surface-recording' };
          });
        }
        if (fixture.surface && message.method === '_x.ai/interject') {
          wire.correlateResponse(message.id, ['surface', 'steer']);
          steerReceived.resolve();
          return fixture.surface.steer;
        }
        if (fixture.surface && message.method === '_x.ai/skills/list') {
          wire.correlateResponse(message.id, ['surface', 'skills']);
          return withWorkspace(fixture.surface.skills);
        }
        if (message.method === '_x.ai/billing') {
          wire.correlateResponse(message.id, ['examples', 'exactNativeOutput']);
          return fixture.examples?.exactNativeOutput;
        }
        if (message.method === '_x.ai/session/info' && fixture.sessionInfo) {
          const index = sessionInfoReads++;
          if (index >= fixture.sessionInfo.length) {
            // Synthetic follow-up reads no longer correspond to a recorded response.
            return withWorkspace(options.sessionInfoFallback ?? fixture.sessionInfo.at(-1)!);
          }
          wire.correlateResponse(message.id, ['sessionInfo', index]);
          return withWorkspace(fixture.sessionInfo[index]!);
        }
        if (message.method === '_x.ai/session/fork' && fork.result !== undefined) {
          wire.correlateResponse(message.id, ['fork', 'result']);
          return withWorkspace(fork.result);
        }
        if (message.method !== 'session/set_config_option' || fixture.setReasoningEffort === undefined) return;
        const value = object(message.params).value;
        if (value === 'low') {
          wire.correlateResponse(message.id, ['setReasoningEffort']);
          return withWorkspace(fixture.setReasoningEffort);
        }
      },
      async onPrompt(turn) {
        const first = promptCount++ === 0;
        if (first && fixture.surface) {
          turn.notify('session/update', { sessionId: 'public-surface-recording',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for steering.' } } });
          await steerReceived.promise;
          return { stopReason: 'end_turn' };
        }
        if (first && fixture.promptError !== undefined) {
          wire.correlateResponse(turn.prompt.id, ['promptError']);
          return { stopReason: 'end_turn', _meta: { fixturePromptError: true } };
        }
        if (first && options.interruptStopReason) {
          turn.notify('session/update', { sessionId: object(turn.prompt.params).sessionId!, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Text before interruption.' },
          } });
          await cancelReceived.promise;
          return { stopReason: options.interruptStopReason };
        }
        if (first && fixture.turn) {
          wire.correlateResponse(turn.prompt.id, ['turn', fixture.turn.findIndex((step) => 'response' in step), 'response']);
          if (options.additiveWire) {
            turn.notify('session/future_public_replay', { sessionId: object(turn.prompt.params).sessionId! });
            additiveErrors.push((await turn.request('$/future_public_replay', {})).error);
          }
          return replayGrokBuildTurn(turn,
            withWorkspace([...fixture.turn] as GrokBuildJson) as unknown as typeof fixture.turn,
            (request, { result, error }) => {
              reverse.push({ result, error });
              const menu = object(request.params).options;
              if (request.method === 'session/request_permission' && Array.isArray(menu)) nativeMenus.push(menu.map((entry) => {
                const { optionId, name, description } = object(entry);
                return [optionId, name, description];
              }));
            });
        }
        turn.notify('session/update', { sessionId: object(turn.prompt.params).sessionId!, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: FOLLOWUP },
        } });
        return { stopReason: 'end_turn' };
      },
    },
  });
  cwd = harness.workspaceRoot;
  let surfaceSession: import('@agen-ai/agent-runtime').AgentProviderSession | undefined;
  let observedRequests = 0;
  try {
    const instance = await harness.instance;
    if (options.checkInstance) {
      for (const read of [() => instance.checkReadiness(), () => instance.authenticationState?.read(),
        () => instance.configuration?.listConfiguration()]) {
        try { publicReads.push(await read()); } catch (error) { failures.push(error); }
      }
    }
    if (fixture.examples?.exactNativeOutput) {
      assert.equal(instance.accountQuota.kind, 'query_and_observe');
      publicReads.push(await instance.accountQuota.query({ signal: AbortSignal.timeout(3_000) }));
    }
    const session = fixture.surface ? await (async () => {
      const context = grokBuildSessionContext(undefined, cwd);
      assert.equal(instance.environment.kind, 'read');
      publicReads.push(await instance.environment.readEnvironment({
        workingDirectory: context.workingDirectory, configuration: context.configuration,
        environmentId: parseAgentEnvironmentId('credential-catalog'),
        signal: AbortSignal.timeout(5_000),
      }));
      return instance.adapter.createSession({ ...context, onBindingCreated() {},
        interactions: { async onRequest(interaction) {
          assert.equal(interaction.request.kind, 'decision');
          publicReads.push(interaction.request);
          publicReads.push(await interaction.respond({ kind: 'decision', choiceId: interaction.request.choices[0].choiceId }));
        } },
      });
    })() : await harness.createSession();
    if (fixture.surface) surfaceSession = session;
    publicReads.push(session.binding);
    if (fixture.setReasoningEffort) {
      try {
        assert.equal(session.configuration.kind, 'selectable');
        const catalog = await session.configuration.listConfiguration();
        publicReads.push(catalog);
        if (!options.catalogReadOnly) {
          const field = catalog.fields.find(({ key }) => key === 'reasoning_effort');
          assert.ok(field, 'recorded selector is readable');
          publicReads.push(await session.configuration.applyConfigurationSelection({ selection: {
            key: 'reasoning_effort', expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
            value: { fieldKind: 'single_select', optionId: 'low' },
          } }));
        }
      } catch (error) { failures.push(error); }
    }
    const command = grokBuildTurnCommand();
    for (const turn of [{ ...command, interactionMode: options.interactionMode ?? command.interactionMode },
      { ...command, turnId: parseAgentTurnId('recorded-followup') }]) {
      const execution = session.startTurn({ ...turn, ...(options.observationTimeoutMs
        ? { signal: AbortSignal.timeout(options.observationTimeoutMs) } : {}) });
      let interrupt: Promise<unknown> | undefined;
      let steered = false;
      for await (const entry of execution.outputs) {
        output.push(entry);
        if (entry.kind !== 'event') continue;
        if (options.interruptStopReason && turn.turnId === command.turnId && entry.event.type === 'content.delta' && !interrupt) {
          assert.equal(session.interruption.kind, 'supported');
          interrupt = Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }));
        }
        if (fixture.surface && !steered && turn.turnId === command.turnId && entry.event.type === 'content.delta') {
          steered = true;
          assert.equal(session.steering.kind, 'supported');
          publicReads.push(await session.steering.steerTurn({ ...turn, parts: [{ type: 'text', text: 'Continue the test.' }] }));
        }
        if (entry.event.type === 'request.opened') {
          const preferred = options.preferredOption?.request === observedRequests++ ? options.preferredOption.option : undefined;
          publicReads.push(await execution.resolveRequest({ resolution: choose(entry.event.payload.request, preferred) }));
        }
      }
      if (interrupt) publicReads.push(await interrupt);
    }
    if (fixture.fork) {
      const completion = output.find((entry) => entry.kind === 'event' && entry.event.type === 'turn.completed');
      const historyAnchor = completion?.kind === 'event' && completion.event.providerRefs?.historyAnchor;
      if (historyAnchor && instance.adapter.branching.kind === 'through_turn') {
        const workingDirectory = join(cwd, 'child-workspace');
        await mkdir(workingDirectory);
        const context = grokBuildSessionContext(undefined, cwd);
        const child = await instance.adapter.branching.branchSession({
          ...context, sessionId: parseAgentSessionId('recorded-fork-target'), workingDirectory,
          source: { sessionId: context.sessionId, binding: session.binding, throughTurn: { turnId: command.turnId, historyAnchor } },
          onBindingCreated(binding) { publicReads.push(binding); },
        });
        try { publicReads.push(child.binding); } finally { await child.close({ reason: 'idle' }); }
      }
    }
  } catch (error) {
    failures.push(error);
  } finally {
    try { await surfaceSession?.close({ reason: 'idle' }); } catch (error) { failures.push(error); }
    try { await harness.cleanup(); } catch (error) { failures.push(error); }
  }
  const effects = harness.peer.received.filter(({ method }) => method && [
    'session/set_config_option', 'session/cancel', 'session/set_mode', '$/cancel_request', '_x.ai/session/fork', '_x.ai/interject',
  ].includes(method)).map(({ method, params }) => [method, JSON.parse(JSON.stringify(params ?? null).replaceAll(cwd, '{{WORKSPACE}}')) as GrokBuildJson]);
  wire.assertObserved();
  return { output, publicReads, effects, reverse, failures, diagnostics, cwd, nativeMenus, additiveErrors,
    envelopes: wire.envelopes(), launches: harness.peer.launches.length, promptCount };
}
