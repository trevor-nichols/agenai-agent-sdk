// ------------------------------------------------------------------------------------------------
//                surfaceInventory.test.ts - Every route and event type OpenCode documents, sends or is called on has a disposition (D29)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_RECORDINGS, openCodeRecordingPath, readOpenCodeRecording } from '../src/testing/index.js';
import { DRIVES } from './support/drives.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration } from './support/harness.js';
import {
  openCodeDocumentEvents,
  openCodeDocumentRoutes,
  SURFACE_INVENTORY as inventory,
  surfaceInventoryProblems,
  surfaceRouteOf as routeOf,
  type SurfaceInventory,
  type SurfaceSources,
} from './support/surface.js';
import { createTransport } from './support/transport.js';

const testExists = (file: string) => existsSync(new URL(`../${file}`, import.meta.url));

type Census = Readonly<{ recorded: number; received: number }>;

/**
 * Every recording driven with a login, a sign-out and OpenCode's revert: the requests the provider made and every event
 * type it received, and for each recording how many event types it holds and the provider received.
 */
async function drive(): Promise<Readonly<{ called: readonly string[]; received: readonly string[]; census: Readonly<Record<string, Census>> }>> {
  const called: string[] = [];
  const received = new Set<string>();
  const census: Record<string, Census> = {};
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  for (const name of OPENCODE_RECORDINGS) {
    const transport = createTransport();
    // OpenCode's interrupt events race the provider's activity read after an interrupt; the census waits for the read.
    const harness = await createOpenCodeHarness({ events: [readOpenCodeRecording(name)], catalogs, interruptEventsAfterActiveRead: true,
      messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_a', type: 'user' }, { id: 'msg_b', type: 'user' }] } },
    { driverConfiguration: { credentials: 'harness-login' }, options: { fetch: transport.fetch, limits: { loginPollIntervalMs: 20 } } });
    try {
      const outputs: AgentProviderOutput[] = [];
      const session = await DRIVES[name]((selections = []) => harness.createSession(openCodeSelectedConfiguration(selections)), { outputs, results: [] });
      if (name === 'native-turn' && session.operations.kind === 'supported') {
        for (const [index, operationId] of ['revert-last-turn', 'undo-revert', 'revert-last-turn', 'keep-revert'].entries()) {
          await session.operations.invokeOperation({ observationTurnId: parseAgentTurnId(`op-${operationId}-${index}`), invocation: {
            invocationId: parseAgentOperationInvocationId(`op-${operationId}-${index}`), operationId: parseAgentOperationId(operationId),
            expectedRevision: 1, values: [] } });
        }
        const port = harness.instance.adapter.authentication;
        if (port.kind === 'supported') {
          for await (const output of port.start({ attemptId: 'inventory', flow: 'browser', methodId: 'openai:chatgpt-browser' })) {
            if (output.kind === 'authentication' && output.progress.status === 'awaiting_user') await port.cancel({ attemptId: 'inventory' });
          }
          await port.signOut?.();
        }
      }
    } finally {
      const requests = harness.requests().flatMap((entry) => (entry.kind === 'request' ? [`${entry.method} ${entry.path}`] : []));
      called.push(...requests);
      for (const event of transport.events) received.add(String(event.type));
      census[name] = { recorded: new Set(readOpenCodeRecording(name).flatMap(({ event }) => (event ? [String(event.type)] : []))).size,
        received: new Set(transport.events.map((event) => String(event.type))).size };
      await harness.dispose();
    }
  }
  return { called, received: [...received], census };
}

/** What each recording's playback holds and drives; a recording removed, or its playback changed, changes its row. */
const CENSUS: Readonly<Record<string, Census>> = {
  compaction: { recorded: 9, received: 10 },
  // OpenCode left the first turn's prompt undelivered when its execution failed; the provider withdraws it (`session.inbox.cancelled`).
  'execution-failures': { recorded: 6, received: 7 },
  'image-and-skill': { recorded: 28, received: 29 },
  'model-variant': { recorded: 13, received: 14 },
  'native-turn': { recorded: 35, received: 36 },
  'nested-subagents-interrupt': { recorded: 25, received: 25 },
  'plan-agent': { recorded: 16, received: 17 },
  'todos-mcp-question-subagent': { recorded: 23, received: 24 },
};

let sources: Promise<SurfaceSources & Readonly<{ census: Readonly<Record<string, Census>> }>> | undefined;
/** The recorded OpenAPI document, the recorded traffic, and what the provider did when driven through every recording. */
const allSources = () => sources ??= (async () => {
  const document = JSON.parse(readFileSync(new URL('../fixtures/v2.2.5/openapi.json', import.meta.url), 'utf8'));
  const recorded = OPENCODE_RECORDINGS.flatMap((name) => readOpenCodeRecording(name).flatMap(({ event }) => (event ? [String(event.type)] : [])));
  const login = (JSON.parse(readFileSync(openCodeRecordingPath('authentication'), 'utf8')) as { exchanges: { request: { method: string; path: string } }[] })
    .exchanges.map(({ request }) => `${request.method} ${request.path}`);
  const { called, received, census } = await drive();
  return { documentRoutes: openCodeDocumentRoutes(document), documentEvents: openCodeDocumentEvents(document),
    recordedEvents: [...recorded, ...received], recordedRequests: login, calledRequests: called, census };
})();

test('every route and event type OpenCode documents, records or is called on has a disposition, and each one the provider calls is supported',
  { timeout: 300_000 }, async () => {
    const all = await allSources();
    assert.deepEqual(surfaceInventoryProblems(inventory, all, testExists), []);
    const called = [...new Set(all.calledRequests)].map((request) => routeOf(...request.split(' ') as [string, string]));
    for (const route of ['POST /api/session/{sessionID}/revert/stage', 'POST /api/session/{sessionID}/revert/commit', 'DELETE /api/session/{sessionID}/revert']) {
      assert.ok(called.includes(route), `${route} was exercised`);
    }
    // Prompt attribution reads depend on whether inbox events arrive before the receipt.
    const censusRequests = called.filter((route) => route !== 'GET /api/session/{sessionID}/inbox'
      && route !== 'GET /api/session/{sessionID}/message/{messageID}');
    assert.deepEqual({ routes: all.documentRoutes.length, events: new Set([...all.documentEvents, ...all.recordedEvents]).size,
      requests: censusRequests.length }, { routes: 169, events: 97, requests: 36 }, 'the census OpenCode 2.2.5 and the recordings give');
    assert.deepEqual(all.census, CENSUS, 'each recording\'s playback, by name');
  });

type Kind = 'operations' | 'beyondDocument' | 'events';

/** The inventory with one disposition taken away: the whole entry, or only its status. */
function without(kind: Kind, name: string, part: 'entry' | 'status'): SurfaceInventory {
  const entries = { ...inventory[kind] } as Record<string, unknown>;
  if (part === 'entry') delete entries[name];
  else entries[name] = { ...inventory[kind][name], status: undefined };
  return { ...inventory, [kind]: entries };
}

test('taking away any single disposition, or only its status, makes the inventory check fail and name it', { timeout: 300_000 },
  async () => {
    const all = await allSources();
    const dispositions = (['operations', 'beyondDocument', 'events'] as const).flatMap((kind) => Object.keys(inventory[kind]).map((name) => [kind, name] as const));
    const unnoticed = dispositions.flatMap(([kind, name]) => (['entry', 'status'] as const).flatMap((part) => {
      const problems = surfaceInventoryProblems(without(kind, name, part), all, testExists);
      return problems.some((problem) => problem.includes(name)) ? [] : [`${kind} ${name} (${part})`];
    }));
    assert.deepEqual(unnoticed, []);
    assert.equal(dispositions.length, 267, 'every disposition is taken away whole and by its status');
  });
