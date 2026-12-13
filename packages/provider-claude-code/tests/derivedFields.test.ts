// ------------------------------------------------------------------------------------------------
//                derivedFields.test.ts - A field cut from a native value is cut after it is settled (D56)
// ------------------------------------------------------------------------------------------------
// D56's bounded-field rule for derived text: the whole native value is settled first, then the published
// text is cut. A piece settled on its own would end or start where the native value does not, so a run
// that diverges in the whole value would be taken as a value's end or start. An MCP tool's server and
// name are both cut from Claude's one tool name, and a file change's path from Claude's absolute path.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';

import { runTestTurn } from './support/harness.js';
import { editedRecording } from './support/recordings.js';
import { withFixture } from './support/requestsFixtures.js';

const answerAll = (request: AgentRequest) => (request.requestKind === 'approval'
  ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId } as never
  : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } as never);
const renamed = (name: string, from: string, to: string) => editedRecording(name, (events) => JSON.parse(JSON.stringify(events).replaceAll(from, to)));
const details = (events: readonly AgentEvent[], kind: string) => events.flatMap((event) => event.type === 'item.started'
  && (event.payload as { itemKind?: string }).itemKind === kind ? [(event.payload as { details?: Record<string, unknown> }).details ?? {}] : []);

test('an MCP tool\'s server and name are cut from Claude\'s whole tool name after it is settled', { timeout: 60_000 }, async (t) => {
  // The server ends with ten characters of the secret and the name starts with its last eight: neither run ends or starts the tool name.
  const secret = 'tok-FAKE-0000-16';
  const name = 'mcp__docs-tok-FAKE-0__-0000-16-lookup';
  const { session } = await withFixture(t, renamed('mcp', 'mcp__spike-echo__echo', name), { extraSecretValues: [secret] });
  const turn = await runTestTurn(session as never, 'Use MCP.', answerAll);
  await session.close({ reason: 'shutdown' });
  const calls = details(turn.events as AgentEvent[], 'mcp_tool_call').map((call) => ({ server: call.serverName, tool: call.toolName }));
  const renamedCalls = calls.filter((call) => call.server !== 'spike-echo' && call.server !== 'caller-echo');
  assert.ok(renamedCalls.length > 0, 'the MCP call is published');
  assert.deepEqual(renamedCalls, renamedCalls.map(() => ({ server: 'docs-tok-FAKE-0', tool: '-0000-16-lookup' })));
});

test('a file change\'s relative path is cut from Claude\'s whole path after it is settled', { timeout: 60_000 }, async (t) => {
  // The relative path starts with the last fifteen characters of the secret, which is not where Claude's absolute path starts.
  const secret = 'tok-FAKE-000-relpath-key';
  const { session } = await withFixture(t, renamed('native-turn', 'notes.txt', '000-relpath-key-xyzw.md'), { extraSecretValues: [secret] });
  const turn = await runTestTurn(session as never, 'Write it.', answerAll);
  await session.close({ reason: 'shutdown' });
  const events = (turn.events as AgentEvent[]).filter((event) => event.type === 'item.completed' || event.type === 'item.updated');
  const paths = events.flatMap((event) => ((event.payload as { details?: { changes?: { path: string }[] } }).details?.changes ?? []).map((change) => change.path));
  assert.ok(paths.length > 0, 'the file change is published');
  assert.deepEqual([...new Set(paths)], ['000-relpath-key-xyzw.md']);
});
