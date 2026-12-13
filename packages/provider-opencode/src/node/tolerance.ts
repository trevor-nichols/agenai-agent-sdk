// ------------------------------------------------------------------------------------------------
//                tolerance.ts - OpenCode values the provider branches on, and the conservative reading of any other (D36) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvent } from './events/stream.js';

/**
 * One native position the provider branches on. `read` gives what a value OpenCode sends there means to the provider,
 * and the position's conservative meaning for any other value: never success, never a dropped request or option.
 */
export interface OpenCodeVocabulary<Meaning> {
  /** How the provider names the position when it reports a value it does not know there. */
  readonly position: string;
  readonly knows: (value: unknown) => boolean;
  readonly read: (value: unknown) => Meaning;
}

function vocabulary<const Values extends Readonly<Record<string, unknown>>, const Otherwise>(position: string, values: Values,
  otherwise: Otherwise): OpenCodeVocabulary<Values[keyof Values] | Otherwise> {
  const known = new Map(Object.entries(values));
  const knows = (value: unknown): value is string => typeof value === 'string' && known.has(value);
  return Object.freeze({ position, knows, read: (value: unknown) => (knows(value) ? known.get(value) as Values[keyof Values] : otherwise) });
}

// ------------------------------------------------------------------------------------------------
//                Event Stream
// ------------------------------------------------------------------------------------------------

/** `aborted` is OpenCode's interrupt; any other failure, of an open set of error types, is a failure. */
export const OPENCODE_TOOL_FAILURE = vocabulary('session.tool.failed:error.type', { aborted: 'canceled' }, 'failed');

/**
 * A shell's or subagent's result `status` (`packages/core/src/tool/plugin/shell.ts`, `subagent.ts`): `running` once
 * OpenCode moved it to the background; any other settles nothing.
 */
export const OPENCODE_TOOL_RESULT_STATUS = vocabulary('session.tool.success:metadata.status', { completed: 'finished', running: 'background' }, 'unknown');
const SHELL_STATUSES = { running: 'running', exited: 'exited', timeout: 'failed', killed: 'failed' } as const;
export const OPENCODE_SHELL_STATUS = vocabulary('shell.exited:status', SHELL_STATUSES, 'unknown');
const OPENCODE_SHELL_INFO_STATUS = vocabulary('shell.created:info.status', SHELL_STATUSES, 'unknown');

/** OpenCode's `FinishReason`; a finish the provider does not know reads as OpenCode's own `unknown`, a notice. */
export const OPENCODE_STEP_FINISH = vocabulary('session.step.ended:finish',
  { stop: 'stop', 'tool-calls': 'tool-calls', length: 'length', 'content-filter': 'content-filter', error: 'error', unknown: 'unknown' }, 'unknown');
/** Why OpenCode stopped an execution; a reason the provider does not know is not known to be OpenCode's own, as `user`. */
export const OPENCODE_INTERRUPT_REASON = vocabulary('session.execution.interrupted:reason',
  { user: 'user', shutdown: 'shutdown', superseded: 'superseded', inactivity: 'inactivity' }, 'user');
/** A toast's variant; one the provider does not know is shown as a warning, so no notice is lost. */
export const OPENCODE_TOAST_VARIANT = vocabulary('tui.toast.show:variant',
  { info: 'info', success: 'success', warning: 'warning', error: 'error' }, 'warning');

const TRIGGERS = { manual: 'manual', auto: 'automatic' } as const;
/** A compaction OpenCode started for a reason the provider does not know has the protocol's `unknown` trigger. */
export const OPENCODE_COMPACTION_TRIGGER = vocabulary('session.compaction.started:reason', TRIGGERS, 'unknown');
/** Read only for an end whose start the turn did not see. */
export const OPENCODE_COMPACTION_END_TRIGGER = vocabulary('session.compaction.ended:reason', TRIGGERS, 'unknown');

/**
 * OpenCode 2.2.5 asks only for tool calls. A source of another type still names its call by `id` and `messageID`, so the
 * request keeps them: it joins that call's item, or gets one of its own, with every option either way.
 */
export const OPENCODE_PERMISSION_SOURCE = vocabulary('permission.asked:source.type', { tool: 'tool' }, 'tool');

/**
 * A field of a type the provider does not know is asked as OpenCode's text field, free or among its options, and OpenCode
 * alone judges the answer.
 */
export const OPENCODE_FORM_FIELD = vocabulary('form.created:form.fields[].type', {
  boolean: 'boolean', string: 'string', multiselect: 'multiselect', number: 'number', integer: 'integer', external: 'external',
}, 'string');

export const OPENCODE_FORM_CONDITION_OPERATOR = vocabulary('form.created:form.fields[].when[].op', { eq: 'eq', neq: 'neq' }, undefined);

/** A todo neither known to have started nor to have ended reads `pending`. */
export const OPENCODE_TODO_STATUS = vocabulary('session.tool.success:metadata.todos[].status',
  { pending: 'pending', in_progress: 'in_progress', completed: 'completed', cancelled: 'canceled', canceled: 'canceled' }, 'pending');
export const OPENCODE_TODO_PRIORITY = vocabulary('session.tool.success:metadata.todos[].priority',
  { low: 'low', medium: 'medium', high: 'high' }, undefined);

export const OPENCODE_FILE_STATUS = vocabulary('*:metadata.files[].status', {
  added: 'created', created: 'created', modified: 'modified', updated: 'modified',
  deleted: 'deleted', removed: 'deleted', moved: 'renamed', renamed: 'renamed',
}, 'unknown');

/** OpenCode's own tool names (V2) and the V1 names older agents use; any other tool, of an open set, is a dynamic tool. */
export const OPENCODE_TOOL_KIND = vocabulary('session.tool.input.started:name', {
  shell: 'command_execution', bash: 'command_execution',
  edit: 'file_change', write: 'file_change', patch: 'file_change', apply_patch: 'file_change',
  webfetch: 'web_search', websearch: 'web_search',
  subagent: 'collaboration_tool_call', task: 'collaboration_tool_call',
}, 'dynamic_tool_call');

// ------------------------------------------------------------------------------------------------
//                HTTP Responses
// ------------------------------------------------------------------------------------------------

/** A `subagent` cannot run a session; an agent of a mode the provider does not know is offered, and OpenCode decides. */
export const OPENCODE_AGENT_MODE = vocabulary('agent.mode', { primary: 'primary', subagent: 'subagent', all: 'all' }, 'unknown');
/** A model takes images only when OpenCode lists `image` among its inputs; other inputs offer nothing. */
export const OPENCODE_MODEL_INPUT = vocabulary('model.capabilities.input[]', { text: 'text', image: 'image', pdf: 'pdf' }, undefined);
export const OPENCODE_MCP_STATUS = vocabulary('mcp.status.status', { connected: 'ready', failed: 'degraded' }, 'unavailable');
/**
 * OpenCode's key, variable, external and command methods need it, or the user, to supply the credential; they are not
 * logins here. A method of a type the provider does not know is offered as OpenCode's OAuth login, and OpenCode decides.
 */
export const OPENCODE_INTEGRATION_METHOD = vocabulary('integration.methods[].type',
  { oauth: 'oauth', key: 'key', env: 'env', external: 'external', command: 'command' }, 'oauth');
/** A connection of another type is still reported, as `unknown`, but is no evidence of an account; OpenCode's provider activation still counts. */
export const OPENCODE_CONNECTION_TYPE = vocabulary('integration.connections[].type', { credential: 'credential', env: 'environment' }, 'unknown');
export const OPENCODE_CONNECTION_METHOD = vocabulary('integration.connections[].method', { key: 'account', oauth: 'account', external: 'external' }, 'account');
/** Whether a status OpenCode reports means the connection is usable: OpenCode reports one only when it is not (`needs_auth`). */
export const OPENCODE_CONNECTION_USABLE = vocabulary('integration.connections[].status.status', { needs_auth: false }, false);
/**
 * `code` needs a pasted code, which this login cannot take. An attempt of a mode the provider does not know is followed
 * like `auto`: OpenCode's URL is published and only OpenCode's own status and accounts can complete it.
 */
export const OPENCODE_OAUTH_MODE = vocabulary('integration.attempt.mode', { auto: 'auto', code: 'code' }, 'auto');
/**
 * An attempt status the provider does not know settles nothing by itself: OpenCode's accounts are read, and a new one
 * completes the login; otherwise the login stays open, as `pending` leaves it, until OpenCode reports a status it knows
 * or forgets the attempt, and a cancel meanwhile stays `accepted`. It is never a reason to cancel OpenCode's attempt.
 */
export const OPENCODE_OAUTH_STATUS = vocabulary('integration.attempt.status',
  { pending: 'pending', complete: 'complete', failed: 'failed', expired: 'expired' }, 'unknown');
/** A usage window status the provider does not know says nothing about the allowance. */
export const OPENCODE_QUOTA_STATUS = vocabulary('usage.window.status', { ok: 'allowed', 'rate-limited': 'exhausted' }, 'unknown');

// ------------------------------------------------------------------------------------------------
//                Reported Event Values
// ------------------------------------------------------------------------------------------------

type Data = Readonly<Record<string, unknown>>;
const record = (value: unknown): Data | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
const records = (value: unknown): readonly Data[] => (Array.isArray(value) ? value as unknown[] : []).map(record)
  .filter((entry): entry is Data => entry !== undefined);
const tools = new Set(['session.tool.success', 'session.tool.failed']);

/**
 * Where each closed vocabulary sits in OpenCode's events. Open ones (tool failures, tool names) are not listed: every
 * other value already has its meaning there.
 */
const EVENT_POSITIONS: readonly Readonly<{ vocabulary: OpenCodeVocabulary<unknown>; values: (type: string, data: Data) => readonly unknown[] }>[] = [
  { vocabulary: OPENCODE_COMPACTION_TRIGGER, values: (type, data) => (type === 'session.compaction.started' ? [data.reason] : []) },
  { vocabulary: OPENCODE_STEP_FINISH, values: (type, data) => (type === 'session.step.ended' ? [data.finish] : []) },
  { vocabulary: OPENCODE_INTERRUPT_REASON, values: (type, data) => (type === 'session.execution.interrupted' ? [data.reason] : []) },
  { vocabulary: OPENCODE_TOAST_VARIANT, values: (type, data) => (type === 'tui.toast.show' ? [data.variant] : []) },
  { vocabulary: OPENCODE_COMPACTION_END_TRIGGER, values: (type, data) => (type === 'session.compaction.ended' ? [data.reason] : []) },
  { vocabulary: OPENCODE_PERMISSION_SOURCE, values: (type, data) => (type === 'permission.asked' ? [record(data.source)?.type] : []) },
  { vocabulary: OPENCODE_FORM_FIELD, values: (type, data) => (type === 'form.created' ? records(record(data.form)?.fields).map((field) => field.type) : []) },
  { vocabulary: OPENCODE_FORM_CONDITION_OPERATOR, values: (type, data) => (type === 'form.created'
    ? records(record(data.form)?.fields).flatMap((field) => records(field.when).map((condition) => condition.op)) : []) },
  { vocabulary: OPENCODE_TODO_STATUS, values: (type, data) => (type === 'session.tool.success' ? records(record(data.metadata)?.todos).map((todo) => todo.status) : []) },
  { vocabulary: OPENCODE_TOOL_RESULT_STATUS, values: (type, data) => (type === 'session.tool.success' ? [record(data.metadata)?.status] : []) },
  { vocabulary: OPENCODE_SHELL_STATUS, values: (type, data) => (type === 'shell.exited' ? [data.status] : []) },
  { vocabulary: OPENCODE_SHELL_INFO_STATUS, values: (type, data) => (type === 'shell.created' ? [record(data.info)?.status] : []) },
  { vocabulary: OPENCODE_TODO_PRIORITY, values: (type, data) => (type === 'session.tool.success' ? records(record(data.metadata)?.todos).map((todo) => todo.priority) : []) },
  // A permission's preview carries the same file statuses as the tool result it precedes.
  { vocabulary: OPENCODE_FILE_STATUS, values: (type, data) => (tools.has(type) || type === 'permission.asked'
    ? records(record(data.metadata)?.files).map((file) => file.status) : []) },
];

/** Positions in an admitted event holding a value OpenCode sent that the provider does not know; an absent value is none. */
export function openCodeUnknownValues(event: OpenCodeEvent): readonly string[] {
  return EVENT_POSITIONS.filter(({ vocabulary: known, values }) => values(event.type, event.data)
    .some((value) => value !== undefined && value !== null && !known.knows(value))).map(({ vocabulary: known }) => known.position);
}
