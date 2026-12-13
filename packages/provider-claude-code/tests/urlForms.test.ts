// ------------------------------------------------------------------------------------------------
//                urlForms.test.ts - Every text Claude Code builds from an MCP or hook URL, protected (checklist 6)
// ------------------------------------------------------------------------------------------------
// Through the public driver: Claude's report names remote MCP servers whose definitions fill URLs from
// the environment, and a settings file defines an HTTP hook with a userinfo password and a credential
// query. The turn echoes the texts Claude builds and prints (tests/support/releases/2.1.328/url-texts.json):
// the Basic token its runtime sends for the userinfo, the request target a server echoes, the
// protected-resource metadata path, the origin, and the hook URL in its failure message. Fake values only.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './support/harness.js';

const PLACEHOLDER = '[REDACTED]';

/** A turn whose text is `text`, and Claude's report: its effective settings and its MCP servers. */
function reporting(text: string, effective: Record<string, unknown>, servers: readonly unknown[]): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture('structured-output');
  let first = true;
  const events = fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; event?: { delta?: { type?: string; text?: string } } } | undefined;
    if (message?.type !== 'stream_event' || message.event?.delta?.type !== 'text_delta') return [event];
    if (!first) return [];
    first = false;
    return [{ ...event, message: { ...message, event: { ...message.event, delta: { ...message.event.delta, text } } } }];
  });
  return { ...fixture, events: [...events, { kind: 'client_result', action: 'getSettings', result: { effective, sources: [] } },
    { kind: 'client_result', action: 'mcpServerStatus', result: servers }] } as ClaudeCodeSdkFixture;
}

async function write(entries: Record<string, unknown>): Promise<void> {
  for (const [path, value] of Object.entries(entries)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  }
}

/** An HTTP server without the member's authorization header may sign in through Claude's keychain, untraced on macOS (src/node/ambient.ts). */
const KEYCHAIN = process.platform === 'darwin' ? 1 : 0;

async function published(t: Parameters<typeof temporaryDirectory>[0], text: string, env: Record<string, string>, definitions: Record<string, string>,
  resolved: Record<string, string>, hooks: unknown = {}) {
  const home = await temporaryDirectory(t);
  const servers = Object.entries(resolved).map(([name, url]) => ({ name, status: 'failed', scope: 'project', source: 'project', config: { type: 'http', url } }));
  await write({ [join(home, '.claude', 'settings.json')]: { hooks } });
  const { instance, directory, diagnostics } = await openTestInstance(t, [reporting(text, { hooks }, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env } });
  await write({ [join(directory, '.mcp.json')]: { mcpServers: Object.fromEntries(Object.entries(definitions).map(([name, url]) => [name, { type: 'http', url }])) } });
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  const untraced = diagnostics.filter((entry) => (entry as { reasonCode?: string }).reasonCode === 'claude_code_configuration_untraced').length;
  return { text: JSON.stringify(turn.outputs), untraced };
}

test('a username alone, an escape that is not UTF-8, a request target, a discovery path and an address origin are each protected', { timeout: 60_000 }, async (t) => {
  const env = { GITHUB_TOKEN: 'ghp_fakeUserToken0000abcd', HOOK_TOKEN: 'hooks.example.invalid/T000/B000/fake0000secret',
    ADDRESS_TOKEN: '10.0.0.170/T000/B000/fake0000secret' };
  const definitions = { user: 'https://${GITHUB_TOKEN}@user.example.invalid/mcp', bytes: 'https://agent:p%C3ss-fake-0000@bytes.example.invalid/mcp',
    target: 'https://${HOOK_TOKEN}', address: 'http://${ADDRESS_TOKEN}' };
  const resolved = { user: `https://${env.GITHUB_TOKEN}@user.example.invalid/mcp`, bytes: definitions.bytes, target: `https://${env.HOOK_TOKEN}`,
    address: `http://${env.ADDRESS_TOKEN}` };
  // Claude's runtime sends `ghp_…:` for a username alone, and decodes `%C3` to the byte 0xC3 (Node's decodeURIComponent would throw).
  const said = ['Basic Z2hwX2Zha2VVc2VyVG9rZW4wMDAwYWJjZDo=', 'Basic YWdlbnQ6cMNzcy1mYWtlLTAwMDA=', 'Cannot POST /T000/B000/fake0000secret',
    'GET /.well-known/oauth-protected-resource/T000/B000/fake0000secret', 'from http://10.0.0.170 now'];
  const run = await published(t, said.join(' | '), env, definitions, resolved);
  const leaks = ['Z2hwX2Zha2VVc2VyVG9rZW4wMDAwYWJjZDo=', 'YWdlbnQ6cMNzcy1mYWtlLTAwMDA=', 'fake0000secret', '10.0.0.170'].filter((leak) => run.text.includes(leak));
  assert.deepEqual(leaks, [], 'none is published');
  // The value supplies the `/` before its path, which the twin cannot vary: it is masked with the units after it.
  assert.ok(run.text.includes(`Cannot POST ${PLACEHOLDER}`) && run.text.includes(`/.well-known/oauth-protected-resource${PLACEHOLDER}`), 'the constant text around each stays');
  assert.equal(run.untraced, KEYCHAIN, 'a twin lines up every text, the address\'s octets kept in range');
});

test('an HTTP hook\'s URL is judged as an MCP server\'s: its password, credential query and Basic token, as Claude prints the URL', { timeout: 60_000 }, async (t) => {
  const url = 'http://agent:hookpass-fake-0000@127.0.0.1:9/hook?api_key=fake-hook-query-0000&region=eu';
  const hooks = { UserPromptSubmit: [{ hooks: [{ type: 'http', url }] }] };
  const run = await published(t, `HTTP 500 from ${url} with Basic YWdlbnQ6aG9va3Bhc3MtZmFrZS0wMDAw`, {}, {}, {}, hooks);
  const leaks = ['hookpass-fake-0000', 'fake-hook-query-0000', 'YWdlbnQ6aG9va3Bhc3MtZmFrZS0wMDAw'].filter((leak) => run.text.includes(leak));
  assert.deepEqual(leaks, [], 'none is published');
  assert.ok(run.text.includes(`HTTP 500 from http://agent:${PLACEHOLDER}@127.0.0.1:9/hook?api_key=${PLACEHOLDER}&region=eu`), 'the rest of the URL stays');
});

test('a port the value starts with, an escape it supplies part of, and fullwidth digits read as an address are each masked whole', { timeout: 60_000 }, async (t) => {
  const env = { PORT_TOKEN: '018443/T000/B000/fake0000secret', ESCAPE_TOKEN: '3fake-secret-0000', WIDE_TOKEN: 'admin:fake-pass-0000@１９２．１６８．１．１:8443' };
  const definitions = { port: 'https://mcp.example.invalid:${PORT_TOKEN}', escape: 'https://mcp.example.invalid/p%C${ESCAPE_TOKEN}', wide: 'https://${WIDE_TOKEN}/api' };
  // Claude reports each URL as it expanded it, and prints it as the parser writes it: the port's leading zero dropped, the
  // fullwidth digits read as 192.168.1.1.
  const resolved = Object.fromEntries(Object.entries(definitions).map(([name, url]) =>
    [name, url.replace(/\$\{(\w+)\}/u, (_, variable: keyof typeof env) => env[variable])]));
  const run = await published(t, Object.values(resolved).map((url) => new URL(url).href).join(' | '), env, definitions, resolved);
  const leaks = ['18443', 'fake0000secret', '%C3fake', 'fake-secret-0000', '192.168.1.1', 'fake-pass-0000'].filter((leak) => run.text.includes(leak));
  assert.deepEqual(leaks, [], 'none is published');
  assert.equal(run.untraced, KEYCHAIN);
});
