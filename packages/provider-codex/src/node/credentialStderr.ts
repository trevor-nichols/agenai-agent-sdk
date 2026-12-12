// ------------------------------------------------------------------------------------------------
//                credentialStderr.ts - Codex's stderr with every credential of the instance replaced, chunk boundaries included - Dependencies: credentials, streamCredentials
// ------------------------------------------------------------------------------------------------

import type { CodexCredentialSet } from './credentials.js';
import type { CodexStderrSink } from './diagnostics.js';
import { createCodexStreamCredentials, redactCodexValue, type CodexCredentialValues, type CodexMeasuredSpan } from './streamCredentials.js';

/** One Codex process's stderr. */
export interface CodexStderrStream {
  /** Unpublished bytes are matched with their neighbours but never written to the sink. */
  readonly write: (chunk: Uint8Array, published?: boolean) => void;
  readonly end: () => void;
}

const STREAMS = Symbol('codex.stderr.streams');
type CodexStreamingStderrSink = CodexStderrSink & { readonly [STREAMS]?: () => CodexStderrStream };

/** Bytes as a string of one character per byte, so a chunk that ends inside a character is scanned exactly. */
const BYTES = 'latin1';

/** The credentials as such strings of their UTF-8 bytes, longest first. */
function credentialBytes(values: CodexCredentialValues): CodexCredentialValues {
  const measuredSpans = new Map<string, CodexMeasuredSpan[]>();
  for (const value of values) {
    const encoded = Buffer.from(value).toString(BYTES);
    const spans = measuredSpans.get(encoded) ?? [];
    for (const span of values.measuredSpans?.get(value) ?? [{ start: 0, end: value.length }]) {
      spans.push({
        start: Buffer.byteLength(value.slice(0, span.start)),
        end: Buffer.byteLength(value.slice(0, span.end)),
        ...(span.byteMinimum === undefined ? {} : { minimum: span.byteMinimum }),
      });
    }
    measuredSpans.set(encoded, spans);
  }
  return Object.assign([...measuredSpans.keys()].sort((left, right) => right.length - left.length), { measuredSpans });
}

/** Codex's stderr is one native byte value and one public stream per process. */
export function createCodexCredentialStderr(sink: CodexStderrSink | undefined, credentials: CodexCredentialSet): CodexStderrSink | undefined {
  if (sink === undefined) return undefined;
  const open = (): CodexStderrStream => {
    let known: readonly string[] | undefined;
    let bytes: CodexCredentialValues = [];
    const stream = createCodexStreamCredentials(() => {
      const current = credentials.values();
      if (known !== current) {
        known = current;
        bytes = credentialBytes(current);
      }
      return bytes;
    });
    const flush = () => {
      for (const { text } of stream.drain()) sink(Buffer.from(text, BYTES));
    };
    return {
      write(chunk, published = true) {
        stream.append(0, Buffer.from(chunk).toString(BYTES), published);
        flush();
      },
      end() {
        stream.settle();
        flush();
      },
    };
  };
  return Object.assign((chunk: Uint8Array) => sink(Buffer.from(redactCodexValue(Buffer.from(chunk).toString(BYTES), credentialBytes(credentials.values())), BYTES)), { [STREAMS]: open });
}

/** The stream one process writes its stderr to; a plain sink receives each chunk as it is. */
export function openCodexStderr(sink: CodexStderrSink | undefined): CodexStderrStream | undefined {
  if (sink === undefined) return undefined;
  const streams = (sink as CodexStreamingStderrSink)[STREAMS];
  return streams ? streams() : { write: (chunk, published = true) => { if (published) sink(chunk); }, end: () => undefined };
}

/** Prepare the guard before any held bytes reach its stream, including release after an early exit. */
export function beforeCodexStderr(sink: CodexStderrSink, prepare: () => void): CodexStderrSink {
  return Object.assign((chunk: Uint8Array) => { prepare(); return sink(chunk); }, { [STREAMS]: () => {
    const stream = openCodexStderr(sink)!;
    return {
      write(chunk: Uint8Array, published?: boolean) { prepare(); stream.write(chunk, published); },
      end() { prepare(); stream.end(); },
    };
  } });
}
