// ------------------------------------------------------------------------------------------------
//                scriptedServerResilience.test.ts - The scripted OpenCode server outlives a failed handler and names it (round 22 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, get } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readOpenCodeRecording, startScriptedOpenCodeServer, writeScriptedOpenCodeExecutable } from '../src/testing/index.js';

import { RECORDED, SESSION_PATH } from './support/lifecycleScene.js';

test('the request log read while the server appends a line gives each complete entry, never the half-written one (round 30, '
  + 'a Linux core run under load)', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-request-log-'));
  try {
    const scripted = writeScriptedOpenCodeExecutable({ directory });
    writeFileSync(join(directory, 'opencode-peer', 'requests.jsonl'), '{"kind":"launch"}\n{"kind":"request","method":"GET","path":"/api/ag');
    assert.deepEqual(scripted.requests(), [{ kind: 'launch' }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a request whose body a closed socket cuts off fails only its own handler: the server answers the next request, and what it '
  + 'wrote to stderr reaches the test', { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-scripted-'));
  const server = await startScriptedOpenCodeServer({ directory });
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(new URL(server.url).port), '127.0.0.1', () => {
        socket.write('POST /api/session HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{"title":');
        setTimeout(() => { socket.destroy(); resolve(); }, 50);
      });
      socket.once('error', reject);
    });
    for (let waited = 0; !server.diagnostics().stderr && waited < 5_000; waited += 50) await delay(50);
    assert.match(server.diagnostics().stderr, /POST \/api\/session failed/u);
    assert.equal((await fetch(`${server.url}/api/info`)).status, 200);
    assert.equal(server.diagnostics().exited, false);
  } finally {
    await server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the server never ends a connection its client holds idle: a request after Node\'s keep-alive timeout is answered on the '
  + 'same connection, as a starved provider\'s prompt must be (R18)', { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-scripted-idle-'));
  const server = await startScriptedOpenCodeServer({ directory });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const ask = () => new Promise<{ status?: number; reused: boolean }>((resolve, reject) => {
    const request = get(new URL('/api/info', server.url), { agent }, (response) => {
      response.resume().once('end', () => resolve({ status: response.statusCode, reused: request.reusedSocket }));
    });
    request.once('error', reject);
  });
  try {
    assert.deepEqual(await ask(), { status: 200, reused: false });
    // Past Node's 5 s keep-alive timeout and the second it adds before ending the connection.
    await delay(7_500);
    assert.deepEqual(await ask(), { status: 200, reused: true });
  } finally {
    agent.destroy();
    await server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('distinct successful steer admissions remain separate pending inbox entries', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-scripted-inbox-'));
  const server = await startScriptedOpenCodeServer({ directory, scenario: { ...RECORDED, steered: true, events: [] } });
  try {
    const submit = async (text: string) => {
      const response = await fetch(new URL(`${SESSION_PATH}/prompt`, server.url), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delivery: 'steer', text }),
      });
      assert.equal(response.status, 200);
      return ((await response.json()) as { data: { id: string } }).data.id;
    };
    const first = await submit('First');
    const second = await submit('Second');
    const inbox = new URL(`${SESSION_PATH}/inbox`, server.url);
    const pending = async () => ((await (await fetch(inbox)).json()) as { data: { id: string; payload: { text: string } }[] }).data
      .map(({ id, payload }) => [id, payload.text]);
    assert.notEqual(first, second);
    assert.deepEqual(await pending(), [[first, 'First'], [second, 'Second']]);
    assert.equal((await fetch(`${inbox.href}/${first}`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(await pending(), [[second, 'Second']]);
  } finally {
    await server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the scripted steer receipt and pending inbox preserve the recorded image payload', async () => {
  const recorded = readOpenCodeRecording('image-and-skill').find(({ event }) => event.type === 'session.inbox.enqueued');
  const item = recorded?.event.data.item;
  assert.ok(item && typeof item === 'object' && 'payload' in item);
  const { payload } = item;
  assert.ok(payload && typeof payload === 'object' && 'files' in payload && Array.isArray(payload.files));
  assert.equal(payload.files.length, 1);
  const { data, mime, name } = payload.files[0] as { data: string; mime: string; name: string };
  const prompt = { ...payload, files: [{ uri: `data:${mime};base64,${data}`, name }], delivery: 'steer' };
  const spec = JSON.parse(readFileSync(new URL('../fixtures/v2.2.5/openapi.json', import.meta.url), 'utf8')) as {
    components: { schemas: { 'Session.Inbox.User': { required: string[] } } };
  };
  const directory = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-scripted-inbox-'));
  const server = await startScriptedOpenCodeServer({ directory, scenario: { ...RECORDED, steered: true, events: [] } });
  try {
    const response = await fetch(new URL(`${SESSION_PATH}/prompt`, server.url), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(prompt),
    });
    const inbox = await fetch(new URL(`${SESSION_PATH}/inbox`, server.url));
    assert.deepEqual([response.status, inbox.status], [200, 200]);
    const { data: receipt } = await response.json() as { data: { payload: unknown; time?: { created: number } } };
    const { data: pending } = await inbox.json() as { data: unknown[] };
    assert.deepEqual({
      missing: spec.components.schemas['Session.Inbox.User'].required.filter((key) => !Object.hasOwn(receipt, key)),
      time: typeof receipt.time?.created, payload: receipt.payload,
    }, { missing: [], time: 'number', payload });
    assert.deepEqual(pending, [receipt]);
  } finally {
    await server.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
