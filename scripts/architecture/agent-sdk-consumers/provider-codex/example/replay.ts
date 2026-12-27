// ------------------------------------------------------------------------------------------------
//                replay.ts - Review a trusted terminal in a fresh process with only the portable Codex entry
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import type { AgentHostTurnResult } from '@agen-ai/agent-host';
import type { AgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';
import { CODEX_TURN_SELECTION_SOURCE, parseCodexTurnSelection, type CodexTurnSelection } from '@agen-ai/provider-codex';

export interface JournalRecord {
  readonly sessionId: AgentSessionId;
  readonly result: AgentHostTurnResult;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly terminal: AgentProviderEventOutput;
}

// This process receives the host's own JSON snapshot. A persistent journal would need authentication first.
const record: JournalRecord = JSON.parse(readFileSync(0, 'utf8'));
const { event, evidence } = record.terminal;
assert.equal(event.type, 'turn.completed');
assert.equal(event.payload.outcome, 'completed');
assert.equal(event.payload.outcome, record.result.outcome);
assert.equal(event.sessionId, record.sessionId);
assert.equal(event.turnId, record.result.turnId);
assert.equal(evidence?.source, CODEX_TURN_SELECTION_SOURCE);
assert.throws(() => parseCodexTurnSelection({ ...evidence, source: 'turn/completed' }), TypeError);

function matches(report: CodexTurnSelection) {
  return report.kind === 'reported' && report.admission === 'checked_before_send' && report.reroutes.length === 0
    && report.threadId === event.providerRefs?.conversationId && report.turnId === event.providerRefs.turnId
    && [report.requested, report.observed].every((choice) =>
      choice.model === record.model && choice.reasoningEffort === record.reasoningEffort);
}

const report = parseCodexTurnSelection(evidence);
assert.equal(report.kind, 'reported');
assert.ok(matches(report));
assert.ok(!matches({ ...report, turnId: 'different-turn' }));
assert.ok(!matches({ ...report, observed: { ...report.observed, reasoningEffort: 'high' } }));
process.stdout.write(JSON.stringify({ admission: report.admission, source: report.source, ...report.observed }));
