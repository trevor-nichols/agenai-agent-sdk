// ------------------------------------------------------------------------------------------------
//                ambientVertexDifferential.test.ts - The installed Claude Code's Vertex credentials against the provider's
// ------------------------------------------------------------------------------------------------
// The installed Claude Code (the SDK's bundled build, fake values only) runs on the Vertex route with its
// Vertex endpoint at a local listener and GOOGLE_APPLICATION_CREDENTIALS naming a service account file
// whose key the test generates; gcloud's well-known file holds a decoy user Claude passes over. The
// bundled google-auth-library posts service account assertions to Google's fixed token endpoint and
// never to the file's `token_uri`, so the file names a universe of its own: the library then signs
// its own bearer with the file's key, offline. That bearer must verify against the generated key and
// carry the file's key id and email; the provider must have learned the key, and the decoy too (D59),
// and report the minted bearer untraced. Every other request fails on a closed local port.

import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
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
type Query = AsyncIterable<{ type: string }> & { initializationResult(): Promise<unknown>; close(): void };
const sdk = require('@anthropic-ai/claude-agent-sdk') as { query(input: Record<string, unknown>): Query };

/** Far beyond any delay load causes; reaching it is reported as a timeout, never as a difference. */
const BUDGET_MS = 240_000;
const DECOY = { type: 'authorized_user', client_id: 'fake-diff-decoy.apps.googleusercontent.com', client_secret: 'fake-diff-decoy-client-secret-01',
  refresh_token: '1//fake-diff-decoy-refresh-token-0001' };

async function write(root: string, files: Record<string, unknown>) {
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
  }
}

function jwt(bearer: string) {
  const [header, payload, signature] = bearer.split('.');
  const decode = (part: string | undefined) => JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
  return { header: decode(header), payload: decode(payload), signed: `${header}.${payload}`, signature: Buffer.from(signature ?? '', 'base64url') };
}

test('the installed Claude Code authorizes Vertex requests with the service account key the provider learns', { timeout: BUDGET_MS + 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-ambient-')));
  const heard: (IncomingHttpHeaders & { path: string })[] = [];
  const listener = createServer((request, response) => {
    heard.push({ ...request.headers, path: `${request.method} ${request.url}` });
    request.resume();
    request.on('end', () => { response.statusCode = 400; response.setHeader('content-type', 'application/json'); response.end('{"error":{"message":"fake differential"}}'); });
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
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = { type: 'service_account', project_id: 'fake-diff-project', private_key_id: 'fake-diff-key-id-0001',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), client_email: 'fake-diff@fake-diff-project.iam.gserviceaccount.com',
    client_id: '000000000000000000002', token_uri: `http://127.0.0.1:${port}/token`, universe_domain: 'fake-universe.invalid' };
  const [home, project] = [join(root, 'home'), join(root, 'project')];
  await write(root, {
    'project/CLAUDE.md': '# Project\n',
    'home/.claude/.claude.json': { hasCompletedOnboarding: true },
    'home/keys/account.json': account,
    'home/.config/gcloud/application_default_credentials.json': DECOY,
  });
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_USE_VERTEX: '1', CLOUD_ML_REGION: 'us-east5',
    // Claude checks a custom universe against its STS host. Trust only the fixture's reserved domain in this launch.
    CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS: 'sts.fake-universe.invalid',
    ANTHROPIC_VERTEX_PROJECT_ID: 'fake-diff-project', GOOGLE_APPLICATION_CREDENTIALS: join(home, 'keys', 'account.json'), CLOUDSDK_CONFIG: join(home, '.config', 'gcloud'),
    GCE_METADATA_HOST: '127.0.0.1:9', GCE_METADATA_IP: '127.0.0.1:9', ANTHROPIC_VERTEX_BASE_URL: `http://127.0.0.1:${port}`,
    ...CLAUDE_CODE_LOOPBACK_ENV, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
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
  // A credential refusal can arrive as a result with a success subtype. Never print the frame or count it as evidence.
  let terminal: string | undefined;
  void (async () => {
    try {
      for await (const frame of query) {
        if (frame.type === 'result') terminal = 'Claude returned a result';
      }
      terminal ??= 'Claude closed the stream';
    } catch {
      terminal ??= 'The SDK stream failed';
    }
  })();
  await query.initializationResult();
  initialized();
  const started = Date.now();
  const authorized = () => heard.filter((request) => request.authorization?.startsWith('Bearer ') && request.path.includes('/publishers/anthropic/models/'));
  while (authorized().length === 0) {
    if (terminal) assert.fail(`${terminal} before an authorized Vertex model request (heard ${heard.length} requests)`);
    if (Date.now() - started > BUDGET_MS) {
      assert.fail(`timed out after ${BUDGET_MS / 1000} s waiting for an authorized model request (heard: ${heard.map((request) => request.path).join(', ') || 'nothing'}): `
        + 'a timeout, not a credential difference');
    }
    await delay(100);
  }

  const untraced: string[] = [];
  const learned = new Set((await claudeCodeAmbientCredentials({ env, cwd: project, configDir: join(home, '.claude') }, (site) => untraced.push(site))).map(claudeCodeLearnedText));
  t.diagnostic(`${authorized().length} authorized model requests; token endpoint requests: ${heard.filter((request) => request.path.startsWith('POST /token')).length}`);
  for (const request of authorized()) {
    const token = jwt(request.authorization!.slice('Bearer '.length));
    assert.ok(verify('RSA-SHA256', Buffer.from(token.signed), publicKey, token.signature), `${request.path}: signed with the file's private key`);
    assert.equal(token.header.kid, account.private_key_id, `${request.path}: the file's key id`);
    assert.equal(token.payload.iss, account.client_email, `${request.path}: the file's account`);
  }
  assert.ok(learned.has(account.private_key), 'the provider learned the key Claude signed with');
  for (const value of [DECOY.client_secret, DECOY.refresh_token]) assert.ok(learned.has(value), 'the well-known file Claude passed over is learned all the same (D59)');
  assert.deepEqual(untraced, ['google:access_token'], 'the bearer Claude mints from the key is untraced');
});
