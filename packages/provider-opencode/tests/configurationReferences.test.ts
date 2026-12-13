// ------------------------------------------------------------------------------------------------
//                configurationReferences.test.ts - A reference OpenCode substitutes anywhere in its configuration is learned (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, until } from './support/harness.js';
import { expectedOutputProtection } from './support/outputProtection.js';
import { streamedItems } from './support/publishedView.js';

const TOKEN = 'docs-token-value-0123';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_reference0001', ordinal: 0 };
const replying = (text: string) => openCodeSyntheticTurn([
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
  { event: { type: 'session.text.ended', data: { ...message, text } } },
], 'msg_reference0001');

/**
 * A project whose `opencode.jsonc` holds `servers` as written, the files beside it, and what OpenCode reports for it with
 * every reference substituted.
 */
function project(written: Readonly<Record<string, unknown>>, reported: Readonly<Record<string, unknown>>, files: Readonly<Record<string, string>> = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-references-')));
  const home = join(directory, 'home');
  mkdirSync(home);
  const path = join(directory, 'opencode.jsonc');
  writeFileSync(path, `// The project's own configuration.\n${JSON.stringify(written, null, 2)}\n`);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
  return { directory, home, documents: [{ type: 'document', path, info: reported }],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), DOCS_TOKEN: TOKEN },
    dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

/** OpenCode's startup stderr, the turn's reply and readiness's protection report, for a project. */
async function published(sources: ReturnType<typeof project>, stderr: string, reply: string) {
  const written: string[] = [];
  const harness = await createOpenCodeHarness({ events: [replying(reply)], config: sources.documents, stderr } as never, {
    options: { stderr: (chunk: Uint8Array) => { written.push(Buffer.from(chunk).toString('utf8')); } },
    driverConfiguration: { credentials: 'harness-login', env: sources.env },
  });
  try {
    const items = streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask the docs server'))).outputs);
    await until(() => written.join('').includes('\n'), 'OpenCode\'s stderr is forwarded');
    const readiness = await harness.checkReadiness();
    const protection = (readiness.diagnostics as { data?: { outputProtection?: unknown } } | undefined)?.data?.outputProtection;
    return { stderr: written.join(''), items, protection };
  } finally {
    await harness.dispose();
  }
}

for (const [position, server, substituted] of [
  ['a local MCP server\'s command arguments', { type: 'local', command: ['docs-mcp', '--token', '{env:DOCS_TOKEN}'] },
    { type: 'local', command: ['docs-mcp', '--token', TOKEN] }],
  ['a remote MCP server\'s URL', { type: 'remote', url: 'https://mcp.example.com/docs?token={env:DOCS_TOKEN}' },
    { type: 'remote', url: `https://mcp.example.com/docs?token=${TOKEN}` }],
] as const) {
  test(`a variable OpenCode substitutes into ${position} is learned by its name: its stderr and a reply quoting it are replaced, `
    + 'and readiness reports no additional gaps', { timeout: 30_000 }, async () => {
    const sources = project({ mcp: { docs: server } }, { mcp: { servers: { docs: substituted } } });
    try {
      const seen = await published(sources, `mcp docs: failed to start: ${TOKEN}\n`, `The docs server refused ${TOKEN}.`);
      assert.equal(seen.stderr, 'mcp docs: failed to start: [REDACTED]\n');
      assert.deepEqual(seen.items, ['The docs server refused [REDACTED].']);
      assert.deepEqual(seen.protection, expectedOutputProtection());
    } finally {
      sources.dispose();
    }
  });
}

test('a file reference is a credential unless its position holds prose: a header\'s token file is learned, an agent\'s prompt '
  + 'file and a home directory stay ordinary, and a reference is evaluated whatever the report holds there', { timeout: 30_000 }, async () => {
  const prompt = 'You answer from the platform documentation only.';
  const command = ['{env:HOME}/bin/docs-mcp', '--quiet'];
  const sources = project({
    mcp: { docs: { type: 'remote', url: 'https://mcp.example.com/docs', headers: { 'x-docs-token': '{file:./token.txt}' } },
      tools: { type: 'local', command } },
    agent: { docs: { prompt: '{file:./prompt.md}' } },
  }, {
    mcp: { servers: { docs: { type: 'remote', url: 'https://mcp.example.com/docs', headers: { 'x-docs-token': TOKEN } },
      tools: { type: 'local', command: ['HOME/bin/docs-mcp', '--quiet'] } } },
    agent: { docs: { prompt } },
  }, { 'token.txt': `${TOKEN}\n`, 'prompt.md': `${prompt}\n` });
  try {
    const home = `${sources.home}/bin/docs-mcp`;
    const seen = await published(sources, `mcp tools: started ${home}\n`, `${prompt} The token ${TOKEN} was refused.`);
    assert.equal(seen.stderr, `mcp tools: started ${home}\n`);
    assert.deepEqual(seen.items, [`${prompt} The token [REDACTED] was refused.`]);
    assert.deepEqual(seen.protection, expectedOutputProtection());
  } finally {
    sources.dispose();
  }
  // A server the provider launched has its references evaluated as OpenCode substitutes them, whatever its report holds.
  const missing = project({ mcp: { docs: { type: 'remote', url: 'https://mcp.example.com/docs?key={env:DOCS_TOKEN}' } } },
    { mcp: { servers: {} } });
  try {
    const seen = await published(missing, 'mcp docs: connecting\n', 'Done.');
    assert.deepEqual(seen.protection, expectedOutputProtection());
  } finally {
    missing.dispose();
  }
});
