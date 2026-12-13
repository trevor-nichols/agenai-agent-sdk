import { randomBytes, randomUUID } from 'node:crypto';

import { OPENCODE_REQUEST_TIMEOUT_MS } from './constants.js';
import { nativeId, nativeRecord } from './events/types.js';
import type { OpenCodeIngressLedger } from './ingressLedger.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeInboxObligations } from './teardown.js';
import { openCodeUnreachable, type OpenCodeHttpClient } from './transport/client.js';
import { within } from './within.js';

function compactionId() {
  // The 2.2.5 recordings sort messages by the low 48 bits of milliseconds * 4096 followed by entropy.
  const time = BigInt.asUintN(48, BigInt(Date.now()) << 12n).toString(16).padStart(12, '0');
  const suffix = Array.from(randomBytes(14), (byte) => '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[byte % 62]).join('');
  return `msg_${time}${suffix}`;
}

type Submission = Readonly<{
  client: Pick<OpenCodeHttpClient, 'request' | 'requestTimeoutMs'>;
  ingress: Pick<OpenCodeIngressLedger, 'enqueued'>;
  inbox: Pick<OpenCodeInboxObligations, 'submit'>;
  nativeSessionId: string;
  body: object;
  owned: boolean;
  purpose: 'prompt' | 'compaction' | 'steer';
  admit?: () => void;
  dispatched?: () => void;
  owner: OpenCodeWriteOwner;
  caller?: AbortSignal;
}>;

/** The application can leave admission pending. An attached inbox keeps collecting the exact entry for cleanup. */
export function submitOpenCodePrompt(input: Submission): Promise<string | undefined> {
  const reset = Promise.withResolvers<unknown>();
  const waitForEvidence = (work: Promise<string | undefined>, error: unknown) =>
    within(work, AbortSignal.timeout(input.client.requestTimeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS)).catch(() => { throw error; });
  const admission = input.inbox.submit(accept => {
    input.admit?.();
    return writeOpenCodePrompt(input, accept, (error, evidence) => {
      if (!input.owned || input.purpose === 'steer') reset.resolve(error);
      if (!input.owned) return evidence;
      if (input.purpose === 'steer') throw error;
      return waitForEvidence(evidence, error);
    });
  }, { sessionId: input.nativeSessionId, purpose: input.purpose });
  const fallback = reset.promise.then(error => {
    if (input.purpose === 'steer') throw error;
    return waitForEvidence(admission, error);
  });
  const waiting = Promise.race([admission, fallback]);
  return input.caller ? within(waiting, input.caller) : waiting;
}

/** Only the enqueue carrying this request's identity can substitute for its receipt. */
async function writeOpenCodePrompt(input: Submission, accept: (id: string) => void,
  onReset: (error: unknown, evidence: Promise<string>) => Promise<string | undefined>): Promise<string | undefined> {
  const compact = input.purpose === 'compaction';
  // User prompts retain OpenCode's own time-ordered message IDs. Their native metadata carries the request identity.
  const id = compact ? compactionId() : randomUUID();
  const body = compact ? { ...input.body, id } : { ...input.body, metadata: { agenaiSubmission: id } };
  const session = `/api/session/${encodeURIComponent(input.nativeSessionId)}`;
  // The recording names the inbox ID in SSE. Read the native user payload while queued or the user message after delivery.
  const identify = async (message: string, pending: boolean) => {
    if (pending) {
      const response = nativeRecord(await input.client.request({ operation: 'session.inbox.list', method: 'GET', path: `${session}/inbox` }));
      const entry = Array.isArray(response?.data) ? response.data.map(nativeRecord).find((row) => row?.id === message && row.type === 'user') : undefined;
      return nativeId(nativeRecord(nativeRecord(entry?.payload)?.metadata)?.agenaiSubmission);
    }
    const record = nativeRecord(nativeRecord(await input.client.request({ operation: 'session.message.get', method: 'GET',
      path: `${session}/message/${encodeURIComponent(message)}` }))?.data);
    return record?.type === 'user' && record.id === message ? nativeId(nativeRecord(record.metadata)?.agenaiSubmission) : undefined;
  };
  const evidence = input.ingress.enqueued(input.nativeSessionId, id, compact ? undefined : identify, accept);
  let settlement: Promise<void> | undefined;
  const route = compact ? 'compact' : 'prompt';
  try {
    const reply = input.client.request({ operation: compact ? 'session.compact' : 'session.prompt', method: 'POST',
      path: `${session}/${route}`, body,
      ...(input.dispatched ? { dispatched: input.dispatched } : {}), decided: evidence.seen, exchanged: (settled) => { settlement = settled.then(() => undefined); },
      owner: input.owner });
    return await Promise.race([reply.then((answer) => nativeId(nativeRecord(nativeRecord(answer)?.data)?.id)), evidence.seen]);
  } catch (error) {
    if (!settlement || !openCodeUnreachable(error)) throw error;
    return await onReset(error, evidence.seen);
  } finally {
    if (settlement) void settlement.then(evidence.cancel);
    else evidence.cancel();
  }
}
