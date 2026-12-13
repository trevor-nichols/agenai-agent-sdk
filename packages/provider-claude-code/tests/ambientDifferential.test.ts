// ------------------------------------------------------------------------------------------------
//                ambientDifferential.test.ts - The installed Claude Code's Bedrock credentials against the provider's
// ------------------------------------------------------------------------------------------------
// The installed Claude Code (the SDK's bundled build, fake values only) runs on the Bedrock route with
// its Bedrock endpoint at a local listener, a throwaway home whose shared files hold a decoy default
// profile, a named profile in both files (its credentials-file keys win) whose session token carries
// a trailing comment, and the environment's own keys, which AWS_PROFILE puts aside. The key id Claude
// signs with and the session token it sends must be the profile whose secrets the provider learned;
// the profiles Claude passed over are learned too, since every entry of a store is (D59). Every other request fails on a
// closed local proxy port.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { claudeCodeAmbientCredentials } from '../src/node/ambient.js';
import { confined } from './support/confinement.js';
import { CLAUDE_CODE_LOOPBACK_ENV } from './support/netGuard.js';
import { cleanUp, closeListener, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';

const require = createRequire(import.meta.url);
type Query = AsyncIterator<unknown> & { initializationResult(): Promise<unknown>; close(): void };
const sdk = (() => { try { return require('@anthropic-ai/claude-agent-sdk') as { query(input: Record<string, unknown>): Query }; } catch { return undefined; } })();

/** Far beyond any delay load causes; reaching it is reported as a timeout, never as a difference. */
const BUDGET_MS = 240_000;
const NAMED = { id: 'AKIAFAKEDIFFNAMED001', secret: 'fake/diff+named/secret/000000000000000001', token: 'FAKEdiffNamedSessionToken000000001' };
const PASSED_OVER = { configSecret: 'fake-diff-config-named-secret-01', decoySecret: 'fake-diff-decoy-default-secret-1', environmentSecret: 'fake-diff-environment-secret-001' };

async function write(root: string, files: Record<string, unknown>) {
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
  }
}

test('the installed Claude Code signs Bedrock requests with the profile whose secrets the provider learns', { timeout: BUDGET_MS + 60_000 }, async (t) => {
  if (!sdk) return t.skip('The Claude Agent SDK is not installed.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-ambient-')));
  const heard: (IncomingHttpHeaders & { path: string })[] = [];
  const listener = createServer((request, response) => {
    heard.push({ ...request.headers, path: `${request.method} ${request.url}` });
    request.resume();
    request.on('end', () => { response.statusCode = 400; response.setHeader('content-type', 'application/json'); response.end('{"message":"fake differential"}'); });
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as AddressInfo).port;
  const running: { query?: Query; launch?: OwnedLaunch } = {};
  t.after(() => cleanUp(
    () => running.query?.close(),
    () => running.launch?.ended(),
    () => closeListener(listener),
    () => removeAfterClose([running.launch], root),
  ));
  const [home, project] = [join(root, 'home'), join(root, 'project')];
  await write(root, {
    'project/CLAUDE.md': '# Project\n',
    'home/.claude/.claude.json': { hasCompletedOnboarding: true },
    'home/.aws/config': `[default]\nregion = us-east-1\n[profile named]\naws_access_key_id = AKIAFAKEDIFFCONFIG01\naws_secret_access_key = ${PASSED_OVER.configSecret}\n`,
    'home/.aws/credentials': `[default]\naws_access_key_id = AKIAFAKEDIFFDECOY001\naws_secret_access_key = ${PASSED_OVER.decoySecret}\n`
      + `[named]\naws_access_key_id = ${NAMED.id}\naws_secret_access_key = ${NAMED.secret}\naws_session_token = ${NAMED.token} # rotated daily\n`,
  });
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1',
    AWS_PROFILE: 'named', AWS_ACCESS_KEY_ID: 'AKIAFAKEDIFFENVIRON1', AWS_SECRET_ACCESS_KEY: PASSED_OVER.environmentSecret, AWS_EC2_METADATA_DISABLED: 'true',
    ANTHROPIC_BEDROCK_BASE_URL: `http://127.0.0.1:${port}`, ...CLAUDE_CODE_LOOPBACK_ENV,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const spawnClaudeCodeProcess = (spawned: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
    const launch = spawnOwned(...confined(spawned.command, spawned.args, undefined, { cwd: spawned.cwd, env: spawned.env, workspace: root, reach: [port] }), { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal, stdio: ['pipe', 'pipe', 'ignore'] });
    launch.child.on('error', () => undefined);
    running.launch = launch;
    return launch.child;
  };
  let initialized!: () => void;
  const ready = new Promise<void>((resolve) => { initialized = resolve; });
  async function* prompt() {
    await ready;
    yield { type: 'user', message: { role: 'user', content: 'Hello.' }, parent_tool_use_id: null, session_id: '' };
    await new Promise(() => undefined);
  }
  const query = sdk.query({ prompt: prompt(), options: { cwd: project, env, settingSources: ['user', 'project', 'local'], spawnClaudeCodeProcess } });
  running.query = query;
  void (async () => { try { for await (const _ of query as unknown as AsyncIterable<unknown>) { /* drain Claude's frames */ } } catch { /* closed */ } })();
  await query.initializationResult();
  initialized();
  const started = Date.now();
  const signed = () => heard.filter((headers) => headers.authorization?.startsWith('AWS4-HMAC-SHA256 '));
  while (!signed().some((request) => request.path.startsWith('POST /model/'))) {
    if (Date.now() - started > BUDGET_MS) {
      assert.fail(`timed out after ${BUDGET_MS / 1000} s waiting for a signed model request (heard: ${heard.map((request) => request.path).join(', ') || 'nothing'}): `
        + 'a timeout, not a credential difference');
    }
    await delay(100);
  }

  const untraced: string[] = [];
  const learned = new Set((await claudeCodeAmbientCredentials({ env, cwd: project, configDir: join(home, '.claude') }, (site) => untraced.push(site))).map(claudeCodeLearnedText));
  assert.deepEqual(untraced, []);
  const keyIds = new Set(signed().map((request) => /Credential=([^/]+)\//u.exec(request.authorization!)?.[1]));
  t.diagnostic(`${signed().length} signed requests (${new Set(signed().map((request) => request.path.split('/')[1])).size} kinds), key ids: ${[...keyIds].join(', ')}`);
  for (const request of signed()) {
    assert.equal(/Credential=([^/]+)\//u.exec(request.authorization!)?.[1], NAMED.id, `${request.path}: signed with the named profile's credentials-file key id`);
    assert.equal(request['x-amz-security-token'], NAMED.token, `${request.path}: the named profile's session token, its comment stripped`);
  }
  for (const value of [NAMED.secret, NAMED.token]) assert.ok(learned.has(value), 'the provider learned the secrets of the profile Claude used');
  for (const value of [PASSED_OVER.configSecret, PASSED_OVER.decoySecret]) assert.ok(learned.has(value), 'a profile Claude passed over is learned all the same');
});
