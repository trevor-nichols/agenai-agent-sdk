import { AGENT_PROTOCOL_PROVIDER_REFERENCE_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { createProviderLocalEventId } from '@agen-ai/provider-kit/node';

import { codexIdString } from './protocol.js';

const OPAQUE = /^(?![\s\S]*[\u0000-\u001F\u007F-\u009F])\S(?:[\s\S]*\S)?$/u;

/** Preserve a usable native reference. Alias an opaque value that cannot fit without losing its identity. */
export function codexNativeReference(value: unknown): string | undefined {
  const id = codexIdString(value);
  if (id === undefined) return undefined;
  return id.length <= AGENT_PROTOCOL_PROVIDER_REFERENCE_MAX_LENGTH && OPAQUE.test(id)
    ? id : createProviderLocalEventId('codex', 'reference', id);
}
