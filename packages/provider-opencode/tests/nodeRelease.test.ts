// ------------------------------------------------------------------------------------------------
//                nodeRelease.test.ts - A collaboration node's identity is fixed when it leaves the instance (item 6, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_VERSION, parseAgentCollaborationId, parseAgentIsoDateTime, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentEventOutput } from '@agen-ai/agent-runtime';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { createOpenCodeDisplay } from '../src/node/displayText.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { decodeOpenCodeNative } from '../src/node/raw.js';
import { OPENCODE_TEST_SESSION_ID } from './support/harness.js';

const SECRET = 'L7tv0xQ9late';
const native = (text: string) => decodeOpenCodeNative(JSON.stringify(text));

test('a node a turn mapped before a credential was learned, and released after, is rendered as it leaves: no credential, and nothing '
  + 'to tell', () => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: { LATECOMER_API_KEY: SECRET } }));
  const display = createOpenCodeDisplay(guard);
  const collaborationId = parseAgentCollaborationId('opencode-collaboration-release');
  const raw = native(`Review ${SECRET}`);
  display.nameCollaboration(collaborationId, () => ({ title: display.text(raw, 200, 'collaboration.title')!,
    objective: display.text(raw, 4_000, 'collaboration.objective')! }));
  const at = parseAgentIsoDateTime('2026-11-22T00:00:00.000Z');
  const node = { collaborationId, rootCollaborationId: collaborationId, role: 'delegate', title: 'pending', objective: 'pending',
    status: 'running', usage: { kind: 'unavailable' }, createdAt: at, updatedAt: at };
  const mapped = display.publishOutput(createAgentEventOutput({ protocolVersion: AGENT_PROTOCOL_VERSION, sessionId: OPENCODE_TEST_SESSION_ID,
    turnId: parseAgentTurnId('1'), occurredAt: at, type: 'collaboration.updated', payload: { node } }));
  // OpenCode's catalog names the variable only now, while the node waits at the boundary.
  guard.observeIntegrations({ data: [{ id: 'latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] }] });
  const released = display.republishOutput(mapped);
  assert.ok(released.kind === 'event' && released.event.type === 'collaboration.updated');
  assert.deepEqual([released.event.payload.node.title, released.event.payload.node.objective], ['Review [REDACTED]', 'Review [REDACTED]']);
  assert.deepEqual(display.latePublishedFields(), []);
  // Fixed from then on: an inspect returns it as released.
  assert.equal(display.publishCollaborationNode({ ...released.event.payload.node }).title, 'Review [REDACTED]');
});
