// Percent and form decoding with the input span that produced each UTF-16 unit.
import type { CodexTokenRange } from './streamCredentials.js';

interface DecodedComponent {
  readonly text: string;
  readonly offsets: readonly CodexTokenRange[];
}

const units = /(?:%[\da-f]{2})+|./gisu;

/** Consume one UTF-8 scalar or one maximal invalid prefix, as the form decoder does. */
function utf8End(bytes: Uint8Array, start: number): number {
  const lead = bytes[start]!;
  const length = lead >= 0xc2 && lead <= 0xdf ? 2
    : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
  let end = start + 1;
  while (end < bytes.length && end < start + length) {
    const first = end === start + 1;
    const lower = first && lead === 0xe0 ? 0xa0 : first && lead === 0xf0 ? 0x90 : 0x80;
    const upper = first && lead === 0xed ? 0x9f : first && lead === 0xf4 ? 0x8f : 0xbf;
    const byte = bytes[end]!;
    if (byte < lower || byte > upper) break;
    end++;
  }
  return end;
}

function strictPercent(raw: string): boolean {
  try {
    decodeURIComponent(raw);
    return true;
  } catch {
    return false;
  }
}

/** Rust's u8::from_str_radix allows a leading plus within a two-character escape. */
const otlpPercent = (text: string) => text.replace(/%\+([\da-f])/giu, '%0$1');
export const codexOtlpPercentDecodes = (raw: string) => strictPercent(otlpPercent(raw));

export function codexDecodeComponent(raw: string, mode: 'percent' | 'lossy-percent' | 'form' | 'otlp' | 'literal'): DecodedComponent {
  const input = mode === 'otlp' ? otlpPercent(raw) : raw;
  const form = mode === 'form';
  if (mode === 'literal' || (!form && mode !== 'lossy-percent' && !strictPercent(input))) {
    return { text: raw, offsets: Array.from({ length: raw.length }, (_, start) => ({ start, end: start + 1 })) };
  }

  let text = '';
  const offsets: CodexTokenRange[] = [];
  for (const { 0: unit, index } of input.matchAll(units)) {
    if (unit.startsWith('%') && unit.length > 1) {
      const bytes = Buffer.from(unit.replaceAll('%', ''), 'hex');
      for (let start = 0; start < bytes.length;) {
        const end = utf8End(bytes, start);
        const decoded = bytes.subarray(start, end).toString('utf8');
        text += decoded;
        const span = { start: index + start * 3, end: index + end * 3 };
        for (let at = 0; at < decoded.length; at++) offsets.push(span);
        start = end;
      }
    } else {
      text += form ? unit === '+' ? ' ' : unit.toWellFormed() : unit;
      for (let at = index; at < index + unit.length; at++) offsets.push({ start: at, end: at + 1 });
    }
  }
  return { text, offsets };
}
