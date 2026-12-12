// ------------------------------------------------------------------------------------------------
//                router.ts - Cursor ingress routing and fallback stream reconciliation
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { AGENT_OPERATION_OUTPUT_TEXT_MAX_LENGTH, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH } from '@agen-ai/agent-protocol';
import type { RunResult } from '@cursor/sdk';
import type { CursorCollaboration, CursorTaskObservation } from './collaboration.js';
import type { CursorObservation } from './ingress.js';
import type { CursorDisplay } from './display.js';
import { cursorDeltaUpdate, record, string, type CursorNative } from './native.js';
import { createCursorNotices, cursorTrimmedSummaryNotice as trimmedNotice } from './notices.js';
import { cursorPublishedText } from './textGuard.js';
import type { CursorPublication } from './publication.js';
import { createCursorTextPosition } from './textPosition.js';
import { createCursorTools, cursorTaskObservation } from './tools.js';
import { visitSnapshotTasks, visitTaskLinks } from './taskIdentity.js';

export function createCursorRouter(pub: CursorPublication, display: CursorDisplay, collaboration: CursorCollaboration, native: CursorNative, manual: boolean, cwd: string) {
  const notices = createCursorNotices(pub, display);
  const tools = createCursorTools(pub, display, collaboration, native, cwd, notices, observeTask);
  function observeTask(task: CursorTaskObservation) {
    collaboration.task(pub, task);
    const parent = collaboration.childOwner(task.callId);
    visitSnapshotTasks(record(task.result).conversationSteps, (id, args, result, phase) => {
      observeTask(cursorTaskObservation(collaboration.callKey(id, parent), args, result, phase, parent));
    });
  }
  const requests = new Set<string>();
  const usage = { delta: [] as unknown[], stream: [] as unknown[] };
  let activeText: 'assistant_message' | 'reasoning' | undefined;
  let sawAssistant = false;
  let assistant: ReturnType<typeof createCursorTextPosition> | undefined;
  let nativeTurnEnded = false;
  const mirrors = new Map<string, number>();
  function isMirror(key: string, source: 'delta' | 'stream') {
    const pending = mirrors.get(key) ?? 0;
    const direction = source === 'delta' ? 1 : -1;
    const remaining = pending + direction;
    if (remaining === 0) mirrors.delete(key);
    else mirrors.set(key, remaining);
    return pending * direction < 0;
  }

  function textMirror(kind: 'assistant_message' | 'reasoning', value: unknown, source: 'delta' | 'stream') {
    if (typeof value !== 'string' || !value) return;
    const key = createHash('sha256').update(kind).update(value).digest('base64');
    if (isMirror(key, source)) return;
    if (kind === 'assistant_message') sawAssistant = true;
    text(kind, value);
  }

  function endThinking(duration: unknown, source: 'delta' | 'stream') {
    if (typeof duration === 'number' && isMirror(`thinking:${duration}`, source)) return;
    if (activeText === 'reasoning') closeText();
  }
  let compactionFailed = false;
  let compactionFallback = false;
  let manualCompletion: { phase: 'completed' | 'failed'; fallback: boolean } | undefined;
  let deferredCompaction: { phase: 'completed' | 'failed'; fallback: boolean } | undefined;
  const summaryMirrors = new Map<string, number>();
  let summary: { raw: string; value: ReturnType<CursorDisplay['memo']> } | undefined;
  let completed: { fallback: boolean; value?: NonNullable<ReturnType<CursorDisplay['memo']>> } | undefined;
  const summaryKey = 'cursor-summary';

  const closeText = (status: 'completed' | 'failed' | 'canceled' = 'completed') => {
    if (activeText) pub.complete(activeText, status);
    activeText = undefined;
    assistant = undefined;
    nativeTurnEnded = false;
  };
  function text(kind: 'assistant_message' | 'reasoning', value: unknown) {
    if (typeof value !== 'string' || !value) return;
    if (activeText !== kind || nativeTurnEnded) {
      closeText();
      pub.update(kind, { itemKind: kind });
      activeText = kind;
      if (kind === 'assistant_message') assistant = createCursorTextPosition();
    }
    assistant?.append(value);
    pub.delta(kind, kind === 'reasoning' ? 'reasoning_text' : 'assistant_text', value);
  }
  function observeSummary(raw: unknown) {
    if (typeof raw === 'string' && summary?.raw !== raw) {
      summary = { raw, value: display.memo('compaction.summary', raw) };
      return true;
    }
    return false;
  }
  function summaryItem(fallback = false) {
    const raw = summary?.value?.fit({ limit: AGENT_PROTOCOL_SUMMARY_MAX_LENGTH });
    const preview = fallback && raw !== undefined ? cursorPublishedText(trimmedNotice)
      : summary?.value?.fit({ limit: 500, trim: true });
    const text = raw ?? (fallback ? cursorPublishedText(trimmedNotice) : undefined);
    return {
      itemKind: 'context_compaction' as const, ...(text === undefined ? {} : { summary: text }),
      details: { trigger: manual ? 'manual' : 'automatic', ...(preview?.text ? { summaryPreview: preview } : {}) },
    };
  }
  function compact(status: unknown, fallback: boolean, source: 'delta' | 'stream') {
    const unknown = status !== 'running' && status !== 'completed' && status !== 'error';
    const phase = status === 'running' || unknown
      ? 'running' : status === 'completed' ? 'completed' : 'failed';
    const key = `${phase}:${fallback}`;
    const count = summaryMirrors.get(key) ?? 0;
    if (source === 'delta') summaryMirrors.set(key, count + 1);
    else if (count) {
      summaryMirrors.set(key, count - 1);
      return;
    }
    if (phase === 'running' && status === 'running' && deferredCompaction) {
      finishCompaction(deferredCompaction.phase, deferredCompaction.fallback);
    }
    closeText();
    if (!pub.has(summaryKey)) pub.update(summaryKey, summaryItem());
    if (fallback && !compactionFallback) {
      compactionFallback = true;
      notices.compactionFallback();
      if (phase === 'running') pub.update(summaryKey, summaryItem(true));
    }
    if (phase === 'running') return;
    compactionFailed ||= phase === 'failed';
    if (manual) manualCompletion = { phase, fallback: compactionFallback };
    else if (!summary && !fallback) deferredCompaction = { phase, fallback: compactionFallback };
    else finishCompaction(phase, compactionFallback);
  }

  function finishCompaction(phase: 'completed' | 'failed', fallback: boolean) {
    deferredCompaction = undefined;
    if (manual && phase === 'completed') completed = { fallback, ...(fallback || !summary?.value ? {} : { value: summary.value }) };
    pub.complete(summaryKey, phase, summaryItem(fallback));
    summary = undefined;
    compactionFallback = false;
  }
  function onDelta(value: unknown, parent?: string) {
    const update = record(value);
    if (parent) {
      collaboration.open(pub, parent);
      if (update.type === 'step-started' || update.type === 'step-completed') {
        collaboration.step(parent, update.stepId, update.type === 'step-started');
        return;
      }
      if (update.type === 'text-delta' || update.type === 'thinking-delta') {
        collaboration.progress(pub, parent, update.type === 'text-delta' ? 'assistant_text' : 'reasoning_text', update.text);
        return;
      }
      if (update.type === 'thinking-completed') {
        collaboration.progress(pub, parent, 'reasoning_text', '', true);
        collaboration.progress(pub, parent, 'unknown', '', true);
        return;
      }
      if (['turn-ended', 'summary', 'summary-started', 'summary-completed'].includes(String(update.type))) return;
    }
    switch (update.type) {
      case 'text-delta': textMirror('assistant_message', update.text, 'delta'); break;
      case 'thinking-delta': textMirror('reasoning', update.text, 'delta'); break;
      case 'thinking-completed': endThinking(update.thinkingDurationMs, 'delta'); break;
      case 'tool-call-started':
      case 'tool-call-completed':
      case 'partial-tool-call': {
        const tool = record(update.toolCall);
        if (!parent) closeText();
        else if (typeof update.callId === 'string') collaboration.toolStep(parent, update.callId);
        tools.tool({ id: update.callId, kind: tool.type, args: tool.args, result: tool.result,
          ...(parent ? { parent } : {}), status: update.type === 'tool-call-completed' ? 'completed' : 'running' },
        'callback');
        break;
      }
      case 'tool-call-delta':
        if (typeof update.callId === 'string') {
          onDelta(update.taskUpdate, collaboration.childOwner(collaboration.callKey(update.callId, parent)));
        }
        break;
      case 'shell-output-delta':
        if (!parent) tools.shell(update.event);
        else native.diagnosticOnce('cursor_shell_field_unknown');
        break;
      case 'shell-tool-call-delta':
        if (parent) { native.diagnosticOnce('cursor_shell_field_unknown'); break; }
        if (!tools.has(update.callId)) closeText();
        tools.shellToolCall(update);
        break;
      case 'turn-ended':
        if (update.usage !== undefined && usage.delta.length < 256) usage.delta.push(update.usage);
        if (activeText === 'assistant_message') nativeTurnEnded = true;
        else closeText();
        break;
      case 'summary-started': compact('running', false, 'delta'); break;
      case 'summary':
        closeText();
        observeSummary(update.summary);
        pub.update(summaryKey, summaryItem(compactionFallback));
        break;
      case 'summary-completed':
        compact(update.failed === true ? 'error' : update.failed === undefined || update.failed === false ? 'completed' : undefined,
          update.fallback === true, 'delta');
        break;
      case 'model-call-completed':
      case 'token-delta':
      case 'step-started':
      case 'step-completed':
      case 'tool-requests-listed':
      case 'user-message-appended':
        break;
      default:
        native.diagnostic('cursor_message_kind_unknown');
        if (parent) {
          const tool = record(update.toolCall);
          if (typeof update.callId === 'string' && Object.keys(tool).length) {
            collaboration.toolStep(parent, update.callId);
            tools.tool({ id: update.callId, kind: tool.type, args: tool.args, result: tool.result, parent, status: undefined });
          } else if (typeof update.text === 'string') collaboration.progress(pub, parent, 'unknown', update.text);
          else if (typeof update.thinkingDurationMs === 'number') {
            collaboration.progress(pub, parent, 'reasoning_text', '', true);
            collaboration.progress(pub, parent, 'unknown', '', true);
          }
        }
    }
  }

  return {
    connection(value: unknown) {
      if (record(value).state === 'reconnecting') {
        pub.endNativeText();
        collaboration.retry(pub);
      }
      notices.connection(value);
    },
    learn(observation: CursorObservation) {
      visitTaskLinks(observation, collaboration, collaboration.bind);
    },
    ready(observation: CursorObservation) {
      if (observation.kind !== 'message' && observation.kind !== 'follow-up') return true;
      const message = record(observation.value);
      const agent = string(message.agent_id);
      return message.type !== 'task' || !agent || collaboration.agentOwner(agent) !== undefined;
    },
    attach(observation: CursorObservation) {
      visitTaskLinks(observation, collaboration, (call) => collaboration.attach(pub, call));
    },
    delta(envelope: unknown) {
      onDelta(cursorDeltaUpdate(envelope));
    },
    late(envelope: unknown) {
      const update = cursorDeltaUpdate(envelope);
      if (update.type === 'tool-call-completed' && typeof update.callId === 'string') {
        const tool = record(update.toolCall);
        observeTask(cursorTaskObservation(update.callId, tool.args, tool.result, 'completed'));
      } else onDelta(update);
    },
    get compactionFailed() { return compactionFailed || (pub.has(summaryKey) && !manualCompletion); },
    // A completed manual compaction's receipt carries Cursor's own summary, or Cursor's report that
    // it saved a trimmed conversation instead.
    summary() {
      const text = completed?.value?.fit({ limit: AGENT_OPERATION_OUTPUT_TEXT_MAX_LENGTH, trim: true })?.text;
      return text || (completed?.fallback ? trimmedNotice : 'Cursor completed summarization without returning its summary.');
    },
    message(value: unknown) {
      const message = record(value);
      if (manual && !['summary', 'usage', 'status', 'system'].includes(String(message.type))) {
        native.diagnostic('cursor_compaction_message_ignored');
        return;
      }
      switch (message.type) {
        case 'assistant': {
          const content = record(message.message).content;
          if (Array.isArray(content)) {
            for (const entry of content.map(record)) {
              if (typeof entry.text === 'string') textMirror('assistant_message', entry.text, 'stream');
              else if (entry.type === 'tool_use' && entry.name === 'task') {
                tools.tool({ id: entry.id, kind: entry.name, args: entry.input, status: 'running' }, 'stream');
              }
            }
          }
          break;
        }
        case 'thinking':
          if (typeof message.thinking_duration_ms === 'number' && message.text === '') endThinking(message.thinking_duration_ms, 'stream');
          else textMirror('reasoning', message.text, 'stream');
          break;
        case 'tool_call': {
          const truncated = record(message.truncated);
          notices.toolTruncation(message.call_id, truncated.args, truncated.result);
          if (!tools.has(message.call_id)) closeText();
          tools.tool({ id: message.call_id, kind: message.name, args: message.args, result: message.result, status: message.status }, 'stream');
          break;
        }
        case 'summary':
          compact(message.status, message.fallback === true, 'stream');
          break;
        case 'task': {
          const agent = string(message.agent_id);
          if (agent) collaboration.fromStream(pub, agent, message.status, message.text,
            () => native.diagnostic('cursor_task_identity_provisional'));
          break;
        }
        case 'usage':
          if (message.usage !== undefined && usage.stream.length < 256) usage.stream.push(message.usage);
          break;
        case 'request': {
          const id = string(message.request_id);
          if (!id || requests.has(id) || requests.size >= 256) break;
          requests.add(id);
          pub.event('runtime.warning', { code: 'cursor_request_unanswerable', message: 'Cursor reported a request without a headless response API.' });
          break;
        }
        case 'status':
          notices.status(message.status, message.message);
          break;
        case 'system':
        case 'user':
          break;
        default: native.diagnostic('cursor_message_kind_unknown');
      }
    },
    flush(settlement: () => 'completed' | 'failed' | 'canceled', report: (cause: unknown) => void, closing: boolean, run?: RunResult) {
      function flushPart(pending: () => void) {
        try { pending(); }
        catch (cause) { report(cause); }
      }
      const result = run?.result;
      let nativeSummary = false;
      flushPart(() => {
        nativeSummary = manual && observeSummary(result);
        if (manualCompletion) finishCompaction(manualCompletion.phase, manualCompletion.fallback);
        if (deferredCompaction) finishCompaction(deferredCompaction.phase, deferredCompaction.fallback);
      });
      collaboration.settle(pub, flushPart);
      flushPart(() => tools.finish(settlement()));
      flushPart(() => {
        if (pub.has(summaryKey)) {
          pub.complete(summaryKey, settlement() === 'canceled' ? 'canceled' : 'failed',
            nativeSummary ? summaryItem(compactionFallback) : undefined);
        }
        // The SDK reports its last assistant step as the terminal result.
        // A matching prefix establishes which still-open item it extends.
        if (!manual && typeof result === 'string') {
          if (assistant) {
            const update = assistant.observe(result, false);
            if (update) pub.textSnapshot('assistant_message', 'assistant_text', [{ channel: 'assistant_text', ...update }], true);
            else if (assistant.later !== undefined) pub.textEvidence('assistant_message', { assistant_text: assistant.later });
          } else if (!sawAssistant) text('assistant_message', result);
        }
        closeText(settlement());
      });
      flushPart(() => collaboration.turnEnded(pub, settlement(), closing, () => native.diagnostic('cursor_subagent_outcome_unknown')));
      flushPart(() => notices.finish(run?.error?.message));
      return usage.delta.length ? usage.delta : usage.stream;
    },
  };
}
