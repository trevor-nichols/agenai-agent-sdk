// ------------------------------------------------------------------------------------------------
//                notices.ts - OpenCode's warnings and degraded-state notices as runtime.warning, the outcome untouched
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeFittedText } from '../fittedText.js';
import { OPENCODE_WARNING_WITHHELD_MESSAGE } from '../constants.js';
import type { OpenCodeDisplay } from '../displayText.js';
import type { OpenCodeNative } from '../raw.js';
import type { OpenCodeHttpClient } from '../transport/client.js';
import type { OpenCodeEvent } from './stream.js';
import { OPENCODE_INTERRUPT_REASON, OPENCODE_STEP_FINISH, OPENCODE_TOAST_VARIANT } from '../tolerance.js';
import { nativeRecord, nativeSessionIdOf, openCodeOutput, openCodeProviderRefs, openCodeSessionContext, type OpenCodeTurnContext } from './types.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface OpenCodeNoticeMapping {
  readonly context: OpenCodeTurnContext;
  readonly occurredAt: string;
  /** OpenCode delivered the turn's prompt (or the operation's entry): the bound session's notices from then on are its own. */
  readonly delivered: boolean;
  /** A subagent session below the bound one; any other session's notice is not this turn's. */
  readonly descendant?: (sessionId: string) => unknown;
  readonly signal?: AbortSignal;
}

export interface OpenCodeNotices {
  /** Every event a turn or an operation reads passes here once; what it returns never ends the turn or changes its outcome. */
  readonly observe: (mapping: OpenCodeNoticeMapping, event: OpenCodeEvent) => Promise<readonly AgentProviderOutput[]>;
}

type Data = Readonly<Record<string, OpenCodeNative | undefined>>;
type Notice = Readonly<{ code: string; message: string | OpenCodeFittedText }>;

/** Events without a session that can carry a notice: they reach whichever turn runs on the connection. */
const INSTANCE_NOTICES = new Set(['location.shutdown', 'tui.toast.show', 'mcp.status.changed']);
/** Of those, the ones whose notice the provider reads from OpenCode for this connection's own directory. */
const READ_FOR_DIRECTORY = new Set(['mcp.status.changed']);

/**
 * Whether the router delivers a session-less event. Only this provider session holds a spawned server's password, so
 * all of it is this session's. An attached shutdown must name this connection's directory; an MCP notice is
 * resolved by a read located to this directory.
 */
export function isOpenCodeInstanceNotice(event: OpenCodeEvent, spawned: boolean, directory?: string): boolean {
  if (!spawned && event.type === 'location.shutdown') return directory !== undefined && event.location?.directory === directory;
  return (spawned ? INSTANCE_NOTICES : READ_FOR_DIRECTORY).has(event.type);
}

// ------------------------------------------------------------------------------------------------
//                Messages
// ------------------------------------------------------------------------------------------------

const FIELD = 'warning.message';
/** A title, a server name and a link stay within these; OpenCode's reason gets what is left after them and the provider's words. */
const PART_MAX = 200;
const LINK_MAX = 600;
const REASON_MAX = AGENT_PROTOCOL_TEXT_MAX_LENGTH - 200 - PART_MAX - LINK_MAX;

interface Sentence {
  readonly quote: (value: OpenCodeNative | undefined, maximum: number, before?: string, after?: string, otherwise?: string) => Sentence;
  readonly say: (text: string) => Sentence;
  readonly shown: () => boolean;
  readonly text: () => string | OpenCodeFittedText;
}

/**
 * The provider's words with OpenCode's text between them, each part as the display shows it. A part the display
 * withholds drops out with the words around it (`otherwise` stands in for them).
 */
function sentence(display: OpenCodeDisplay, opening = ''): Sentence {
  const words = [opening];
  const parts: OpenCodeFittedText[] = [];
  const self: Sentence = {
    quote(value, maximum, before = '', after = '', otherwise = '') {
      const part = display.text(value, maximum, FIELD);
      if (part === undefined) words[words.length - 1] += otherwise;
      else {
        words[words.length - 1] += before;
        words.push(after);
        parts.push(part);
      }
      return self;
    },
    say(text) {
      words[words.length - 1] += text;
      return self;
    },
    shown: () => parts.length > 0,
    /** Composed text the final publication pass leaves as it is, or only the provider's words, which it polices. */
    text: () => (parts.length === 0 ? words.join('') : display.compose(Object.assign([...words], { raw: [...words] }), ...parts)),
  };
  return self;
}

/**
 * A notice whose message quotes OpenCode's text. The display policy sees that text while the message is built, before
 * the turn's publication: a policy that fails on it leaves the notice's fixed, content-free form with the same code.
 */
function quoted(display: OpenCodeDisplay, code: string, message: () => string | OpenCodeFittedText): Notice {
  try {
    return { code, message: display.strictly(message) };
  } catch {
    return { code, message: OPENCODE_WARNING_WITHHELD_MESSAGE };
  }
}

/** OpenCode's title and message for a notice, with its link when it gives one. */
function titled(display: OpenCodeDisplay, title: OpenCodeNative | undefined, message: OpenCodeNative | undefined, link?: OpenCodeNative): string | OpenCodeFittedText {
  const text = sentence(display).quote(title, PART_MAX);
  text.quote(message, REASON_MAX, text.shown() ? ': ' : '');
  return text.quote(link, LINK_MAX, text.shown() ? ' (' : '(', ')').text();
}

const STEP_FINISHES = new Map<unknown, Notice>([
  ['length', { code: 'opencode_step_output_limit', message: 'OpenCode\'s model response reached its output token limit.' }],
  ['content-filter', { code: 'opencode_step_content_filtered', message: 'OpenCode\'s model provider filtered the response.' }],
  ['error', { code: 'opencode_step_finish_error', message: 'OpenCode\'s model call finished with an error.' }],
  ['unknown', { code: 'opencode_step_finish_unknown', message: 'OpenCode\'s model response ended without a reason OpenCode recognizes.' }],
]);

/** OpenCode's reasons for stopping an execution itself; `user` is a client's interrupt, and another reason is not known to be OpenCode's. */
const INTERRUPTIONS = new Map<unknown, string>([
  ['shutdown', 'OpenCode shut down during this execution and resumes it when it starts again.'],
  ['superseded', 'OpenCode stopped this execution because a newer one superseded it.'],
  ['inactivity', 'OpenCode stopped this execution after a period of inactivity.'],
]);

/** `aborted` is OpenCode's interrupt, which the turn's own outcome reports; any other error, of an open set of types, is a failure. */
function failure(display: OpenCodeDisplay, data: Data, code: string, head: string): Notice | undefined {
  const error = nativeRecord(data.error);
  if (error?.type === 'aborted') return undefined;
  return quoted(display, code, () => sentence(display, head).quote(error?.message, REASON_MAX, ': ', '', '.').text());
}

/** A notice of the bound session or a subagent below it, from what the event itself carries. */
function sessionNotice(display: OpenCodeDisplay, event: OpenCodeEvent, actions: Map<string, string>, sessionId: string): Notice | undefined {
  const { data } = event;
  switch (event.type) {
    case 'session.step.failed':
      return data.finish === 'content-filter'
        ? failure(display, data, 'opencode_step_content_filtered', 'OpenCode\'s model provider filtered the response')
        : failure(display, data, 'opencode_step_failed', 'OpenCode\'s model call failed');
    case 'session.step.ended':
      return STEP_FINISHES.get(OPENCODE_STEP_FINISH.read(data.finish));
    case 'session.compaction.failed':
      return failure(display, data, 'opencode_compaction_failed', 'OpenCode could not compact the conversation');
    case 'session.execution.interrupted': {
      const message = INTERRUPTIONS.get(OPENCODE_INTERRUPT_REASON.read(data.reason));
      return message === undefined ? undefined : { code: 'opencode_execution_interrupted', message };
    }
    case 'session.status': {
      const status = nativeRecord(data.status);
      // OpenCode's action is its notice whatever the status's type; a retry without one is what `session.retry.scheduled`
      // reports, and OpenCode repeats a status per attempt.
      const action = nativeRecord(status?.action);
      const key = action && JSON.stringify([action.title, action.message, action.link]);
      if (actions.get(sessionId) === key) return undefined;
      if (key === undefined) actions.delete(sessionId);
      else actions.set(sessionId, key);
      if (!action) return undefined;
      return quoted(display, 'opencode_retry_action',
        () => titled(display, action.title, action.message, action.link) || 'OpenCode suggests an action before the model call can go on.');
    }
    default:
      return undefined;
  }
}

// ------------------------------------------------------------------------------------------------
//                Notices
// ------------------------------------------------------------------------------------------------

/**
 * One per turn or operation. A session's notice is published for the bound session once OpenCode delivered the turn's
 * prompt, and for a subagent below it whenever it arrives, with that session as the conversation. A session-less one is
 * the connection's. A state OpenCode reports again unchanged (an MCP server's, a retry's action) is published once.
 */
export function createOpenCodeNotices(client: Pick<OpenCodeHttpClient, 'request'>): OpenCodeNotices {
  /** Per MCP server, the degraded state last published. */
  const servers = new Map<string, string>();
  /** Per session, the retry action last published. */
  const actions = new Map<string, string>();

  /** `mcp.status.changed` names only the server: its state is read from OpenCode's MCP route for this directory. */
  async function mcpNotice(display: OpenCodeDisplay, server: OpenCodeNative | undefined, signal?: AbortSignal): Promise<Notice | undefined> {
    if (typeof server !== 'string' || !server) return undefined;
    let listed: OpenCodeNative | undefined;
    try {
      listed = nativeRecord(await client.request({ operation: 'mcp.list', method: 'GET', path: '/api/mcp', located: true,
        ...(signal ? { signal } : {}) }))?.data;
    } catch {
      return undefined;
    }
    const status = nativeRecord((Array.isArray(listed) ? listed : []).map(nativeRecord).find((entry) => entry?.name === server)?.status);
    const verb = status?.status === 'failed' ? 'failed' : status?.status === 'needs_auth' ? 'needs authentication' : undefined;
    const key = verb && JSON.stringify([verb, status?.error]);
    if (servers.get(server) === key) return undefined;
    if (key === undefined) servers.delete(server);
    else servers.set(server, key);
    if (verb === undefined) return undefined;
    return quoted(display, verb === 'failed' ? 'opencode_mcp_server_failed' : 'opencode_mcp_server_needs_auth', () => sentence(display, 'OpenCode\'s MCP server')
      .quote(server, PART_MAX, ' ').say(` ${verb}`).quote(status?.error, REASON_MAX, ': ', '', '.').text());
  }

  async function instanceNotice(mapping: OpenCodeNoticeMapping, event: OpenCodeEvent): Promise<Notice | undefined> {
    const { display } = mapping.context;
    if (event.type === 'mcp.status.changed') return mcpNotice(display, event.data.server, mapping.signal);
    if (event.type === 'location.shutdown') {
      return { code: 'opencode_location_shutdown',
        message: 'OpenCode shut down this workspace\'s services; approvals, questions and tool calls waiting on them were closed.' };
    }
    const variant = OPENCODE_TOAST_VARIANT.read(event.data.variant);
    if (event.type !== 'tui.toast.show' || (variant !== 'warning' && variant !== 'error')) return undefined;
    return quoted(display, `opencode_toast_${variant}`,
      () => titled(display, event.data.title, event.data.message) || `OpenCode showed ${variant === 'error' ? 'an error' : 'a warning'}.`);
  }

  return Object.freeze<OpenCodeNotices>({
    async observe(mapping, event) {
      const sessionId = nativeSessionIdOf(event);
      const root = sessionId === mapping.context.nativeSessionId;
      if (sessionId !== undefined && (root ? !mapping.delivered : mapping.descendant?.(sessionId) === undefined)) return [];
      const notice = sessionId === undefined ? await instanceNotice(mapping, event)
        : sessionNotice(mapping.context.display, event, actions, sessionId);
      if (!notice) return [];
      const context = sessionId === undefined ? mapping.context : openCodeSessionContext(mapping.context, sessionId);
      return [openCodeOutput(mapping.context, mapping.occurredAt, { type: 'runtime.warning', providerRefs: openCodeProviderRefs(context),
        payload: notice }, event)];
    },
  });
}
