// ------------------------------------------------------------------------------------------------
//                tools.ts - Cursor tool correlation and canonical detail mapping
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH } from '@agen-ai/agent-protocol';
import type { CursorCollaboration } from './collaboration.js';
import type { CursorDisplay, CursorDisplayPart } from './display.js';
import { cursorError, cursorErrorText, record, string, type CursorNative } from './native.js';
import { cursorPlan } from './plans.js';
import type { CursorItem, CursorPublication } from './publication.js';
import { createCursorShellOutput, inspectCursorShellResult } from './shellOutput.js';
import { createCursorShellStreams, type CursorShellCall } from './shellStreams.js';
import { fileObservation, fileOutput } from './fileChanges.js';
import { cursorMediaArtifact } from './toolArtifacts.js';
import { createCursorToolEvidence, nativeToolPayload } from './toolStatus.js';
import { cursorPublishedText, fitCursorText, type CursorPublishedText } from './textGuard.js';
import type { createCursorNotices } from './notices.js';
import type { CursorTaskObservation } from './collaboration.js';

const dynamicTools = new Set([
  'glob', 'grep', 'read', 'ls', 'readLints', 'semSearch', 'generateImage', 'recordScreen',
  'computerUse', 'unclassified-action', 'readTodos', 'askQuestion', 'await', 'applyAgentDiff',
]);
const artifactTools = new Set(['createPlan', 'generateImage', 'recordScreen']);

function itemKind(kind: string): CursorItem['itemKind'] {
  if (kind === 'shell') return 'command_execution';
  if (['edit', 'write', 'delete'].includes(kind)) return 'file_change';
  if (kind === 'mcp') return 'mcp_tool_call';
  if (kind === 'task') return 'collaboration_tool_call';
  if (kind === 'webSearch' || kind === 'webFetch') return 'web_search';
  if (kind === 'createPlan' || kind === 'updateTodos') return 'plan';
  return dynamicTools.has(kind) ? 'dynamic_tool_call' : 'unknown';
}

function recognizableTool(args: Readonly<Record<string, unknown>>, outcome: Readonly<Record<string, unknown>>) {
  if (typeof args.command === 'string') return 'shell';
  if (typeof args.toolName === 'string' && typeof args.providerIdentifier === 'string') return 'mcp';
  if (typeof args.prompt === 'string' && typeof args.description === 'string') return 'task';
  if (typeof args.path === 'string') {
    if (typeof args.fileText === 'string' || typeof outcome.linesCreated === 'number') return 'write';
    if ('linesAdded' in outcome || 'linesRemoved' in outcome || 'diffString' in outcome) return 'edit';
    if (typeof outcome.fileSize === 'number' && !('content' in outcome)) return 'delete';
  }
  if (typeof args.url === 'string') return 'webFetch';
  if (typeof args.plan === 'string') return 'createPlan';
  if (typeof (outcome.filePath ?? args.filePath) === 'string' && typeof args.description === 'string') return 'generateImage';
  if (args.mode === 'START_RECORDING' || args.mode === 'SAVE_RECORDING' || args.mode === 'DISCARD_RECORDING' ||
    (typeof outcome.recordingDurationMs === 'number' && typeof outcome.path === 'string')) return 'recordScreen';
  if (Array.isArray(args.todos) || Array.isArray(outcome.todos)) return 'updateTodos';
  if ([args.description, args.path, args.query].some((value) => typeof value === 'string')) return 'unclassified-action';
  return undefined;
}

const integer = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
const field = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value === undefined ? {} : { [key]: value } as Record<K, V>;

export function cursorTaskObservation(callId: string, args: unknown, raw: unknown, phase: unknown,
  parent?: string): CursorTaskObservation {
  const status = record(raw).status;
  const result = nativeToolPayload(raw);
  const terminal = phase === 'error' || (phase === 'completed' && (status === 'success' || status === 'error'));
  const outcome = phase === 'error' || (terminal && status === 'error')
    ? { kind: 'failed' as const, error: cursorError('cursor_subagent_failed', 'Cursor reported a subagent failure.') }
    : terminal && status === 'success' && result.isBackground === false ? { kind: 'completed' as const } : undefined;
  const failure = outcome?.kind === 'failed' ? cursorErrorText(record(raw).error) : undefined;
  return { callId, ...(parent ? { parent } : {}), args, result, phase: terminal ? 'terminal' : phase === 'running' || phase === 'pending' ? 'running' : 'unknown',
    ...(outcome ? { outcome } : {}), ...(failure?.message || failure?.causes.length ? { failure } : {}) };
}

export function createCursorTools(pub: CursorPublication, display: CursorDisplay, collaboration: CursorCollaboration, native: CursorNative,
  cwd: string, notices: ReturnType<typeof createCursorNotices>, observeChild: (input: CursorTaskObservation) => void) {
  interface Call extends CursorShellCall {
    id: string;
    kind: string;
    args: Record<string, unknown>;
    outcome: Readonly<Record<string, unknown>>;
    pendingSnapshot?: true;
    callbackObserved: boolean;
    runningSignature?: string;
    terminalSources: Set<'callback' | 'stream'>;
    fileOutput?: Set<string>;
    artifactOutput?: string;
    evidence: ReturnType<typeof createCursorToolEvidence>;
    parent: string | undefined;
    projected: Map<string, Map<string, ReturnType<CursorDisplay['memo']>>>;
  }
  const calls = new Map<string, Call>();
  function known(id: string, kind: string, parent: string | undefined) {
    const key = JSON.stringify([parent, id]);
    let call = calls.get(key);
    if (!call) {
      call = { id, kind, args: {}, outcome: {}, completed: false, callbackObserved: false, terminalSources: new Set(), parent,
        evidence: createCursorToolEvidence(), projected: new Map() };
      calls.set(key, call);
    }
    return { key, call };
  }
  const shells = createCursorShellStreams({
    calls, pub, native,
    isShell: (call: Call) => call.parent === undefined
      && (call.kind === 'shell' || (itemKind(call.kind) === 'unknown' && typeof call.args.command === 'string')),
    // Output streamed by call ID opens that command's item before its start details arrive.
    open(id) {
      const opened = known(id, 'shell', undefined);
      if (!opened.call.completed && !pub.has(opened.key)) pub.update(opened.key, shape(opened.call, {}), 'in_progress', () => ({ itemId: id }));
      return opened;
    },
    onExit(call: Call, value) {
      call.evidence.shellExit(value);
      Object.assign(call.outcome, field('exitCode', call.evidence.exitCode), field('signal', call.evidence.signal));
      call.pendingSnapshot = true;
    },
  });

  function mcpName(value: unknown) {
    const name = string(value);
    return name && name.length <= 160 && name.trim() === name && !display.isProtectedIdentifier(name) ? name : undefined;
  }

  const prefix = cwd.endsWith('/') ? cwd : `${cwd}/`;
  const relativePath = (value: CursorPublishedText | undefined) => {
    if (!value?.text) return undefined;
    const path = value.text;
    return path.length <= 500
      && /^(?![\\/]|[A-Za-z]:[\\/])(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))(?![\s\S]*[\u0000-\u001F\u007F-\u009F])\S(?:[\s\S]*\S)?$/u.test(path)
      ? fitCursorText(value) : undefined;
  };

  function shape(call: Call, outcome: Readonly<Record<string, unknown>>, error?: unknown, successful = false): CursorItem {
    const { kind, args } = call;
    const type = itemKind(kind);
    const details = (value: Record<string, unknown>) => ({ itemKind: type, ...(Object.keys(value).length ? { details: value } : {}) });
    function cached(field: string, value: unknown, from?: number) {
      if (typeof value !== 'string') return undefined;
      const context = from === undefined ? field : `${field}:relative`;
      let cache = call.projected.get(context);
      if (!cache) call.projected.set(context, cache = new Map());
      if (!cache.has(value)) cache.set(value, display.memo(field, value,
        from === undefined ? undefined : { from, to: value.length, retainPartialMask: true }));
      return cache.get(value);
    }
    function text(field: string, value: unknown, limit = 2_000) {
      return cached(field, value)?.fit({ limit });
    }
    function path(field: string, value: unknown) {
      if (value === cwd) return relativePath(cached(field, '.')?.fit());
      const from = typeof value === 'string' && value.startsWith(prefix) ? prefix.length : undefined;
      return relativePath(cached(field, value, from)?.fit());
    }
    const summary: CursorDisplayPart[] = [];
    function addSummary(part: CursorDisplayPart | undefined) {
      if (part && ('raw' in part ? part.raw : part.projected.text)) summary.push(part);
    }
    const failure = cursorErrorText(error);
    addSummary(cached('tool.error', failure.message)?.part());
    for (const cause of failure.causes) addSummary(cached('tool.error.cause', cause)?.part());
    function canonical(field: string, value: unknown, limit = 2_000) {
      const source = cached(field, value);
      const whole = source?.fit();
      if (whole?.text && whole.text.trim() !== whole.text) {
        addSummary(source?.part());
        return undefined;
      }
      const shown = source?.fit({ limit, trim: true });
      return shown?.text ? shown : undefined;
    }
    const action = () => args.description == null && args.path != null
      ? ['file.path', args.path] as const : ['tool.description', args.description ?? args.query] as const;
    const result = (() => {
      switch (type) {
        case 'command_execution': {
          const commandSummary = canonical('command.command', args.command);
          const workingPath = path('command.cwd', call.evidence.cwd ?? args.workingDirectory);
          if (workingPath === undefined) addSummary(cached('command.cwd', call.evidence.cwd ?? args.workingDirectory)?.part());
          if (typeof outcome.signal === 'string') addSummary({ raw: outcome.signal });
          if (typeof args.timeout === 'number' && Number.isFinite(args.timeout)) addSummary({ raw: `Timeout: ${args.timeout}` });
          const duration = outcome.executionTime ?? call.evidence.durationMs;
          return details({
            ...field('commandSummary', commandSummary),
            ...field('workingPath', workingPath),
            ...field('exitCode', integer(outcome.exitCode)),
            ...field('durationMs', typeof duration === 'number' && duration >= 0
              ? integer(Math.round(duration)) : undefined),
          });
        }
        case 'file_change': {
          const changes = fileObservation(kind, args, outcome, successful, (value) => path('file.path', value),
            (value) => addSummary({ raw: value }), (value) => addSummary(cached('file.path', value)?.part()));
          return { itemKind: type, ...(changes ? { details: changes } : {}) };
        }
        case 'mcp_tool_call':
          return details({
            ...field('serverName', mcpName(args.providerIdentifier)),
            ...field('toolName', mcpName(args.toolName)),
          });
        case 'web_search':
          return details({ ...field('querySummary', canonical('web.query', args.query ?? args.url)) });
        case 'dynamic_tool_call':
        case 'collaboration_tool_call': {
          if (kind === 'task') {
            addSummary(cached('task.transcriptPath', outcome.transcriptPath)?.part());
          } else if (kind === 'generateImage') {
            for (const path of new Set([args.filePath, outcome.filePath])) addSummary(cached('file.path', path)?.part());
          } else if (kind === 'recordScreen') {
            if (typeof args.mode === 'string') addSummary({ raw: args.mode });
            addSummary(cached('file.path', outcome.path)?.part());
            if (typeof outcome.recordingDurationMs === 'number') addSummary({ raw: `Recording duration: ${outcome.recordingDurationMs}` });
          }
          const [actionField, actionValue] = action();
          const shown = text(actionField, actionValue);
          if (kind === 'unclassified-action' && args.path !== undefined) {
            const relative = path('file.path', args.path);
            if (relative && relative.text !== shown?.text) {
              if (!summary.length) addSummary({ projected: relative });
              else if (relative.text.length <= 200) return { ...details(field('actionSummary', canonical(actionField, actionValue))), title: relative };
            }
          }
          return details({
            ...field('toolName', kind === 'unclassified-action' ? undefined : kind),
            ...field('actionSummary', canonical(actionField, actionValue)),
          });
        }
        default: {
          const [actionField, actionValue] = action();
          const relative = path('file.path', args.path);
          addSummary(cached(actionField, actionValue)?.part());
          return { itemKind: type, ...field('title', relative && relative.text !== text(actionField, actionValue)?.text && relative.text.length <= 200
            ? relative : cursorPublishedText(type === 'unknown' ? 'Cursor tool' : kind)) };
        }
      }
    })();
    return { ...result, ...field('summary', summary.length ? display.compose(summary, { limit: AGENT_PROTOCOL_SUMMARY_MAX_LENGTH }) : undefined) };
  }

  function finishCall(key: string, call: Call, settlement: 'completed' | 'failed' | 'canceled') {
    if (call.shellOutput) pub.textEvidence(key, call.shellOutput.later());
    const effect = !call.evidence.failed && Object.keys(call.outcome).length > 0;
    pub.complete(key, settlement, call.pendingSnapshot ? shape(call, call.outcome, call.evidence.error, effect) : undefined);
    call.completed = true;
  }

  function tool(raw: { id: unknown; kind: unknown; args?: unknown; result?: unknown; status: unknown; parent?: string },
    source: 'callback' | 'stream' = 'callback') {
    const id = string(raw.id);
    if (!id) { native.diagnostic('cursor_tool_identity_unknown'); return; }
    const kind = string(raw.kind) ?? 'unknown';
    const { key, call } = known(id, kind, raw.parent);
    if (itemKind(call.kind) === 'unknown' && itemKind(kind) !== 'unknown') call.kind = kind;
    const fields = nativeToolPayload(raw.result);
    const outcome = { ...call.outcome, ...fields };
    call.outcome = outcome;
    const args = Object.entries(record(raw.args)).filter(([, value]) => value !== null && value !== undefined);
    const duplicateStart = source === 'stream' && call.callbackObserved && raw.result == null &&
      args.every(([field, value]) => JSON.stringify(value) === JSON.stringify(call.args[field]));
    call.callbackObserved ||= source === 'callback';
    Object.assign(call.args, Object.fromEntries(args));
    if (itemKind(call.kind) === 'unknown') {
      native.diagnostic('cursor_tool_kind_unknown');
      const inferred = recognizableTool(call.args, outcome);
      if (raw.status === 'completed' || inferred !== 'unclassified-action') call.kind = inferred ?? call.kind;
    }
    if (call.kind === 'shell') inspectCursorShellResult(raw.result, native);
    const final = raw.status === 'completed' || raw.status === 'error';
    if (call.completed) return;
    // A later mirror can confirm arrival after a known native completion.
    // Its own phase still determines how to apply any snapshot it carries.
    const confirmation = source === 'stream' && call.terminalSources.has('callback') &&
      typeof raw.status === 'string' && raw.status !== 'running' && raw.status !== 'pending';
    if (final || confirmation) call.terminalSources.add(source);
    const { evidence } = call;
    evidence.observe(raw.status, raw.result, call.kind);
    Object.assign(outcome, field('exitCode', evidence.exitCode), field('signal', evidence.signal));
    const parent = call.parent;
    if (call.kind === 'task') {
      observeChild(cursorTaskObservation(collaboration.callKey(id, parent), call.args, raw.result, raw.status, parent));
    }
    const refs = () => ({
      ...(parent === undefined ? { itemId: id } : {
        ...collaboration.childReference(parent), ...(artifactTools.has(call.kind) ? { itemId: id } : {}),
      }),
      ...(call.kind === 'mcp' ? {
        ...field('mcpServerId', mcpName(call.args.providerIdentifier) === undefined ? string(call.args.providerIdentifier) : undefined),
        ...field('mcpToolId', mcpName(call.args.toolName) === undefined ? string(call.args.toolName) : undefined),
      } : {}),
    });

    const representedResult = raw.result !== null && typeof raw.result === 'object';
    const effect = !evidence.failed && evidence.terminal && representedResult;
    const item = shape(call, outcome, evidence.error, effect);
    if (evidence.terminal) call.pendingSnapshot = true;
    if (!pub.has(key) && evidence.terminal) pub.update(key, shape(call, {}), 'in_progress', refs);
    if (!evidence.terminal && !duplicateStart) {
      const signature = createHash('sha256').update(JSON.stringify(item)).digest('hex');
      if (source === 'callback' || signature !== call.runningSignature) {
        pub.update(key, item, 'in_progress', refs);
        delete call.pendingSnapshot;
      }
      call.runningSignature = signature;
    }
    notices.toolResult(call.kind, outcome, refs());
    if (item.itemKind === 'command_execution') {
      // Each copy's new text publishes at its own arrival.
      pub.textSnapshot(key, 'command_output', (call.shellOutput ??= createCursorShellOutput()).snapshot(fields, final));
      if (final) call.shellFinal = true;
    }
    if (item.itemKind === 'file_change' && (evidence.terminal || Object.keys(fields).length > 0)) {
      call.fileOutput ??= new Set();
      for (const value of fileOutput(call.args, outcome)) if (!call.fileOutput.has(value)) {
        call.fileOutput.add(value);
        pub.nativeValue(key, 'file_change_output', value);
      }
    }
    if (!evidence.failed && (evidence.terminal || representedResult)) {
      const plan = item.itemKind === 'plan';
      const observation = plan ? JSON.stringify([outcome.todos ?? call.args.todos, call.args.plan])
        : string(call.kind === 'generateImage' ? outcome.filePath : call.kind === 'recordScreen' ? outcome.path : undefined);
      if (observation !== undefined && observation !== call.artifactOutput) {
        call.artifactOutput = observation;
        const artifactRefs = parent === undefined && plan ? undefined : refs();
        const artifactId = plan ? cursorPlan(pub, display, call.args, outcome, artifactRefs)
          : cursorMediaArtifact(pub, display, cwd, call.kind, outcome, artifactRefs);
        if (parent !== undefined && artifactId !== undefined) collaboration.artifact(parent, artifactId);
      }
    }
    // Local nested callbacks have no SDK stream mirror. Root tools join
    // both terminal views when available, or finish at the run cut. A root
    // command's output can continue after its result, so it finishes at the cut.
    const settlement = evidence.terminal && evidence.outcome();
    const streaming = parent === undefined && item.itemKind === 'command_execution';
    if (settlement && call.kind !== 'task' && !streaming && (parent !== undefined || call.terminalSources.size === 2)) {
      finishCall(key, call, settlement);
    }
  }

  return {
    tool,
    has(id: unknown) { return typeof id === 'string' && calls.has(JSON.stringify([undefined, id])); },
    finish(runOutcome: 'completed' | 'failed' | 'canceled') {
      for (const [key, call] of calls) {
        if (!call.completed) finishCall(key, call, call.evidence.outcome() ?? (runOutcome === 'canceled' ? 'canceled' : 'failed'));
      }
    },
    shell: shells.legacy,
    shellToolCall: shells.identified,
  };
}
