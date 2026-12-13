// ------------------------------------------------------------------------------------------------
//                conformance.test.ts - runAgentProviderConformance over recorded Claude Code sessions
// ------------------------------------------------------------------------------------------------

import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { runAgentProviderConformance } from '@agen-ai/agent-runtime/testing';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { sessionConfiguration, temporaryDirectory, writeProbeClaude } from './support/harness.js';

const STEER = '00000000-0000-4000-8000-0000000000ff';

/** The recorded subagent turn with the steering fold the steering recording shows: queued, then started in the turn. */
function steeredTurn(): ClaudeCodeSdkFixture {
  const fixture = firstTurn('subagents');
  const events = [...fixture.events];
  const prompt = events.findIndex((event) => event.kind === 'client' && event.action === 'push_user');
  const sessionId = (events.find((event) => event.kind === 'message' && (event.message as { session_id?: string }).session_id)!
    .message as { session_id: string }).session_id;
  const lifecycle = (state: string) => ({ kind: 'message', message: { type: 'command_lifecycle', command_uuid: STEER, state, session_id: sessionId } });
  events.splice(prompt + 1, 0, { kind: 'client', action: 'push_user', message: { uuid: STEER } }, lifecycle('queued'), lifecycle('started'));
  const result = events.at(-1)!.message as { user_message_uuids: string[] };
  events[events.length - 1] = { ...events.at(-1)!, message: { ...result, user_message_uuids: [...result.user_message_uuids, STEER] } };
  return { ...fixture, events };
}

/** The first turn of a recording: everything up to and including its first result. */
function firstTurn(name: string): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture(name);
  const end = fixture.events.findIndex((event) => event.kind === 'message' && (event.message as { type: string }).type === 'result');
  return { ...fixture, events: fixture.events.slice(0, end + 1) };
}

/** A copy of a recording whose uuids are all fresh, so it can follow the original in one session. */
function renumbered(fixture: ClaudeCodeSdkFixture, salt: string): ClaudeCodeSdkFixture['events'] {
  const text = JSON.stringify(fixture.events).replace(/00000000-0000-4000-8000-0000([0-9a-f]{8})/gu, (_match, tail: string) =>
    `00000000-0000-4000-8${salt}-0000${tail}`);
  return JSON.parse(text) as ClaudeCodeSdkFixture['events'];
}

/** Two recorded structured-output turns in one session, answering with the given objects. */
function structuredTurns(values: readonly Record<string, unknown>[]): ClaudeCodeSdkFixture {
  const recorded = firstTurn('structured-output');
  const withValue = (events: ClaudeCodeSdkFixture['events'], value: Record<string, unknown>) => events.map((event) =>
    event.kind === 'message' && (event.message as { type: string }).type === 'result'
      ? { ...event, message: { ...(event.message as object), structured_output: value } } : event);
  return { ...recorded, events: [...withValue(recorded.events, values[0]!), ...withValue(renumbered(recorded, '1'), values[1]!)] };
}

/**
 * The main session's recording when the conformance run starts with the compaction operation: Claude's own
 * `/compact` turn, then the steered subagent turn. The compaction turn's cumulative counts are kept below the
 * next turn's, as one continuous Claude Code session reports them.
 */
function compactThenSteered(): ClaudeCodeSdkFixture {
  const compact = firstTurn('compact-resume-fork-compact');
  const events = compact.events.map((event) => {
    const message = event.message as { type?: string; modelUsage?: Record<string, Record<string, unknown>> } | undefined;
    if (message?.type !== 'result' || !message.modelUsage) return event;
    const modelUsage = Object.fromEntries(Object.entries(message.modelUsage).map(([model, counts]) => [model,
      Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, typeof value === 'number' ? Math.min(value, 1) : value]))]));
    return { ...event, message: { ...message, modelUsage } };
  });
  return { ...compact, events: [...events, ...renumbered(steeredTurn(), '2')] };
}

/** Claude's recorded answers to the session's reads, before any recording is chosen by a first prompt. */
const RECORDED_READS = loadClaudeCodeFixture('config').events.filter((event) => event.kind === 'client_result');

test('Claude Code passes runtime conformance over its recorded sessions', { timeout: 60_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const executable = await writeProbeClaude(directory);
  const sdk = createScriptedClaudeSdk((options, prompt) => {
    if (options.forkSession === true) return firstTurn('compact-resume-fork-fork');
    if (typeof options.resume === 'string') return firstTurn('compact-resume-fork-resume');
    if (options.outputFormat) return structuredTurns([{ capital: 'Paris' }, { capital: 'Rome' }]);
    if (!prompt) return undefined;
    const text = (prompt as { message: { content: { text?: string }[] } }).message.content[0]?.text;
    if (text === '/compact') return compactThenSteered();
    return text === 'Review with subagents.' ? steeredTurn() : text === 'Run it.' ? loadClaudeCodeFixture('interrupt')
      : firstTurn('compact-resume-fork');
  }, { reads: RECORDED_READS });
  const schema = { type: 'object', properties: { capital: { type: 'string' } }, required: ['capital'], additionalProperties: false } as never;
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => sdk as never, pathToClaudeCodeExecutable: executable, env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') },
  });
  const report = await runAgentProviderConformance({
    driver,
    definition: { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-conformance'), driverConfiguration: {} },
    workingDirectory: directory,
    configuration: sessionConfiguration,
    configurationSelection: { key: 'permission_mode', expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId: 'acceptEdits' } },
    steeringInput: { parts: [{ type: 'text', text: 'Also be brief.' }] },
    operationInvocation: { invocationId: 'conformance-compact', operationId: 'compact-context', expectedRevision: 1, values: [] } as never,
    createSessionId: parseAgentSessionId('claude-conformance-create'),
    resumeSessionId: parseAgentSessionId('claude-conformance-resume'),
    branchSessionId: parseAgentSessionId('claude-conformance-branch'),
    abortedSessionId: parseAgentSessionId('claude-conformance-aborted'),
    interruptionSessionId: parseAgentSessionId('claude-conformance-interrupt'),
    turn: { turnId: parseAgentTurnId('conformance-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Review with subagents.' }] },
    interruptionTurn: { turnId: parseAgentTurnId('conformance-2'), interactionMode: 'default', parts: [{ type: 'text', text: 'Run it.' }] },
    resolutionFor: (request) => request.requestKind === 'approval'
      ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId }
      : undefined,
    structuredOutput: {
      sessionId: parseAgentSessionId('claude-conformance-structured'), plainSessionId: parseAgentSessionId('claude-conformance-plain'),
      schema, alternateSchema: { ...(schema as object), properties: { city: { type: 'string' } }, required: ['city'] } as never,
      turns: [
        { turn: { turnId: parseAgentTurnId('conformance-s1'), interactionMode: 'default', parts: [{ type: 'text', text: 'First capital.' }] }, expectedValue: { capital: 'Paris' } },
        { turn: { turnId: parseAgentTurnId('conformance-s2'), interactionMode: 'default', parts: [{ type: 'text', text: 'Second capital.' }] }, expectedValue: { capital: 'Rome' } },
      ],
      plainTurn: { turnId: parseAgentTurnId('conformance-p1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Plain turn.' }] },
    },
    branchSource: (binding, turnId) => ({ sessionId: parseAgentSessionId('claude-conformance-create'), binding,
      throughTurn: { turnId, historyAnchor: 'claude-fork-v1:00000000-0000-4000-8000-000000000099' as never } }),
    // Claude's own terminal login: the probe executable reports a signed-in account and never a new one, so only the cancel ends it.
    authenticationFlows: ['terminal'],
  });
  assert.ok(report.checks.includes('create_session'));
  assert.ok(report.checks.includes('request_resolution'));
  for (const check of ['authentication_state', 'authentication_flow', 'authentication_read_beside_login']) assert.ok(report.checks.includes(check), check);
  process.stdout.write(`conformance checks: ${report.checks.length}\n`);
});
