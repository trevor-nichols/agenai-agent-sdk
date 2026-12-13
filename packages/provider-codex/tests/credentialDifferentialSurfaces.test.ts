// ------------------------------------------------------------------------------------------------
//                credentialDifferentialSurfaces.test.ts - Codex's answers no recording holds, replayed with a credential and with an ordinary value - Dependencies: credentialDifferentialSurfaces
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonValue } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE } from './support/accountQuotaNativeServer.js';
import {
  afterReadiness,
  answering,
  observingQuota,
  placed,
  readBranched,
  readEnvironment,
  readLogin,
  readOpening,
  readPlanTurn,
  readResumed,
  readSignIn,
  surfaceBaseline,
  surfaceDifferences,
  type Reader,
  type Surface,
  type SurfaceDifference,
} from './support/credentialDifferentialSurfaces.js';
import { matrixCredentialRoutes } from './support/displayPlanting.js';
import { reviewSkill, skillsList } from './support/environmentFixture.js';
import { CANCEL_REQUEST, PLANTING_TURNS, playTurn } from './support/plantedTurns.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';

/** A turn that starts, carries `messages`, and completes. */
const shortTurn = (turnId: string, messages: readonly CodexAppServerInboundMessage[] = []): CodexRecordedTurn => ({
  threadId: 'thread-short', turnId, beforeApproval: [turnStarted('thread-short', turnId), ...messages, turnCompleted('thread-short', turnId)], afterApproval: [],
});

const CHATGPT_ACCOUNT = { account: { type: 'chatgpt', email: 'member@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
const PLUGIN = { id: 'docs@local', name: 'docs', version: '1.2.0', localVersion: null, installed: true, enabled: true };
/** Every inventory Codex reports for an environment, each with the strings its readers map. */
const INVENTORIES: Readonly<Record<string, CodexJsonValue>> = {
  'skills/list': skillsList('{{cwd}}', [reviewSkill('{{cwd}}', { description: 'Review the change.' })]),
  'plugin/installed': { marketplaces: [{ name: 'local', path: '{{cwd}}/.agents/plugins/marketplace.json', plugins: [PLUGIN] }], marketplaceLoadErrors: [] },
  'plugin/read': { plugin: {
    summary: PLUGIN, description: 'Search the docs.', skills: [{ name: 'docs:search', path: '/plugins/docs/skills/search/SKILL.md', enabled: true }],
    hooks: [{ key: 'docs-hook', eventName: 'preToolUse' }], apps: [{ id: 'connector_docs', name: 'Docs Connector' }],
    appTemplates: [{ name: 'Docs Template' }], mcpServers: ['docs-mcp'], scheduledTasks: [{ name: 'Nightly index' }],
  } },
  'app/installed': { apps: [{ id: 'connector_docs', runtimeName: 'docs_runtime', enabled: true, callable: true }] },
  'app/read': { apps: [{ id: 'connector_docs', name: 'Docs Connector', description: 'Reads the team wiki.' }], missingAppIds: [] },
  'mcpServerStatus/list': { data: [{ name: 'docs-mcp', authStatus: 'unsupported', runtimeStatus: null, tools: {}, resources: [], resourceTemplates: [] }], nextCursor: null },
};
/**
 * The inventory each environment read plants in, and those its details come from. Each catalog then lists one
 * entry, since the order of several follows their ids, which digest the planted value.
 */
const ENVIRONMENT_READS: readonly (readonly [method: string, companions: readonly string[]])[] = [
  ['skills/list', []], ['plugin/installed', ['plugin/read']], ['plugin/read', ['plugin/installed']],
  ['app/installed', ['app/read']], ['app/read', ['app/installed']], ['mcpServerStatus/list', []],
];
const inventories = (method: string, companions: readonly string[]) => (planted: CodexJsonValue) => ({ answers: Object.fromEntries([method, ...companions].map((name) =>
  [name, (request: CodexAppServerRequest, cwd: string) => ({ id: request.id, result: placed(name === method ? planted : INVENTORIES[name]!, cwd) }) as CodexAppServerInboundMessage])) });

const SOURCE_TURNS = [{ id: 'turn-source', status: 'completed' }];
/** The source thread, and the child Codex forked, which it reads back as the fork answered. */
const threadRead = (fork: CodexJsonValue) => (request: CodexAppServerRequest) => ({ id: request.id, result: { thread: request.params?.threadId === 'thread-source'
  ? { id: 'thread-source', sessionId: 'session-source', forkedFromId: null, turns: SOURCE_TURNS }
  : { ...(fork as { thread: object }).thread, turns: SOURCE_TURNS } } }) as CodexAppServerInboundMessage;

const loginSurfaces = (read: (reader: Reader) => Reader): Surface[] => [
  {
    name: 'account/login/start browser', input: answering('account/login/start', { harnessLogin: true }), read: read(readLogin('browser')),
    native: { type: 'chatgpt', authUrl: 'https://auth.openai.com/oauth/authorize?state=login-planted', loginId: 'login-planted' },
  },
  {
    name: 'account/login/start device code', input: answering('account/login/start', { harnessLogin: true }), read: read(readLogin('device_code')),
    native: { type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device/activate-user-code', userCode: 'SCRP-1234', loginId: 'login-planted' },
  },
];
const environmentSurfaces = (read: (reader: Reader) => Reader): Surface[] => ENVIRONMENT_READS.map(([method, companions]) => ({
  name: method, native: INVENTORIES[method]!, input: inventories(method, companions), read: read(readEnvironment),
}));

const SURFACES: readonly Surface[] = [
  {
    name: 'turn/steer', native: { turnId: 'turn-1-1' },
    input: answering('turn/steer', { turnsByPrompt: { planted: PLANTING_TURNS['runtime-events question']! } }),
    read: async (codex) => (await playTurn(codex, 'planted', CANCEL_REQUEST, async (session, turnId) => session.steering.kind === 'supported'
      ? session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Keep going.' }] }) : null)).published,
  },
  ...loginSurfaces(afterReadiness),
  ...Object.entries(CODEX_ACCOUNT_QUOTA_FIXTURE.examples).map(([name, params]): Surface => ({
    name: `account/rateLimits/updated ${name}`, native: params as CodexJsonValue,
    input: (planted) => ({
      harnessLogin: true,
      answers: { ...answering('account/read')(CHATGPT_ACCOUNT).answers, ...answering('account/rateLimits/read')(CODEX_ACCOUNT_QUOTA_FIXTURE.examples.full as CodexJsonValue).answers },
      turnsByPrompt: { planted: shortTurn('turn-quota', [{ method: 'account/rateLimits/updated', params: planted } as CodexAppServerInboundMessage]) },
    }),
    read: afterReadiness(observingQuota(async (codex) => (await playTurn(codex, 'planted')).published)),
  })),
  ...environmentSurfaces(afterReadiness),
  { name: 'thread/start', native: { thread: { id: 'thread-opened', sessionId: 'session-opened' }, model: 'gpt-6.1-sol', reasoningEffort: null }, input: answering('thread/start'), read: readOpening },
  { name: 'thread/resume', native: { thread: { id: 'thread-stored', sessionId: 'session-stored' } }, input: answering('thread/resume'), read: readResumed },
  {
    name: 'thread/fork', native: { thread: { id: 'thread-branch', sessionId: 'session-branch', forkedFromId: 'thread-source' } },
    input: (planted) => ({ answers: { ...answering('thread/fork')(planted).answers, 'thread/read': threadRead(planted) } }), read: readBranched,
  },
  {
    name: 'thread/start error', read: readOpening,
    native: { code: -32603, message: 'thread/start failed: upstream refused the request', data: { body: '{"error":{"message":"upstream refused the request"}}' } },
    input: (planted) => ({ answers: { 'thread/start': (request: CodexAppServerRequest) => ({ id: request.id, error: planted }) as CodexAppServerInboundMessage } }),
  },
  {
    name: 'collaborationMode/list', read: readPlanTurn,
    native: { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium' }, { name: 'Default', mode: 'default', model: null, reasoning_effort: null }] },
    input: answering('collaborationMode/list', { turnsByPrompt: { planted: shortTurn('turn-plan') } }),
  },
  {
    name: 'turn id', native: { turnId: 'turn-anchor' },
    input: (planted) => ({ turnsByPrompt: { planted: shortTurn((planted as { turnId: string }).turnId) } }),
    read: async (codex) => (await playTurn(codex, 'planted')).published,
  },
];

/**
 * Answers that fail alike with either value: a resumed thread other than the stored one, a child naming another
 * source, and Codex's failure of thread/start, which is the published error.
 */
const FAILED: readonly string[] = ['thread/resume thread.id', 'thread/fork thread.forkedFromId', 'thread/start error message', 'thread/start error data.body'];
/**
 * Answers whose strings the provider reads and publishes none of: the steered turn's id, quota updates (which change
 * the measurements of windows the read labeled, under digested pool ids), installed plugins and apps (whose reads give
 * their details), the resumed thread's session, and the collaboration modes it picks plan mode from.
 */
const QUIET: readonly string[] = [
  'turn/steer',
  ...Object.keys(CODEX_ACCOUNT_QUOTA_FIXTURE.examples).map((name) => `account/rateLimits/updated ${name}`),
  'plugin/installed', 'app/installed', 'thread/resume', 'collaborationMode/list',
];

/**
 * Each surface's variants in turn, one batch at a time, as `displayPlantedSurfaces.test.ts` replays its own. Every replay
 * shares this process's event loop, so more at once only stretch each one's waits, the provider's fixed deadlines among
 * them (an account quota read's ten seconds).
 */
async function matrix(surfaces: readonly Surface[], policy?: boolean): Promise<SurfaceDifference[]> {
  const found: SurfaceDifference[] = [];
  for (const surface of surfaces) found.push(...await surfaceDifferences(surface, policy));
  return found;
}

const outcome = (found: readonly SurfaceDifference[]) => ({
  problems: found.flatMap(({ name, problems }) => problems.map((problem) => `${name}: ${problem}`)),
  refused: [...new Set(found.filter(({ refused }) => refused.length > 0).map(({ name }) => name))],
  failed: [...new Set(found.filter(({ served }) => !served).map(({ name }) => name))],
  timedOut: [...new Set(found.filter(({ timedOut }) => timedOut).map(({ name }) => name))],
});

test('scripted steering, login, quota, environment and session answers redact each credential placement through each wire framing', async () => {
  const found = await matrix(SURFACES);
  const { problems, refused, failed, timedOut } = outcome(found);
  assert.equal(problems.length, 0, problems.slice(0, 20).join('\n'));
  assert.deepEqual({ refused, failed, timedOut }, { refused: [], failed: FAILED, timedOut: [] });
  const tested = SURFACES.filter(({ input, native }) => matrixCredentialRoutes(input(native).harnessLogin === true).length > 0)
    .map(({ name }) => name);
  assert.deepEqual(tested.filter((name) => !found.some((difference) => difference.name.startsWith(`${name} `) && difference.carried)),
    QUIET.filter((name) => tested.includes(name)));
});

const UNPREPARED: readonly Surface[] = [
  ...loginSurfaces((read) => read),
  ...environmentSurfaces((read) => read),
  { name: 'account/read', native: CHATGPT_ACCOUNT, input: answering('account/read', { harnessLogin: true }), read: readSignIn },
  ...Object.entries(CODEX_ACCOUNT_QUOTA_FIXTURE.examples).map(([name, result]): Surface => ({
    name: `account/rateLimits/read ${name}`, native: result as CodexJsonValue, input: answering('account/rateLimits/read', { harnessLogin: true }), read: readSignIn,
  })),
];

test('a credential Codex\'s configuration names, in a login, environment, sign-in or quota answer read before anything reads the configuration, is replaced as once it has been read', async () => {
  const found = await matrix(UNPREPARED, true);
  assert.deepEqual(outcome(found), { problems: [], refused: [], failed: [], timedOut: [] });
});

test('the scripted non-turn surfaces also run without configured credentials', async () => {
  const surfaces = [...SURFACES, ...UNPREPARED];
  const compared = await Promise.all(surfaces.map(async (surface) => [surface.name, await surfaceBaseline(surface)] as const));
  assert.equal(compared.length, surfaces.length);
  assert.deepEqual(compared.filter(([, { problems, refused, timedOut }]) => problems.length || refused.length || timedOut), []);
});
