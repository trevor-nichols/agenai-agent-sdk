// ------------------------------------------------------------------------------------------------
//                cliPeer.ts - An SDK recording as Claude Code's own stdout stream (checklists 10, 12)
// ------------------------------------------------------------------------------------------------
// The SDK recordings hold what the SDK yielded and the callbacks it made. This turns each back into
// what Claude Code writes on stdout: message frames verbatim, the control_request envelopes the SDK
// turns into canUseTool and onElicitation calls (the SDK's own field mapping, inverted), cancel
// requests, the initialize and read responses, and the session_state_changed and keep_alive frames the
// SDK consumes itself. tests/mechanicalEnvelopeReplay.test.ts checks that the real SDK, reading these
// frames, yields every recorded message and makes every recorded callback with the recorded arguments.

import type { ClaudeCodeFixtureEvent, ClaudeCodeSdkFixture, ScriptedClaudeCodeExecutableBehavior } from '@agen-ai/provider-claude-code/testing';

export type Peer = NonNullable<ScriptedClaudeCodeExecutableBehavior['peer']>;
export type PeerStep = Peer['steps'][number];

/** How Claude Code ends where its recording failed: killed by SIGKILL when the recorded error names it, else with exit code 1. */
export const recordedExit = (message: unknown): { kill: 'SIGKILL' } | { exit: 1 } =>
  (/SIGKILL/u.test(String(message)) ? { kill: 'SIGKILL' } : { exit: 1 });

/** Query methods whose recorded call waits for the provider, with the control subtype the SDK sends. */
export const CONTROL_SUBTYPES: Readonly<Record<string, string>> = {
  interrupt: 'interrupt', setPermissionMode: 'set_permission_mode', setModel: 'set_model',
  applyFlagSettings: 'apply_flag_settings', stopTask: 'stop_task', cancelAsyncMessage: 'cancel_async_message',
};

/** Reads answered by a control request, and the response field the SDK returns (`.response` or a member of it). */
const READ_SUBTYPES: Readonly<Record<string, readonly [subtype: string, wrap: (result: unknown) => unknown]>> = {
  mcpServerStatus: ['mcp_status', (result) => ({ mcpServers: result })],
  contextUsage: ['get_context_usage', (result) => result],
  usage: ['get_usage', (result) => result],
};

/** canUseTool options -> can_use_tool request fields: the SDK's processControlRequest mapping, inverted. */
const PERMISSION_FIELDS: Readonly<Record<string, string>> = {
  suggestions: 'permission_suggestions', blockedPath: 'blocked_path', decisionReason: 'decision_reason',
  decisionReasonType: 'decision_reason_type', decisionReasonCode: 'decision_reason_code', serverPolicyAskOnly: 'server_policy_ask_only',
  title: 'title', displayName: 'display_name', description: 'description', defaultToNo: 'default_to_no',
  suppressAlwaysAllowRule: 'suppress_always_allow_rule', toolUseID: 'tool_use_id', agentID: 'agent_id', plugin: 'plugin',
  requiresUserInteraction: 'requires_user_interaction', serverPrompt: 'server_prompt', computerFolder: 'computer_folder',
};
const ELICITATION_FIELDS: Readonly<Record<string, string>> = {
  serverName: 'mcp_server_name', message: 'message', mode: 'mode', url: 'url', elicitationId: 'elicitation_id',
  requestedSchema: 'requested_schema', title: 'title', displayName: 'display_name', description: 'description',
};

function renamed(source: Readonly<Record<string, unknown>>, fields: Readonly<Record<string, string>>, nested: Readonly<Record<string, (value: never) => readonly [string, unknown]>>) {
  const request: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'requestId' || key === 'signal') continue;
    const mapped = fields[key] ? [fields[key], value] as const : nested[key]?.(value as never);
    if (!mapped) throw new Error(`No Claude Code wire field is known for the recorded SDK field ${key}.`);
    request[mapped[0]] = mapped[1];
  }
  return request;
}

const PERMISSION_NESTED = {
  mcpServer: (value: { name: string; source?: string }) => ['mcp_server', value] as const,
  matchedAskRule: (value: { source: string; toolName: string; ruleContent?: string }) => ['matched_ask_rule', {
    source: value.source, tool_name: value.toolName, ...(value.ruleContent === undefined ? {} : { rule_content: value.ruleContent }),
  }] as const,
};

/** What the scripted SDK answers for initializationResult(), so both replays start from the same document. */
function initialization(events: readonly ClaudeCodeFixtureEvent[]): Record<string, unknown> {
  const recorded = events.find((event) => event.kind === 'client_result' && event.action === 'initializationResult');
  if (recorded) return recorded.result as Record<string, unknown>;
  const init = events.find((event) => event.kind === 'message' && (event.message as { subtype?: string }).subtype === 'init')
    ?.message as Record<string, unknown> | undefined;
  return {
    commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {},
    ...(init ? { claude_code_version: init.claude_code_version, current_permission_mode: init.permissionMode, capabilities: init.capabilities } : {}),
  };
}

const response = (subtype: string, call: number, payload: unknown) => ({
  type: 'control_response', response: { subtype: 'success', request_id: `recorded-${subtype}-${call}`, response: payload },
});

export interface PeerRecording {
  readonly behavior: ScriptedClaudeCodeExecutableBehavior & { readonly peer: Peer };
  /** Per step: the recorded event index it came from, or -1 for a frame the SDK consumes itself. */
  readonly origins: readonly number[];
}

export function peerFromRecording(fixture: ClaudeCodeSdkFixture): PeerRecording {
  const events = fixture.events;
  if (events.some((event) => event.kind === 'error' && event.phase === 'start')) {
    return { behavior: { exitAtStartup: 1, peer: { steps: [], responses: {} } }, origins: [] };
  }
  const steps: PeerStep[] = [];
  const origins: number[] = [];
  const responses: Record<string, unknown[]> = { initialize: [response('initialize', 0, initialization(events))] };
  const sessionId = events.map((event) => (event.message as { session_id?: unknown } | undefined)?.session_id)
    .find((value): value is string => typeof value === 'string' && value.length > 0) ?? '';
  let states = 0;
  const add = (step: PeerStep, origin: number) => { steps.push(step); origins.push(origin); };
  const state = (value: string) => add({ write: { type: 'system', subtype: 'session_state_changed', state: value, sdk_host_only: true,
    uuid: `00000000-0000-4000-8000-9${String(states++).padStart(11, '0')}`, session_id: sessionId } }, -1);
  const requestIds = new Map<number, string>();
  add({ write: { type: 'keep_alive', startup_mark: 'runHeadless_entry' } }, -1);
  /** Recorded mode reports written ahead of the control call recorded before them (see the control step below). */
  const early = new Set<number>();
  events.forEach((event, index) => {
    if (early.has(index)) return;
    const action = String(event.action ?? '');
    const method = action.split(':')[0]!;
    if (event.kind === 'message') {
      add({ write: event.message }, index);
      if ((event.message as { type?: string }).type === 'result') state('idle');
    } else if (event.kind === 'client' && action === 'push_user') {
      add({ awaitUser: (event.message as { uuid?: string } | undefined)?.uuid ?? null }, index);
      state('running');
    } else if (event.kind === 'client' && CONTROL_SUBTYPES[method]) {
      // Claude reports a mode change right after its answer, whatever the client asks next: a recorded report the SDK delivered after
      // this call reports an earlier write, so Claude writes it before this call arrives. One naming this call's own mode may be its report.
      const argument = action.split(':')[1];
      const own = method === 'setPermissionMode' && argument ? (argument === 'manual' ? 'default' : argument) : undefined;
      for (let next = index + 1; next < events.length; next += 1) {
        const message = events[next]!.message as { type?: string; subtype?: string; permissionMode?: unknown } | undefined;
        if (events[next]!.kind !== 'message' || message?.type !== 'system' || message.subtype !== 'status' || typeof message.permissionMode !== 'string'
          || message.permissionMode === own) break;
        early.add(next);
        add({ write: events[next]!.message }, next);
      }
      add({ awaitControl: CONTROL_SUBTYPES[method]! }, index);
      const answered = events.slice(index + 1).some((later) => later.kind === 'client_result' && later.action === action);
      if (!answered) add({ respond: CONTROL_SUBTYPES[method]! }, index);
    } else if (event.kind === 'client_result' && CONTROL_SUBTYPES[method]) {
      const subtype = CONTROL_SUBTYPES[method]!;
      responses[subtype] = [...(responses[subtype] ?? []), response(subtype, responses[subtype]?.length ?? 0, event.result ?? {})];
      add({ respond: subtype }, index);
    } else if (event.kind === 'client_result' && READ_SUBTYPES[method]) {
      const [subtype, wrap] = READ_SUBTYPES[method]!;
      responses[subtype] = [...(responses[subtype] ?? []), response(subtype, responses[subtype]?.length ?? 0, wrap(event.result))];
    } else if (event.kind === 'can_use_tool' || event.kind === 'elicitation' || event.kind === 'user_dialog') {
      const options = (event.options ?? {}) as Record<string, unknown>;
      const requestId = String(event.kind === 'can_use_tool' ? options.requestId : event.requestId ?? `recorded-dialog-${index}`);
      requestIds.set(Number(event.index ?? index), requestId);
      const request = event.kind === 'can_use_tool'
        ? { subtype: 'can_use_tool', tool_name: event.toolName, input: event.input, ...renamed(options, PERMISSION_FIELDS, PERMISSION_NESTED) }
        : event.kind === 'elicitation' ? { subtype: 'elicitation', ...renamed(event.request as Record<string, unknown>, ELICITATION_FIELDS, {}) }
          : { subtype: 'request_user_dialog', dialog_kind: (event.request as { dialogKind: string }).dialogKind,
            payload: (event.request as { payload: unknown }).payload, tool_use_id: (event.request as { toolUseID?: string }).toolUseID };
      state('requires_action');
      add({ write: { type: 'control_request', request_id: requestId, request } }, index);
      if (events[index + 1]?.kind === `${event.kind}_reply`) {
        add({ awaitReply: requestId }, index);
        state('running');
      }
    } else if (event.kind === 'can_use_tool_abort') {
      add({ write: { type: 'control_cancel_request', request_id: requestIds.get(Number(event.index)) } }, index);
    } else if (event.kind === 'error') {
      add(recordedExit(event.message), index);
    }
  });
  const reportsReplyModes = !events.some((event) => event.kind === 'can_use_tool_reply'
    && ((event.reply as { updatedPermissions?: { type?: unknown }[] } | undefined)?.updatedPermissions ?? []).some((update) => update?.type === 'setMode'));
  return { behavior: { peer: { steps, responses, reportsReplyModes } }, origins };
}
