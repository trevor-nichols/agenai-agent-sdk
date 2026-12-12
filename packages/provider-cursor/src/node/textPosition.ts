// ------------------------------------------------------------------------------------------------
//                textPosition.ts - Reconcile streamed text and native snapshots
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

const width = 16;
const budget = 8 * 1024 * 1024;
const digest = (text: string) => createHash('sha256').update(text, 'utf16le').digest();
type Fragment = { order: number; length: number; digest?: Buffer; prefixes?: Buffer };

// Each span has a distinct arrival index. Including it in the hash binds identical text to
// its own position. XOR lets two interleaved positions combine their full-copy fingerprints
// without retaining either transcript, even after their individual digest tables fill.
function combine(target: Buffer, part: Buffer) {
  for (let i = 0; i < target.length; i++) target[i] = target[i]! ^ part[i]!;
}
function addSpan(target: Buffer, order: number, whole: Buffer) {
  combine(target, createHash('sha256').update(String(order)).update(':').update(whole).digest());
}

export function createCursorTextPosition(nextOrder?: () => number) {
  let length = 0;
  let appended = 0;
  let fragments: Fragment[] = [];
  let later: string | undefined;
  const fingerprint = Buffer.alloc(32);
  let remaining = budget - fingerprint.length;

  function append(text: string) {
    if (text) {
      const order = nextOrder ? nextOrder() : appended++;
      const whole = digest(text);
      addSpan(fingerprint, order, whole);
      const span: Fragment = { order, length: text.length };
      if (remaining >= whole.length) {
        span.digest = whole;
        remaining -= whole.length;
      }
      // Leave room for later spans when a single incoming fragment would exhaust the table.
      const available = Math.floor(remaining / width);
      const count = text.length - 1 <= available ? text.length - 1 : Math.floor(available / 2);
      if (count) {
        const hash = createHash('sha256');
        const prefixes = Buffer.alloc(count * width);
        for (let i = 0; i < count; i++) hash.update(text[i]!, 'utf16le').copy().digest().copy(prefixes, i * width, 0, width);
        span.prefixes = prefixes;
        remaining -= prefixes.length;
      }
      fragments.push(span);
      length += text.length;
    }
    return text;
  }

  function agrees(snapshot: string) {
    const full = snapshot.length >= length;
    const seen = Buffer.alloc(32);
    let offset = 0;
    for (const span of fragments) {
      const rest = snapshot.length - offset;
      if (!rest) break;
      const piece = snapshot.slice(offset, offset + span.length);
      if (rest < span.length) {
        // A shorter final can carry new content. Publish it when the retained evidence
        // cannot establish equality, so a genuine contradiction is never dropped.
        return !!span.prefixes && rest * width <= span.prefixes.length
          && span.prefixes.subarray((rest - 1) * width, rest * width).equals(digest(piece).subarray(0, width));
      }
      const whole = digest(piece);
      if (span.digest ? !span.digest.equals(whole) : !full) return false;
      if (full) addSpan(seen, span.order, whole);
      offset += span.length;
    }
    return !full || fingerprint.equals(seen);
  }

  return {
    append,
    get later() { return later; },
    get length() { return length; },
    get fragments(): readonly Fragment[] { return fragments; },
    get fingerprint(): Readonly<Buffer> { return fingerprint; },
    join(previous: { length: number; fragments: readonly Fragment[]; fingerprint: Readonly<Buffer> }) {
      length += previous.length;
      combine(fingerprint, previous.fingerprint);
      // Attached steps keep their offsets for later evidence. Transfer the same span objects
      // so the old attachment cannot retain digest buffers the joined position discarded.
      for (const span of previous.fragments) {
        if (span.digest && remaining < span.digest.length) delete span.digest;
        if (span.digest) remaining -= span.digest.length;
        if (span.prefixes && remaining < span.prefixes.length) delete span.prefixes;
        if (span.prefixes) remaining -= span.prefixes.length;
      }
      fragments = [...fragments, ...previous.fragments].sort((a, b) => a.order - b.order);
    },
    observe(snapshot: unknown, final: boolean) {
      if (typeof snapshot !== 'string') return;
      if (snapshot.length < length && !final) { later = snapshot; return; }
      if (!agrees(snapshot)) {
        later = final ? undefined : snapshot;
        if (!final) return;
        length = 0;
        appended = 0;
        // Attached steps still hold these spans for their offsets.
        for (const span of fragments) {
          delete span.digest;
          delete span.prefixes;
        }
        fragments = [];
        fingerprint.fill(0);
        remaining = budget - fingerprint.length;
        return { value: append(snapshot), replace: true as const };
      }
      later = undefined;
      return snapshot.length > length ? { value: append(snapshot.slice(length)), replace: false as const } : undefined;
    },
  };
}
