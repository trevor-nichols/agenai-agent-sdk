// ------------------------------------------------------------------------------------------------
//                diagnostics.ts - Bounded redacted ACP stderr capture and transport notes - Dependencies: streams
// ------------------------------------------------------------------------------------------------

import type { Readable } from 'node:stream';

const SECRET_ASSIGNMENT = /\b(api[_-]?key|authorization|bearer|password|secret|token)\b\s*[:=]\s*[^\s,;]+/giu;
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/giu;
const MAX_TRANSPORT_NOTES = 16;

function redactDiagnostic(value: string): string {
  return value
    .replace(SECRET_ASSIGNMENT, '$1=[REDACTED]')
    .replace(BEARER_VALUE, 'Bearer [REDACTED]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '?');
}

export interface AcpDiagnostics {
  readonly snapshot: () => readonly string[];
  /** Keeps the latest transport notes after the stderr lines; a note must carry no peer content. */
  readonly note: (entry: string) => void;
  readonly dispose: () => void;
}

export function createAcpDiagnostics(
  stderr: Readable | undefined,
  maxBytes: number,
): AcpDiagnostics {
  let retained = '';
  let notes: readonly string[] = [];
  let disposed = false;
  const onData = (chunk: Buffer | Uint8Array | string) => {
    retained += Buffer.from(chunk).toString('utf8');
    const retainedBuffer = Buffer.from(retained, 'utf8');
    if (retainedBuffer.byteLength > maxBytes) {
      retained = retainedBuffer.subarray(retainedBuffer.byteLength - maxBytes).toString('utf8');
    }
  };
  stderr?.on('data', onData);

  return Object.freeze({
    snapshot: () => Object.freeze([
      ...redactDiagnostic(retained)
        .split(/\r?\n/u)
        .filter((line) => line.length > 0)
        .slice(-128),
      ...notes,
    ]),
    note: (entry: string) => {
      if (!disposed) notes = [...notes.slice(1 - MAX_TRANSPORT_NOTES), entry];
    },
    dispose: () => {
      disposed = true;
      stderr?.off('data', onData);
      retained = '';
      notes = [];
    },
  });
}
