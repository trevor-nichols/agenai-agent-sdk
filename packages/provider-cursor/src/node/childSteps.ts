// ------------------------------------------------------------------------------------------------
//                childSteps.ts - Ordered content positions for Cursor child transcripts
// ------------------------------------------------------------------------------------------------

import { AGENT_COLLABORATION_PROGRESS_MAX_LENGTH } from '@agen-ai/agent-protocol';
import type { CursorDisplay } from './display.js';
import { record, string } from './native.js';
import type { CursorPublication, CursorReferences } from './publication.js';
import { fitCursorText, joinCursorText, projectCursorSpan, sliceCursorText, type CursorPublishedText, type CursorTextView } from './textGuard.js';
import { createCursorTextPosition } from './textPosition.js';

export type ChildTextKind = 'assistant_text' | 'reasoning_text' | 'unknown';
type TextStep = {
  kind: ChildTextKind;
  index?: number;
  readonly position: ReturnType<typeof createCursorTextPosition>;
  writer: NativeText;
  suffixWriter?: NativeText;
  tape: Tape;
  key: string;
  initialPosition: number;
  reference: string;
  publication?: CursorPublication;
  sealed: boolean;
  started: boolean;
  detached: boolean;
  openedAt: number;
  boundary?: number;
  final: boolean;
  preview: Array<{ order: number; text: CursorPublishedText; cut?: 'leading' | 'content' }>;
  leadingPreviewLength: number;
  leadingPreviewFull?: true;
  previewLength: number;
  previewFull?: true;
};
type NativeText = { view: CursorTextView<boolean>; end: boolean };
type Fragment = { writer: NativeText; step: TextStep; length: number };
type Tape = { view: CursorTextView<TextStep>; pending: Fragment[]; bytes: number; relaxed: boolean };
type StepOutcome = 'completed' | 'failed' | 'canceled';
type Step = TextStep | { toolId: string; openedAt: number };
type Suffix = { position: ReturnType<typeof createCursorTextPosition>; final: boolean; step?: TextStep };
type Transcript = {
  steps: Step[]; joined: TextStep[]; active: TextStep | undefined; recent: TextStep | undefined;
  suffix: Suffix | undefined; tapes: Set<Tape>;
};

function readStep(value: unknown) {
  const step = record(value);
  const assistant = record(step.assistantMessage);
  const thinking = record(step.thinkingMessage);
  if (typeof assistant.text === 'string') return { kind: 'assistant_text' as const, text: assistant.text };
  if (typeof thinking.text === 'string') return { kind: 'reasoning_text' as const, text: thinking.text };
  return { toolId: string(record(step.toolCall).toolCallId) };
}

export function createCursorChildSteps(display: CursorDisplay, refs: () => CursorReferences, childKey: string, order: () => number) {
  let steps: Step[] = [];
  let joined: TextStep[] = [];
  const tools = new Set<string>();
  let active: TextStep | undefined;
  let recent: TextStep | undefined;
  let index: number | undefined;
  let sequence = 0;
  let publishedFragments = 0;
  let suffix: Transcript['suffix'];
  const tape: Tape = { view: display.view<TextStep>(), pending: [], bytes: 0, relaxed: false };
  const tapes = new Set([tape]);
  const newWriter = (): NativeText => ({ view: display.view<boolean>(true), end: false });
  const attachments = new Map<TextStep, TextStep[]>();

  function newText(kind: ChildTextKind, at?: number): TextStep {
    const key = JSON.stringify(['child-step', childKey, sequence++]);
    const initialPosition = at ?? steps.length;
    return { kind, ...(at === undefined ? {} : { index: at }), position: createCursorTextPosition(order),
      writer: newWriter(), tape, key, initialPosition,
      reference: `${display.localId('child-step', key)}:step:${initialPosition + 1}`,
      sealed: false, started: false, detached: false, openedAt: order(), final: false, preview: [], leadingPreviewLength: 0, previewLength: 0 };
  }
  function openItem(pub: CursorPublication, step: TextStep) {
    if (step.publication) return;
    const continuation = step.started ? ':continuation' : '';
    step.started = true;
    const itemKind = step.kind === 'assistant_text' ? 'assistant_message' : step.kind === 'reasoning_text' ? 'reasoning' : 'unknown';
    pub.update(step.key, { itemKind }, 'in_progress', () => {
      const evidence = step.index !== undefined && step.index !== step.initialPosition ? `:native-step:${step.index + 1}` : '';
      return { ...refs(), itemId: `${step.reference}${evidence}${continuation}` };
    });
    step.publication = pub;
  }

  function rememberPreview(step: TextStep, projection: CursorPublishedText) {
    if (step.previewFull || !projection.text) return;
    const bound = AGENT_COLLABORATION_PROGRESS_MAX_LENGTH;
    const leading = step.previewLength ? 0 : projection.text.length - projection.text.trimStart().length;
    if (leading && !step.leadingPreviewFull) {
      const prefix = fitCursorText(sliceCursorText(projection, 0, leading), { limit: bound - step.leadingPreviewLength });
      const cut = prefix.text.length < leading;
      step.preview.push({ order: order(), text: prefix, ...(cut ? { cut: 'leading' } : {}) });
      step.leadingPreviewLength += prefix.text.length;
      if (cut) step.leadingPreviewFull = true;
    }
    const content = sliceCursorText(projection, leading);
    if (!content.text) return;
    const preview = fitCursorText(content, { limit: bound - step.previewLength });
    const cut = preview.text.length < content.text.length;
    step.preview.push({ order: order(), text: preview, ...(cut ? { cut: 'content' } : {}) });
    step.previewLength += preview.text.length;
    if (cut) step.previewFull = true;
  }

  function drain(pub: CursorPublication | undefined, tape: Tape, end = false) {
    const { pending } = tape;
    function publish() {
      for (const span of tape.view.take(Infinity, end).parts) {
        const step = span.owner;
        const released = display.release('task.progress', projectCursorSpan(span));
        if (released.text && pub) openItem(pub, step);
        step.publication?.projectedDelta(step.key, step.kind, released);
        if (released.text && step.publication) publishedFragments++;
        rememberPreview(step, released);
      }
    }
    function advance(fragment: Fragment) {
      const result = fragment.writer.view.take(fragment.length, fragment.writer.end);
      fragment.length -= result.consumed;
      tape.bytes -= result.consumed * 2;
      for (const span of result.parts) if (span.owner) tape.view.append(span.text, fragment.step, span.marks);
      return result.consumed > 0;
    }
    while (pending.length) {
      const first = pending[0]!;
      if (!first.length) { pending.shift(); continue; }
      if (advance(first)) continue;
      if (!pub?.textOverBound(pending.length, tape.bytes)) break;
      const blocked = new Set([first.writer]);
      for (const later of pending.slice(1)) {
        if (!later.length || blocked.has(later.writer)) continue;
        if (advance(later) && !tape.relaxed) {
          tape.relaxed = true;
          pub.relaxChildTextOrder();
        }
        if (later.length) blocked.add(later.writer);
      }
      for (let index = pending.length - 1; index > 0; index--) if (!pending[index]!.length) pending.splice(index, 1);
      break;
    }
    publish();
  }

  function write(pub: CursorPublication | undefined, step: TextStep, raw: string, end = false, later?: string, writer = step.writer) {
    const { tape } = step;
    if (raw) {
      if (pub) openItem(pub, step);
      writer.view.append(raw, true);
      tape.pending.push({ writer, step, length: raw.length });
      tape.bytes += raw.length * 2;
    }
    if (later !== undefined) writer.view.addEvidence(later);
    writer.end ||= end;
    drain(pub, tape);
  }

  function append(pub: CursorPublication, step: TextStep, raw: string) {
    if (step.writer.end) step.writer = newWriter();
    write(pub, step, step.position.append(raw));
  }

  function snapshotText(pub: CursorPublication, step: TextStep, update: { value: string; replace: boolean }, finishValue: boolean) {
    if (update.replace) write(pub, step, '', true, update.value);
    if (update.replace || step.sealed || step.writer.end) step.writer = newWriter();
    step.sealed = false;
    write(pub, step, update.value, finishValue);
  }

  function joinedEvidence(step: TextStep, text: string) {
    const joinedOffsets = new Map<number, number>();
    let offset = 0;
    for (const fragment of step.position.fragments) {
      joinedOffsets.set(fragment.order, offset);
      offset += fragment.length;
    }
    for (const previous of attachments.get(step) ?? []) {
      let own = 0;
      const offsets = previous.position.fragments.flatMap((fragment) => {
        const joined = joinedOffsets.get(fragment.order);
        const from = own;
        own += fragment.length;
        return joined === undefined ? [] : [{ own: from, joined, length: fragment.length }];
      });
      previous.writer.view.addEvidence(text, { offsets });
    }
  }
  function resetMarker() {
    active = undefined;
    recent = undefined;
    index = undefined;
  }
  function boundary() {
    if (active) active.boundary ??= order();
    active = undefined;
  }

  function observeSuffix(pub: CursorPublication, value: string, detached: boolean, final: boolean) {
    const field = suffix ??= { position: createCursorTextPosition(), final: false };
    if (field.final && !final) return;
    const update = field.position.observe(value, final && !field.final);
    field.final ||= final;
    if (!update) return;
    const previous = field.step;
    if (update.replace && previous?.suffixWriter) write(pub, previous, '', true, value, previous.suffixWriter);
    const last = steps.at(-1);
    const owner = previous ?? (last && 'kind' in last && last.kind === 'assistant_text' ? last : undefined);
    const step = owner && !owner.sealed ? owner : newText('assistant_text');
    if (step !== owner) steps.push(step);
    field.step = step;
    step.detached ||= detached;
    // The suffix is a separate native field, even when it is displayed
    // in the last assistant item. Its raw text feeds the same public view.
    if (final) step.writer.end = true;
    const writer = !step.suffixWriter || step.suffixWriter.end ? step.suffixWriter = newWriter() : step.suffixWriter;
    write(pub, step, update.value, false, undefined, writer);
  }

  function samePosition(left: TextStep, right: TextStep) {
    if (left.kind !== right.kind) return false;
    if (left.index !== undefined && right.index !== undefined) return left.index === right.index;
    return left.openedAt < (right.boundary ?? Infinity) && right.openedAt < (left.boundary ?? Infinity);
  }

  return {
    take(): Transcript {
      const transferred = { steps, joined, active, recent, suffix, tapes };
      steps = [];
      joined = [];
      resetMarker();
      return transferred;
    },
    adopt(other: Transcript, later: boolean) {
      const currentSteps = later ? other.steps : steps;
      const previousSteps = later ? steps : other.steps;
      const current = currentSteps.filter((step): step is TextStep => 'kind' in step);
      if (later) {
        active = other.active;
        recent = other.recent;
      }
      steps = [...currentSteps];
      joined.push(...other.joined);
      for (const tape of other.tapes) tapes.add(tape);
      for (const previous of previousSteps) {
        if (!('kind' in previous)) {
          if (!steps.some((step) => 'toolId' in step && step.toolId === previous.toolId)) steps.push(previous);
          continue;
        }
        const at = current.findIndex((step) => samePosition(step, previous));
        if (at === -1) {
          steps.push(previous);
          continue;
        }
        const [step] = current.splice(at, 1);
        if (!step) continue;
        step.position.join(previous.position);
        step.openedAt = Math.min(step.openedAt, previous.openedAt);
        step.index ??= previous.index;
        previous.index ??= step.index;
        const siblings = attachments.get(step) ?? [];
        siblings.push(previous);
        attachments.set(step, siblings);
        step.detached ||= previous.detached;
        step.final ||= previous.final;
        joined.push(previous);
      }
      steps.sort((a, b) => a.openedAt - b.openedAt);
      for (const step of other.steps) if ('toolId' in step) tools.add(step.toolId);
      if (other.suffix && (!suffix || (other.suffix.final && !suffix.final) ||
        (other.suffix.final === suffix.final && other.suffix.position.length > suffix.position.length))) suffix = other.suffix;
    },
    detach() {
      for (const step of [...joined, ...steps]) {
        if ('kind' in step && !step.sealed) step.detached = true;
      }
    },
    text(pub: CursorPublication, kind: ChildTextKind, raw: string, detached: boolean) {
      if (active && active.kind === 'unknown') active.kind = kind;
      if (!active || (kind !== 'unknown' && active.kind !== kind)) {
        boundary();
        active = newText(kind, index);
        // Only the first group after a start can claim its explicit position.
        index = undefined;
        steps.push(active);
      }
      recent = active;
      active.detached ||= detached;
      append(pub, active, raw);
    },
    boundary,
    step(id: unknown, started: boolean) {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return;
      if (!started && recent && recent.index === undefined) recent.index = id - 1;
      boundary();
      resetMarker();
      if (started) index = id - 1;
    },
    tool(id: string) {
      if (tools.has(id)) return;
      tools.add(id);
      boundary();
      resetMarker();
      steps.push({ toolId: id, openedAt: order() });
    },
    snapshot(pub: CursorPublication, value: unknown, resultSuffix: string | undefined, detached: boolean, final: boolean) {
      if (Array.isArray(value)) {
        const snapshot = value.map(readStep);
        const aligned = new Map<number, TextStep>();
        const unaligned: TextStep[] = [];
        let next = 0;
        for (const observed of steps) {
          if ('toolId' in observed) {
            const at = snapshot.findIndex((step, i) => i >= next && 'toolId' in step && step.toolId === observed.toolId);
            if (at !== -1) next = at + 1;
            continue;
          }
          const matches = (step: ReturnType<typeof readStep> | undefined) => step && 'kind' in step &&
            (observed.kind === 'unknown' || observed.kind === step.kind);
          const at = observed.index ?? snapshot.findIndex((step, i) => i >= next && matches(step));
          if (at < next || !matches(snapshot[at])) { unaligned.push(observed); continue; }
          aligned.set(at, observed);
          next = at + 1;
        }
        const ordered: Step[] = [];
        for (const [at, entry] of snapshot.entries()) {
          if (entry.kind === undefined) {
            if (entry.toolId) {
              tools.add(entry.toolId);
              const previous = steps.find((step) => 'toolId' in step && step.toolId === entry.toolId);
              ordered.push(previous ?? { toolId: entry.toolId, openedAt: order() });
            }
            continue;
          }
          const step = aligned.get(at) ?? newText(entry.kind, at);
          step.index = at;
          if (!step.publication) step.kind = entry.kind;
          if (final && attachments.has(step)) joinedEvidence(step, entry.text);
          const observed = step.position.observe(entry.text, final && !step.final);
          step.final ||= final;
          // A later native step marks the boundary of this value. Release
          // its held tail before projecting the next step of this copy.
          const finishValue = final && at < snapshot.length - 1;
          if (observed) {
            step.detached ||= detached;
            snapshotText(pub, step, observed, finishValue);
          } else if (finishValue) write(pub, step, '', true);
          ordered.push(step);
        }
        steps = [...ordered, ...unaligned];
        if (!active && !final) active = steps.findLast((step): step is TextStep => 'kind' in step);
      }
      if (resultSuffix !== undefined) observeSuffix(pub, resultSuffix, detached, final);
    },
    progress() {
      const parts = [...joined, ...steps].flatMap((step) => 'kind' in step ? step.preview : []);
      parts.sort((a, b) => a.order - b.order);
      const prefix: CursorPublishedText[] = [];
      let hasContent = false;
      for (const part of parts) {
        prefix.push(part.text);
        hasContent ||= Boolean(part.text.text.trimStart());
        if (part.cut === 'content' || (part.cut === 'leading' && hasContent)) break;
      }
      const result = display.derived(joinCursorText(prefix),
        { limit: AGENT_COLLABORATION_PROGRESS_MAX_LENGTH, trim: true });
      return result.text ? result : undefined;
    },
    retry(pub: CursorPublication) {
      for (const step of [...joined, ...steps]) {
        if (!('kind' in step) || step.sealed) continue;
        step.writer.end = true;
        if (step.suffixWriter) step.suffixWriter.end = true;
      }
      for (const current of tapes) drain(pub, current);
    },
    finish(pub: CursorPublication | undefined, outcome: StepOutcome, retain = false) {
      const initialFragments = publishedFragments;
      const text = [...joined, ...steps].filter((step): step is TextStep => 'kind' in step);
      for (const step of text) {
        if (step.sealed || (retain && step.detached)) continue;
        if (step.position.later !== undefined) step.writer.view.addEvidence(step.position.later);
        step.writer.end = true;
        if (step.suffixWriter) step.suffixWriter.end = true;
        step.sealed = true;
      }
      for (const tape of tapes) drain(pub, tape, !retain);
      for (const step of text) {
        step.publication?.complete(step.key, outcome);
        delete step.publication;
      }
      if (!retain || active?.sealed) resetMarker();
      return publishedFragments !== initialFragments;
    },
  };
}
