// ------------------------------------------------------------------------------------------------
//                tokenRequestStores.ts - Claude Code's stored OAuth secrets, and what its token requests send of them
// ------------------------------------------------------------------------------------------------
// The spellings Claude Code's token requests send (ms001-lead-evidence.md C1, C2): the declared @modelcontextprotocol/sdk's
// (tokenRequestOracle.ts), a body field as `URLSearchParams` writes it, as the vendor code builds its bodies, and cross-app
// access's Basic from the vendor's own expression. Each MCP entry is filed under the key Claude Code computes. A fresh turn
// through the public driver echoes the spellings, over a throwaway home whose stores the test writes.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ambientTurn, assistantText, PLACEHOLDER, writeFiles, type AmbientTurnSetup } from './ambientTurns.js';
import { INITIALIZE, openRealPeer, until } from './realPeer.js';
import { sentTokenRequest } from './tokenRequestOracle.js';

type TestContext = Parameters<typeof ambientTurn>[0];

export const LATER = 4102444800000;
export const json = (text: string) => JSON.stringify(text).slice(1, -1);
/** A body field as the vendor's `URLSearchParams` writes it. */
export const field = (name: string, value: string) => new URLSearchParams([[name, value]]).toString().slice(name.length + 1);
/** Claude Code's cross-app access Basic (2.1.328 byte 334985550): `Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)`. */
export const xaaBasic = (id: string, secret: string) => Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64');

/**
 * The key Claude Code files an MCP server's entries under (2.1.328 `uu`, byte 284760982; 2.1.332 `nu`, byte 306758330): the server's
 * name, `|`, and the first 16 hex digits of the SHA-256 of `JSON.stringify({ type, url, headers: headers || {} })` over the
 * configuration it connects with, its references expanded.
 */
export const storeKey = (name: string, config: Readonly<{ type?: string; url?: string; headers?: Record<string, string> }>) =>
  `${name}|${createHash('sha256').update(JSON.stringify({ type: config.type, url: config.url, headers: config.headers || {} })).digest('hex').slice(0, 16)}`;

/** What the SDK sends for a client: its Basic token, when it sends one, and its `client_secret` and `refresh_token` form fields. */
export async function sdkSpellings(id: string | undefined, secret: string, refresh = 'unused-0000-refresh') {
  const client = { client_id: id as string, client_secret: secret };
  const basic = (await sentTokenRequest(client, refresh, []))?.basic;
  const posted = (await sentTokenRequest(client, refresh, ['client_secret_post']))!.fields;
  return { basic, secret: posted.get('client_secret')!, refresh: posted.get('refresh_token')! };
}

/** A fresh turn whose text spells `hidden`, then `shown`: each hidden spelling is replaced whole, and everything else is published as it is. */
export async function assertSpellings(t: TestContext, home: string, label: string, hidden: readonly string[], shown: readonly string[],
  setup: AmbientTurnSetup = {}, options: Parameters<typeof ambientTurn>[5] = {}, env: Record<string, string> = {}): Promise<void> {
  const sentence = (spellings: readonly string[]) => `${label}: ${spellings.join(' ')} | ${shown.join(' ')} end`;
  const run = await ambientTurn(t, sentence(hidden), home, env, {}, options, {}, setup);
  assert.equal(assistantText(run.text), sentence(hidden.map(() => PLACEHOLDER)), label);
  for (const value of hidden) assert.ok(!run.text.includes(json(value)), `${label}: ${value} published`);
}

/** Claude Code's status read failing, as when it does not answer: the provider reads its files again instead. */
export const FAILED_STATUS: AmbientTurnSetup['sdk'] = {
  holdReads: (action) => (action === 'mcpServerStatus' ? Promise.reject(new Error('Claude Code did not answer.')) : undefined),
};

/**
 * What a guarded stderr observer receives of a line Claude Code writes before it answers `initialize`, over the real SDK and a
 * scripted peer whose status read fails: each hidden spelling replaced whole, everything else as it is.
 */
export async function assertStartupStderr(t: TestContext, files: Record<string, unknown> | ((cwd: string) => Record<string, unknown>),
  options: Parameters<typeof openRealPeer>[2], hidden: readonly string[], shown: readonly string[], label = 'startup', cwd?: string): Promise<void> {
  const received: string[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE], mcp_status: [{ type: 'control_response',
    response: { subtype: 'error', request_id: 'recorded-status-0', error: 'Claude Code did not answer.' } }] }, steps: [] },
  { ...options, stderr: (chunk) => { received.push(Buffer.from(chunk).toString('utf8')); } });
  const directory = cwd ? join(peer.directory, cwd) : peer.directory;
  await mkdir(directory, { recursive: true });
  await writeFiles(peer.directory, typeof files === 'function' ? files(await realpath(directory)) : files);
  const line = (values: readonly string[]) => `${label}: ${values.join(' ')} | ${shown.join(' ')} end\n`;
  const executable = join(peer.directory, 'claude');
  const source = await readFile(executable, 'utf8');
  const anchor = 'function session() {';
  assert.equal(source.split(anchor).length, 2);
  await writeFile(executable, source.replace(anchor, `${anchor} process.stderr.write(${JSON.stringify(line(hidden))});`));
  const session = await peer.session(undefined, directory);
  await session.close({ reason: 'shutdown' });
  await until(() => received.join('').includes('\n'));
  assert.equal(received.join(''), line(hidden.map(() => PLACEHOLDER)), label);
}

/**
 * The fragment rule at a stream's edges: a stream that ends inside a spelling is replaced from half the spelling's length and released
 * below it, and one that starts inside it is replaced from half.
 */
export async function assertCuts(t: TestContext, home: string, spellings: readonly string[], setup: AmbientTurnSetup = {}): Promise<void> {
  for (const spelling of spellings) {
    const half = Math.ceil(spelling.length / 2);
    const held = await ambientTurn(t, `Cut ${spelling.slice(0, half)}`, home, {}, {}, {}, {}, setup);
    assert.equal(assistantText(held.text), `Cut ${PLACEHOLDER}`, `${spelling} held at half`);
    assert.ok(!held.text.includes(json(spelling.slice(0, half))));
    const released = await ambientTurn(t, `Cut ${spelling.slice(0, half - 1)}`, home, {}, {}, {}, {}, setup);
    assert.equal(assistantText(released.text), `Cut ${spelling.slice(0, half - 1)}`, `${spelling} released below half`);
    const started = await ambientTurn(t, `${spelling.slice(spelling.length - half)} next line`, home, {}, {}, {}, {}, setup);
    assert.equal(assistantText(started.text), `${PLACEHOLDER} next line`, `${spelling} starting inside at half`);
    assert.ok(!started.text.includes(json(spelling.slice(spelling.length - half))));
  }
}
