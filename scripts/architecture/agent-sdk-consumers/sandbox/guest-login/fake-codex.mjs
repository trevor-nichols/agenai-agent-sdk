#!/usr/local/bin/node
// ------------------------------------------------------------------------------------------------
//                fake-codex.mjs - Offline app-server peer for the disposable Linux guest proof
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

// The subprocess tests reproduce the guest tree below a private temporary root.
const cwd = process.cwd();
const root = resolve(cwd, '../..');
const codexHome = join(root, 'home/sandbox/.codex');
const link = join(codexHome, 'auth.json');
const store = join(root, 'account');
const target = join(store, 'auth.json');
const fresh = { flag: 'wx', mode: 0o600 };
const marker = 'synthetic-account-only';
const threadId = 'fixture-thread';

function checkGuest() {
  assert.deepEqual(process.argv.slice(2), ['--no-daemon', '-c', 'cli_auth_credentials_store="file"',
    'app-server', '--forced-login-method', 'chatgpt', '--stdio']);
  assert.equal(cwd, join(root, 'workspace/work'));
  assert.equal(process.env.HOME, join(root, 'home/sandbox'));
  assert.equal(process.env.CODEX_HOME, codexHome);
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_ACCESS_TOKEN', 'CODEX_ACCESS_TOKEN']) {
    assert.ok(!Object.hasOwn(process.env, key));
  }
  const directory = lstatSync(store);
  assert.ok(directory.isDirectory() && directory.uid === process.getuid() && (directory.mode & 0o7777) === 0o700);
  assert.equal(readlinkSync(link), target);
  writeFileSync(join(codexHome, '.fixture-history'), 'disposable', fresh);
}

function signedIn() {
  const entry = lstatSync(link, { throwIfNoEntry: false });
  if (!entry) return false;
  assert.equal(readlinkSync(link), target);
  const file = lstatSync(target, { throwIfNoEntry: false });
  if (!file) return false;
  assert.ok(file.isFile() && file.nlink === 1 && file.uid === process.getuid() && (file.mode & 0o7777) === 0o600);
  assert.equal(file.size, marker.length);
  assert.ok(readFileSync(link, 'utf8') === marker);
  return true;
}

function rotate() {
  const destination = readlinkSync(link);
  assert.equal(destination, target);
  writeFileSync(destination + '.tmp', marker, fresh);
  renameSync(destination + '.tmp', destination);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function completeTurn(id) {
  // The supervisor creates this file exclusively before work and checks it after the turn.
  assert.deepEqual(readdirSync(cwd), ['.agenai-smoke']);
  const turn = { id: 'fixture-turn', status: 'inProgress', items: [], error: null };
  send({ id, result: { turn } });
  const item = { id: 'fixture-reply', type: 'agentMessage', phase: 'final_answer', text: 'OK' };
  send({ method: 'item/completed', params: { threadId, turnId: turn.id, item, completedAtMs: Date.now() } });
  send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
}

async function run() {
  checkGuest();
  let stage = 'new';
  const seen = new Set();
  for await (const line of createInterface({ input: process.stdin })) {
    assert.ok(Buffer.byteLength(line) <= 32_768 && seen.size < 32);
    const { method, id, params } = JSON.parse(line);
    if (method === 'initialized') {
      assert.equal(stage, 'initializing');
      assert.equal(id, undefined);
      stage = 'connected';
      continue;
    }
    assert.ok((typeof id === 'string' || Number.isSafeInteger(id)) && !seen.has(id));
    seen.add(id);
    if (method === 'initialize') {
      assert.equal(stage, 'new');
      stage = 'initializing';
      send({ id, result: { userAgent: 'fixture/0.1', codexHome, platformFamily: 'unix', platformOs: 'linux' } });
      continue;
    }
    assert.ok(stage !== 'new' && stage !== 'initializing');
    switch (method) {
      case 'account/read': {
        assert.equal(typeof params.refreshToken, 'boolean');
        const ready = signedIn();
        if (params.refreshToken) {
          assert.ok(stage === 'authenticated' && ready);
          rotate();
        }
        if (stage === 'connected') stage = ready ? 'identified' : 'empty';
        else if (stage === 'identified' && ready) stage = 'authenticated';
        else if (stage === 'thread' && ready) stage = 'verified';
        send({ id, result: {
          requiresOpenaiAuth: true,
          account: ready ? { type: 'chatgpt', email: null, planType: 'plus', workspaceName: null } : null,
          userId: ready ? 'user-fixture' : null,
          workspaceRouting: ready ? { chatgptAccountId: 'account-fixture', backendOrigin: 'https://chatgpt.com',
            accountRoutingOverride: 'NO_CONSTRAINT' } : null,
        } });
        break;
      }
      case 'account/login/start': {
        assert.ok(stage === 'empty' && !signedIn());
        assert.deepEqual(params, { type: 'chatgptDeviceCode' });
        const loginId = randomUUID();
        send({ id, result: { type: 'chatgptDeviceCode', loginId,
          verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } });
        rotate();
        send({ method: 'account/login/completed', params: { loginId, success: true, error: null, onboardingEntrypoint: null } });
        stage = 'done';
        break;
      }
      case 'account/logout':
        assert.ok(stage === 'authenticated' && signedIn());
        unlinkSync(link);
        send({ id, result: {} });
        stage = 'done';
        break;
      case 'thread/start':
        assert.ok(stage === 'authenticated' && signedIn());
        assert.deepEqual(params, { cwd, ephemeral: true });
        send({ id, result: { thread: { id: threadId }, cwd, modelProvider: 'openai' } });
        stage = 'thread';
        break;
      case 'turn/start':
        assert.ok(stage === 'verified' && params.threadId === threadId && signedIn());
        assert.deepEqual(params.input, [{
          type: 'text', text: 'Reply with exactly OK. Do not use tools or modify any files.', text_elements: [],
        }]);
        completeTurn(id);
        stage = 'done';
        break;
      default:
        assert.fail('Unexpected guest operation.');
    }
  }
}

try {
  await run();
} catch {
  process.stderr.write('Synthetic Codex guest contract failed.\n');
  process.exitCode = 1;
}
