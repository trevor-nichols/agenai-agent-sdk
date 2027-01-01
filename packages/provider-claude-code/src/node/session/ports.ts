// ------------------------------------------------------------------------------------------------
//                ports.ts - The provider session the runtime validates (B4, D7, D9 of MS011)
// ------------------------------------------------------------------------------------------------

import type { AgentCollaborationNode, AgentSessionBinding, AgentSessionId } from '@agen-ai/agent-protocol';
import { claudeCodePublishedValue } from '../credentials.js';
import { claudeCodeProviderFitted } from '../fit.js';
import { createClaudeCodeEventOutput } from '../turn/publication.js';
import type { AgentProviderOperationResult, AgentProviderSession } from '@agen-ai/agent-runtime';

import { CLAUDE_CODE_CONFIGURATION_FIELDS, CLAUDE_CODE_DEFAULT_OPTION_ID } from '../../index.js';
import {
  claudeCodeConfigurationCatalog, claudeCodeNativeOption, claudeCodeNativeOptions, claudeCodeSelectedOption,
  type ClaudeCodeCatalogSources, type ClaudeCodeSelections,
} from '../configuration.js';
import { claudeCodeError } from '../errors.js';
import { createClaudeCodeCompaction } from '../ports/compaction.js';
import { createClaudeCodeContextUsageSampler, withClaudeCodeContextUsage, type ClaudeCodeContextUsageBound } from '../ports/contextUsage.js';
import { createClaudeCodeSessionEnvironment } from '../ports/environment.js';
import type { NativeRecord } from '../sdk/contracts.js';
import { claudeCodeCleanupResult } from './core.js';
import type { ClaudeCodeRuntime } from './runtime.js';
import { stopClaudeCodeSubagent } from './subagentStop.js';

export interface ClaudeCodeSessionPortsInput {
  readonly runtime: ClaudeCodeRuntime;
  readonly sessionId: AgentSessionId;
  readonly binding: AgentSessionBinding;
  readonly selections: ClaudeCodeSelections;
  readonly models: () => readonly NativeRecord[];
  readonly permissionModes: readonly string[];
  readonly root: boolean;
  readonly onModels: (models: readonly NativeRecord[]) => void;
  readonly contextUsage: ClaudeCodeContextUsageBound;
}

const failed = (code: string, message: string): AgentProviderOperationResult =>
  ({ status: 'failed', error: claudeCodeError(code, message, 'invalid_request') });

const FIELD_KEYS = new Set<string>(Object.values(CLAUDE_CODE_CONFIGURATION_FIELDS));

export function createClaudeCodeSessionPorts(input: ClaudeCodeSessionPortsInput): AgentProviderSession {
  const { runtime } = input;
  const selections: ClaudeCodeSelections = { ...input.selections };
  const contextUsage = createClaudeCodeContextUsageSampler(runtime, input.sessionId, input.contextUsage);
  let revision = 1;
  let warnedDefault = false;
  const sources = (): ClaudeCodeCatalogSources => ({
    models: input.models(), permissionModes: input.permissionModes, root: input.root, revision, selections,
    effective: { ...(runtime.state.model ? { model: runtime.state.model } : {}),
      ...(runtime.state.permissionMode ? { permissionMode: runtime.state.permissionMode } : {}),
      ...(runtime.state.effort !== undefined ? { effort: runtime.state.effort } : {}) },
  });

  /** `native` is the raw value the option id aliases; every native call and decision uses it. */
  async function apply(key: string, native: string, signal?: AbortSignal): Promise<AgentProviderOperationResult> {
    // Refused because the session stopped: the application sees the session's stop.
    const closed = () => { const stop = runtime.stopped(); return failed(stop.reasonCode, stop.message); };
    if (!runtime.connection?.query || runtime.status !== 'open') return closed();
    const unconfirmed = (): AgentProviderOperationResult => ({ status: 'accepted',
      outputs: [createClaudeCodeEventOutput({
        context: { sessionId: input.sessionId }, occurredAt: runtime.now().toISOString(),
        event: { type: 'runtime.warning', payload: { code: 'claude_code_setting_unconfirmed',
          message: claudeCodeProviderFitted('Claude Code did not confirm the setting.') } },
      })] });
    const reset = native === CLAUDE_CODE_DEFAULT_OPTION_ID;
    try {
      if (key === CLAUDE_CODE_CONFIGURATION_FIELDS.model) {
        const written = await runtime.owned('model', (control) => control.setModel(reset ? undefined : native), signal);
        if (written === 'closed') return closed();
        // Sent and unanswered: it may yet apply, so it is accepted, never reported refused.
        if (written === 'unanswered') return unconfirmed();
        if (reset) delete selections.model; else selections.model = native;
      } else if (key === CLAUDE_CODE_CONFIGURATION_FIELDS.effort) {
        const written = await runtime.owned('effort', (control) => control.applyFlagSettings({ effortLevel: reset ? null : native as never }), signal);
        if (written === 'closed') return closed();
        // Sent and unanswered: it may yet apply, so it is accepted, never reported refused.
        if (written === 'unanswered') return unconfirmed();
        if (reset) delete selections.effort; else selections.effort = native;
      } else {
        const target = reset ? runtime.state.initialPermissionMode : native;
        // The member's once Claude shows it applied: a plan turn running now writes nothing back over it, and a refusal changes nothing.
        // Answered success with no change shown within the grace, it was sent and may yet apply: accepted, never completed.
        // The caller's abort ends only its wait: the write goes on, and its outcome is reported once it settles.
        const answer = target === undefined ? 'accepted'
          : await runtime.selectMode(target, signal);
        if (answer === 'unconfirmed') return unconfirmed();
        if (answer === 'closed') return closed();
        if (answer !== 'accepted') return failed('claude_code_configuration_not_applied', 'Claude Code did not apply the setting.');
        if (reset) delete selections.permissionMode; else selections.permissionMode = native;
        if (reset && target === undefined && !warnedDefault) {
          warnedDefault = true;
          revision += 1;
          return { status: 'completed', outputs: [createClaudeCodeEventOutput({
            context: { sessionId: input.sessionId }, occurredAt: runtime.now().toISOString(),
            event: { type: 'runtime.warning', payload: { code: 'claude_default_not_restored',
              message: claudeCodeProviderFitted('Claude Code keeps the current permission mode: a resumed session does not report its own default.') } },
          })] };
        }
      }
    } catch {
      return failed('claude_code_configuration_not_applied', 'Claude Code did not apply the setting.');
    }
    revision += 1;
    return { status: 'completed' };
  }

  return Object.freeze({
    get binding() { return input.binding; },
    startTurn: (turn) => withClaudeCodeContextUsage(runtime.startTurn(turn), contextUsage, turn.signal),
    interruption: {
      kind: 'supported',
      async interruptTurn(request) {
        const outcome = await runtime.interrupt(request.turnId, request.signal);
        if (outcome !== 'failed') return { status: outcome };
        // Refused because the session stopped: the application sees the session's stop.
        if (runtime.status !== 'open') {
          const stop = runtime.stopped();
          return { status: 'failed', error: claudeCodeError(stop.reasonCode, stop.message, 'provider') };
        }
        return { status: 'failed', error: claudeCodeError('claude_code_turn_not_running', 'No Claude Code turn is running.', 'invalid_request') };
      },
    },
    steering: { kind: 'supported', steerTurn: (request) => runtime.steer(request.turnId, request.parts, request.signal) },
    configuration: {
      kind: 'selectable',
      listConfiguration: (request) => {
        request?.signal?.throwIfAborted();
        return claudeCodeConfigurationCatalog(sources());
      },
      async applyConfigurationSelection(request) {
        request.signal?.throwIfAborted();
        if (runtime.controlled) return failed('claude_code_configuration_fixed', 'The approved settings apply to one fresh session.');
        const optionId = claudeCodeSelectedOption(request.selection);
        if (optionId === undefined) return failed('claude_code_configuration_value_invalid', 'Claude Code settings are single choices.');
        const key = request.selection.key;
        if (!FIELD_KEYS.has(key)) return failed('claude_code_configuration_unknown', 'Claude Code has no such setting.');
        const native = claudeCodeNativeOption(optionId, claudeCodeNativeOptions(sources())[key as keyof ReturnType<typeof claudeCodeNativeOptions>]);
        if (native === undefined) return failed('claude_code_configuration_value_invalid', 'Claude Code does not offer that value.');
        runtime.observe(request.onProviderExecutionStarted);
        request.signal?.throwIfAborted();
        return apply(key, native, request.signal);
      },
    },
    operations: createClaudeCodeCompaction(runtime, contextUsage),
    managedContent: { kind: 'unsupported' },
    environment: createClaudeCodeSessionEnvironment(runtime),
    collaboration: {
      kind: 'supported',
      spawnCollaboration() {
        throw new Error('Claude Code spawns its own subagents; the provider offers no spawn control.');
      },
      async controlCollaboration(request) {
        request.signal?.throwIfAborted();
        const control = request.control;
        const found = runtime.graph.find(control.collaborationId);
        if (!found) throw new Error('This Claude Code subagent is not known to the session.');
        runtime.observe(request.onProviderExecutionStarted);
        request.signal?.throwIfAborted();
        if (control.action === 'inspect') return claudeCodePublishedValue<AgentCollaborationNode>(found.node);
        if (control.action === 'stop') {
          return stopClaudeCodeSubagent(runtime, found.taskId, found.node, request.signal).then((node) => claudeCodePublishedValue<AgentCollaborationNode>(node));
        }
        throw new Error('Claude Code offers no such subagent control.');
      },
    },
    generatedResources: { kind: 'unsupported' },
    close: (request) => claudeCodeCleanupResult(runtime.close(false, request?.signal)),
  } satisfies AgentProviderSession);
}
