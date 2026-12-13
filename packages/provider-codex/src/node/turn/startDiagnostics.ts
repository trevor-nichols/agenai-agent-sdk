import { AGENT_PROTOCOL_JSON_BYTES_LIMIT } from '@agen-ai/agent-protocol';

import type { CodexMappedMessage } from '../mapperTypes.js';
import { CodexTurnMappingError } from './mappingError.js';

const MAX_PENDING_DIAGNOSTICS = 64;
/** What Codex may report before the turn's own start, a hook without a turn included; it follows `turn.started`. */
const BEFORE_START = new Set(['runtime.warning', 'provider.diagnostic', 'collaboration.updated', 'progress.updated']);

export function createCodexTurnStartOrdering() {
  let started = false;
  let pendingBytes = 0;
  const pending: CodexMappedMessage['events'][number][] = [];

  return (mapped: CodexMappedMessage): CodexMappedMessage => {
    const events: CodexMappedMessage['events'][number][] = [];
    for (const observation of mapped.events) {
      if (observation.event.type === 'turn.started') {
        started = true;
        events.push(observation, ...pending);
        pending.length = 0;
        pendingBytes = 0;
      } else if (!started && BEFORE_START.has(observation.event.type)) {
        const bytes = Buffer.byteLength(JSON.stringify(observation), 'utf8');
        if (pending.length === MAX_PENDING_DIAGNOSTICS || pendingBytes + bytes > AGENT_PROTOCOL_JSON_BYTES_LIMIT) {
          throw new CodexTurnMappingError('codex_pending_start_diagnostics_limit');
        }
        pending.push(observation);
        pendingBytes += bytes;
      } else {
        if (!started && pending.length > 0) {
          throw new CodexTurnMappingError('codex_turn_data_before_start');
        }
        events.push(observation);
      }
    }
    return { ...mapped, events };
  };
}
