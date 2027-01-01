// ------------------------------------------------------------------------------------------------
//                controlRequests.ts - Private, one-shot Cursor Local decisions
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import type { AgentJsonObject } from '@agen-ai/agent-protocol';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import type { CursorControlSelection } from '../controlTypes.js';
import { selectionFields } from '../runSelectionFields.js';
import { awaitCursorApplication } from './rejections.js';

export interface CursorControlRequestContext {
  /** Unique to this invocation. Echo in the decision, even if the tool ID is present. */
  readonly requestId: string;
  /** Cursor may share handlers with children and does not identify the calling agent. */
  readonly scope: 'unknown';
  readonly signal: AbortSignal;
}

export type CursorToolApprovalRequest = { readonly toolCallId?: string } & (
  | Readonly<{ kind: 'shell'; command: string; workingDirectory: string; reason?: string }>
  | Readonly<{ kind: 'write'; path: string; isNewFile: boolean; diff: string; reason?: string }>
  | Readonly<{ kind: 'delete'; path: string }>
  | Readonly<{ kind: 'read'; path: string; reason?: string }>
  | Readonly<{ kind: 'mcp'; serverName: string; toolName: string; args: AgentJsonObject; reason?: string }>
);

export type CursorToolApprovalDecision =
  | Readonly<{ requestId: string; kind: 'approved' }>
  | Readonly<{ requestId: string; kind: 'rejected'; interrupt?: boolean }>;

export interface CursorMcpElicitationRequest {
  readonly mode: 'url';
  readonly serverName: string;
  readonly toolCallId: string;
  readonly toolName?: string;
  readonly elicitationId: string;
  readonly url: string;
  readonly host: string;
  readonly message: string;
}

export interface CursorMcpElicitationDecision {
  readonly requestId: string;
  /** Accept only after the out-of-band interaction completes. Cursor may retry the call. */
  readonly action: 'accept' | 'decline' | 'cancel';
}

/** Requests may contain private arguments, diffs or URLs. Keep them out of public events and logs. */
export interface CursorControlHandlers {
  readonly onToolApproval?: (
    request: CursorToolApprovalRequest, context: CursorControlRequestContext,
  ) => CursorToolApprovalDecision | Promise<CursorToolApprovalDecision>;
  readonly onMcpElicitation?: (
    request: CursorMcpElicitationRequest, context: CursorControlRequestContext,
  ) => CursorMcpElicitationDecision | Promise<CursorMcpElicitationDecision>;
}

type ToolReply = { kind: 'approved' } | { kind: 'rejected'; reason: string; interrupt?: boolean };
type UrlReply = { action: CursorMcpElicitationDecision['action'] };

// ------------------------------------------------------------------------------------------------
//                Validate detached private requests and exact decisions
// ------------------------------------------------------------------------------------------------

const requestBytes = 1024 * 1024;
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

function toolRequest(value: unknown): value is CursorToolApprovalRequest {
  const fields = selectionFields(value, [
    'kind', 'toolCallId', 'reason', 'command', 'workingDirectory', 'path', 'diff', 'isNewFile', 'serverName', 'toolName', 'args',
  ]);
  if (fields.toolCallId !== undefined && !text(fields.toolCallId)) return false;
  if (fields.reason !== undefined && typeof fields.reason !== 'string') return false;
  const exact = (...keys: string[]) => Object.keys(fields).every(key => key === 'kind' || key === 'toolCallId' || keys.includes(key));
  switch (fields.kind) {
    case 'shell': return exact('command', 'workingDirectory', 'reason') && text(fields.command) && text(fields.workingDirectory);
    case 'write': return exact('path', 'isNewFile', 'diff', 'reason') && text(fields.path)
      && typeof fields.isNewFile === 'boolean' && typeof fields.diff === 'string';
    case 'delete': return exact('path') && text(fields.path);
    case 'read': return exact('path', 'reason') && text(fields.path);
    case 'mcp': return exact('serverName', 'toolName', 'args', 'reason') && text(fields.serverName) && text(fields.toolName)
      && typeof fields.args === 'object' && fields.args !== null && !Array.isArray(fields.args);
    default: return false;
  }
}

function urlRequest(value: unknown): value is CursorMcpElicitationRequest {
  const fields = selectionFields(value, ['mode', 'serverName', 'toolCallId', 'toolName', 'elicitationId', 'url', 'host', 'message']);
  if (fields.mode !== 'url' || !text(fields.serverName) || !text(fields.toolCallId) || !text(fields.elicitationId)
    || (fields.toolName !== undefined && !text(fields.toolName)) || !text(fields.url) || typeof fields.message !== 'string') return false;
  const url = new URL(fields.url);
  return url.protocol === 'https:' && !url.username && !url.password && url.host === fields.host;
}

// Neither a host exception nor private rejection text may become a native reason sent to the model.
const rejected = Object.freeze({ kind: 'rejected', reason: 'Tool request declined.' } as const);
const declined: UrlReply = Object.freeze({ action: 'decline' });

function toolReply(value: unknown, id: string): ToolReply {
  const { kind, requestId, ...rest } = selectionFields(value, ['kind', 'requestId', 'interrupt']);
  if (requestId === id) {
    if (kind === 'approved' && !Object.hasOwn(rest, 'interrupt')) return { kind };
    if (kind === 'rejected' && rest.interrupt === true) return { ...rejected, interrupt: true };
  }
  return rejected;
}

function urlReply(value: unknown, id: string): UrlReply {
  const { action, requestId } = selectionFields(value, ['action', 'requestId']);
  return requestId === id && (action === 'accept' || action === 'cancel') ? { action } : declined;
}

// ------------------------------------------------------------------------------------------------
//                Hold each request only for the lifetime of the single approved send
// ------------------------------------------------------------------------------------------------

export function createCursorControlRequests(
  handlers: CursorControlHandlers, selection: CursorControlSelection, check: () => void,
) {
  const { onToolApproval, onMcpElicitation } = handlers;
  const pending = new Set<() => void>();
  let run: AbortSignal | undefined;
  let listener: Disposable | undefined;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    listener?.[Symbol.dispose]();
    for (const cancel of pending) cancel();
    pending.clear();
  }

  function bind(signal: AbortSignal) {
    if (closed || run || signal.aborted) return close();
    run = signal;
    listener = addAbortListener(signal, close);
  }

  function authorized(signal?: AbortSignal) {
    if (!run || closed || run.aborted || signal?.aborted) return false;
    try { check(); } catch { close(); }
    return !closed && !run.aborted && !signal?.aborted;
  }

  async function decide<Request, Reply>(
    input: unknown, valid: (value: unknown) => value is Request,
    ask: (request: Request, context: CursorControlRequestContext) => ReturnType<typeof awaitCursorApplication>,
    reply: (answer: unknown, id: string) => Reply, fallback: Reply, native?: { context: unknown },
  ): Promise<Reply> {
    let subscription: Disposable | undefined;
    const controller = new AbortController();
    const canceled = Promise.withResolvers<undefined>();
    const cancel = () => {
      canceled.resolve(undefined);
      controller.abort();
    };
    try {
      let signal: AbortSignal | undefined;
      if (native) {
        const candidate = selectionFields(native.context, ['signal']).signal;
        if (!(candidate instanceof AbortSignal)) return fallback;
        signal = candidate;
      }
      const request = snapshotControlData(input, requestBytes);
      if (!valid(request) || !authorized(signal)) return fallback;
      const requestId = randomUUID();
      const context = Object.freeze({ requestId, scope: 'unknown' as const, signal: controller.signal });
      pending.add(cancel);
      if (signal) subscription = addAbortListener(signal, cancel);
      const result = await Promise.race([ask(request, context), canceled.promise]);
      if (result?.kind !== 'returned' || controller.signal.aborted) return fallback;
      const decision = reply(result.value, requestId);
      if (!authorized(signal) || !isDeepStrictEqual(request, snapshotControlData(input, requestBytes))) return fallback;
      return controller.signal.aborted ? fallback : decision;
    } catch {
      return fallback;
    } finally {
      subscription?.[Symbol.dispose]();
      pending.delete(cancel);
    }
  }

  const local = Object.freeze({
    ...(selection.toolApproval === 'host' && {
      onToolApproval: (input: unknown, context: unknown) => decide(input, toolRequest,
        (request, scope) => awaitCursorApplication(() => onToolApproval?.(request, scope), () => {}),
        toolReply, rejected, { context }),
    }),
    ...(selection.mcpElicitation === 'host' && {
      onMcpElicitation: (input: unknown) => decide(input, urlRequest,
        (request, scope) => awaitCursorApplication(() => onMcpElicitation?.(request, scope), () => {}),
        urlReply, declined),
    }),
  });
  return { local, bind, close };
}
