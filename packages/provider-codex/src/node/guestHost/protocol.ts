// ------------------------------------------------------------------------------------------------
//                protocol.ts - Bounded Codex supervisor frames - Binary Node streams and Zod
// ------------------------------------------------------------------------------------------------

import type { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { z } from 'zod/v4';
import { failureReasons, userCodePattern, verificationUrl, type GuestMessage } from '../guest/contract.js';

const frameSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('challenge'),
    verificationUrl: z.literal(verificationUrl),
    userCode: z.string().regex(userCodePattern),
  }),
  z.strictObject({ kind: z.literal('identity'), binding: z.string().regex(/^sha256:[a-f0-9]{64}$/u) }),
  z.strictObject({ kind: z.literal('completed') }),
  z.strictObject({
    kind: z.literal('failed'),
    reason: z.enum(failureReasons),
  }),
]);

// The only allowed reply sequence has at most three short ASCII records. Diagnostics have a separate budget.
const MAX_FRAME_BYTES = 512;
const MAX_STDOUT_BYTES = 3 * (MAX_FRAME_BYTES + 1);
const MAX_STDERR_BYTES = 64 * 1024;

export async function readFrames(output: Readable, receive: (frame: GuestMessage) => void): Promise<void> {
  let remaining = MAX_STDOUT_BYTES;
  let partial = '';
  for await (const bytes of output) {
    if (!(bytes instanceof Uint8Array) || bytes.length > remaining) throw new Error();
    remaining -= bytes.length;
    // Latin-1 preserves every byte. Only the supervisor's exact ASCII serialization is admitted.
    const lines = (partial + Buffer.from(bytes).toString('latin1')).split('\n');
    partial = lines.pop()!;
    if (partial.length > MAX_FRAME_BYTES) throw new Error();
    for (const line of lines) {
      if (line.length > MAX_FRAME_BYTES) throw new Error();
      const parsed: unknown = JSON.parse(line);
      // JSON.parse alone silently overwrites duplicate keys.
      if (JSON.stringify(parsed) !== line) throw new Error();
      receive(frameSchema.parse(parsed));
    }
  }
  if (partial.length) throw new Error();
}

export async function discardDiagnostics(output: Readable): Promise<void> {
  let remaining = MAX_STDERR_BYTES;
  for await (const bytes of output) {
    if (!(bytes instanceof Uint8Array) || bytes.length > remaining) throw new Error();
    remaining -= bytes.length;
  }
}

export function acceptIdentity(input: Writable): Promise<void> {
  input.end(Buffer.from('{"kind":"accept"}\n'));
  return finished(input, { readable: false, cleanup: true });
}
