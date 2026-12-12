// ------------------------------------------------------------------------------------------------
//                eventPolicy.ts - OpenCode event types and values the provider knows; others ignored and reported (D36)
// ------------------------------------------------------------------------------------------------

import { reasonDiagnostic, type OpenCodeDiagnostic, type OpenCodeFailureReporter } from '../diagnostics.js';
import { openCodeNativeShapeDiagnostics } from '../nativeShapeDiagnostics.js';
import { openCodeAskedRequest } from '../requestLedger.js';
import { openCodeUnknownValues } from '../tolerance.js';
import { isOpenCodeContentEvent } from './content.js';
import type { OpenCodeEvent } from './stream.js';
import { isOpenCodeToolEvent } from './tools.js';

/**
 * Events the provider acts on besides text, reasoning and tools: the stream handshake, the session tree, the prompt's
 * delivery or cancellation, executions, steps, retries and usage, compaction, permission and question requests,
 * warnings and degraded-state notices, the shells a command runs in, and a changed integration catalog or reloaded
 * configuration, which the credential set reads again.
 */
const HANDLED = new Set([
  'server.connected', 'session.created', 'session.deleted', 'session.inbox.delivered', 'session.inbox.cancelled', 'session.retry.scheduled',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.step.started', 'session.step.ended', 'session.usage.updated',
  'session.compaction.started', 'session.compaction.delta', 'session.compaction.ended', 'session.compaction.failed',
  'permission.asked', 'permission.replied', 'form.created', 'form.replied', 'form.cancelled',
  'session.step.failed', 'session.status', 'tui.toast.show', 'location.shutdown', 'mcp.status.changed',
  'shell.created', 'shell.exited', 'integration.updated', 'config.updated',
]);

/**
 * Every other event type OpenCode 2.2.5 documents, which the provider leaves alone: catalog and state notices it reads
 * again itself, echoes of its own prompts, selections, forks, reverts and markers, another client's session management,
 * step progress and statuses the execution events settle, OpenCode's terminals, TUI and self-updater, and the Agent
 * Protocol gaps the native surface inventory records (artifacts, synthetic text, skill activations, user shells).
 */
const IGNORED = new Set([
  'agent.updated', 'command.updated', 'mcp.resources.changed', 'model.updated',
  'plugin.updated', 'project.updated', 'provider.updated', 'reference.updated', 'skill.updated', 'vcs.branch.updated',
  'websearch.updated', 'models-dev.refreshed', 'artifact.updated', 'credential.updated', 'credential.switched',
  'worktree.updated', 'worktree.resolved', 'filesystem.changed', 'installation.updated', 'installation.update-available',
  'session.agent.selected', 'session.model.selected', 'session.instructions.updated', 'session.renamed', 'session.inbox.enqueued',
  'session.inbox.delivery.changed', 'session.forked', 'session.revert.staged', 'session.revert.committed', 'session.revert.cleared',
  'session.metadata.updated', 'session.moved', 'session.viewed', 'session.archived', 'session.unarchived', 'session.permissions',
  'session.synthetic', 'session.skill.activated', 'session.shell.started', 'session.shell.ended',
  'session.step.streamed', 'session.idle',
  'shell.deleted', 'pty.created', 'pty.updated', 'pty.exited', 'pty.deleted',
  'persistent-pty.added', 'persistent-pty.updated', 'persistent-pty.removed',
  'tui.command.execute', 'tui.prompt.append', 'tui.session.select',
]);

/** Distinct unknown types one instance reports; past it they are still ignored, unreported. */
const REPORTED_TYPES_LIMIT = 64;
const PLAIN_TYPE = /^[A-Za-z][A-Za-z0-9_.-]{0,159}$/u;

function isKnown(type: string): boolean {
  return HANDLED.has(type) || IGNORED.has(type) || isOpenCodeContentEvent(type) || isOpenCodeToolEvent(type);
}

export interface OpenCodeEventPolicy {
  readonly reportFraming: (reasonCode: 'opencode_event_fragment_discarded' | 'opencode_transport_capacity') => void;
  readonly observeEnvelope: (type: string, envelope: Readonly<Record<string, unknown>>) => void;
  /**
   * False for a type the provider does not know: the event never reaches a handler, so a type missing here is never
   * handled. An admitted event is reported once per position where it holds a value the provider does not know.
   */
  readonly admit: (event: OpenCodeEvent) => boolean;
}

/**
 * One per instance: each unknown type, and each position seen holding an unknown value, is reported once with no event
 * content, however many servers deliver it. A value's diagnostic names the position (`valuePath`), never the value.
 */
export function createOpenCodeEventPolicy(failures: OpenCodeFailureReporter): OpenCodeEventPolicy {
  const reported = new Set<string>();
  const positions = new Set<string>();
  const shapes = openCodeNativeShapeDiagnostics(failures);
  const report = (diagnostic: OpenCodeDiagnostic) => failures.report({ reasonCode: diagnostic.reasonCode, diagnostics: async () => diagnostic });
  return Object.freeze({
    observeEnvelope: shapes.event,
    reportFraming: (reasonCode: Parameters<OpenCodeEventPolicy['reportFraming']>[0]) => report(reasonDiagnostic(reasonCode)),
    admit(event: OpenCodeEvent) {
      const { type } = event;
      if ((type === 'permission.asked' || type === 'form.created') && !openCodeAskedRequest(event)) {
        report(reasonDiagnostic('opencode_request_unreadable'));
        return false;
      }
      if (isKnown(type)) {
        for (const valuePath of openCodeUnknownValues(event)) {
          if (positions.has(valuePath)) continue;
          positions.add(valuePath);
          report(Object.freeze({ ...reasonDiagnostic('opencode_value_unrecognized'), valuePath }));
        }
        return true;
      }
      if (!reported.has(type) && reported.size < REPORTED_TYPES_LIMIT) {
        reported.add(type);
        report(Object.freeze({ ...reasonDiagnostic('opencode_event_unrecognized'), ...(PLAIN_TYPE.test(type) ? { eventType: type } : {}) }));
      }
      return false;
    },
  });
}
