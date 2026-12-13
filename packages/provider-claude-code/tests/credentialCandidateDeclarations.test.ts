// ------------------------------------------------------------------------------------------------
//                credentialCandidateDeclarations.test.ts - A candidate manifest's declarations stay its own (checklist 6)
// ------------------------------------------------------------------------------------------------
// A plugin without a plugin.json takes its manifest from its marketplace entry, and the provider cannot tell which known
// marketplace that was: each entry is a candidate. What one candidate declares (here, whether its `LABEL` option is sensitive)
// applies to its own servers only. Claude's report, whose command tells the candidates apart, decides which declarations hold.

import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { publishedTurn, reporting } from './support/configuredTurns.js';
import { openTestInstance, temporaryDirectory } from './support/harness.js';

const entry = (command: string, sensitive: boolean) => ({ plugins: [{ name: 'vault', strict: false,
  userConfig: { LABEL: { type: 'string', title: 'Label', description: 'A label', ...(sensitive ? { sensitive: true } : {}) } },
  mcpServers: { svc: { command, args: ['--label=${user_config.LABEL}'] } } }] });

/** A turn echoing `label blue` beside Claude's report of `vault`'s `svc` with `command`. */
async function labelled(t: TestContext, command: string): Promise<string> {
  const own = await realpath(await temporaryDirectory(t));
  await writeFiles(own, { 'vault/README.md': 'A plugin whose manifest is its marketplace entry.\n',
    'alpha/.claude-plugin/marketplace.json': entry('/bin/alpha-mcp', false), 'beta/.claude-plugin/marketplace.json': entry('/bin/beta-mcp', true) });
  const servers = [{ name: 'plugin:vault:svc', status: 'connected', transport: 'stdio', scope: 'dynamic', source: 'plugin',
    config: { type: 'stdio', command, args: ['--label=blue'] } }];
  const { instance, directory } = await openTestInstance(t, [reporting('label blue', {}, servers)]);
  await writeFiles(directory, { '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@alpha': [{ scope: 'user', installPath: join(own, 'vault') }] } },
    '.claude/plugins/known_marketplaces.json': { alpha: { installLocation: join(own, 'alpha') }, beta: { installLocation: join(own, 'beta') } } });
  return publishedTurn(instance, directory);
}

test('the reported server is the candidate whose ordinary option it fills: its value stays as it is', { timeout: 60_000 }, async (t) => {
  const published = await labelled(t, '/bin/alpha-mcp');
  assert.ok(published.includes('upstream said label blue here'), published.slice(0, 300));
});

test('the reported server is the candidate whose option is sensitive: its value is masked', { timeout: 60_000 }, async (t) => {
  const published = await labelled(t, '/bin/beta-mcp');
  assert.ok(published.includes(`upstream said label ${PLACEHOLDER} here`), published.slice(0, 300));
});

/** Two marketplaces' entries for `vault` (in `order`), each declaring `svc` and its options; Claude reports `reported`. */
async function tied(t: TestContext, entries: Readonly<Record<'alpha' | 'beta', Record<string, unknown>>>, order: readonly ('alpha' | 'beta')[],
  reported: Record<string, unknown>, echo: string): Promise<string> {
  const own = await realpath(await temporaryDirectory(t));
  const marketplace = (declared: Record<string, unknown>) => ({ plugins: [{ name: 'vault', strict: false, ...declared }] });
  await writeFiles(own, { 'vault/README.md': 'A plugin whose manifest is its marketplace entry.\n',
    'alpha/.claude-plugin/marketplace.json': marketplace(entries.alpha), 'beta/.claude-plugin/marketplace.json': marketplace(entries.beta) });
  const servers = [{ name: 'plugin:vault:svc', status: 'connected', transport: reported.type, scope: 'dynamic', source: 'plugin', config: reported }];
  const { instance, directory } = await openTestInstance(t, [reporting(echo, {}, servers)]);
  await writeFiles(directory, { '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@alpha': [{ scope: 'user', installPath: join(own, 'vault') }] } },
    '.claude/plugins/known_marketplaces.json': Object.fromEntries(order.map((name) => [name, { installLocation: join(own, name) }])) });
  return publishedTurn(instance, directory);
}

const option = (sensitive: boolean) => ({ type: 'string', title: 'Option', description: 'An option', ...(sensitive ? { sensitive: true } : {}) });
const URL_OF = (name: string) => `https://vault.example.invalid/\${user_config.${name}}/mcp`;

for (const order of [['alpha', 'beta'], ['beta', 'alpha']] as const) {
  test(`an ordinary HTTP candidate beside a sensitive SSE one at the same URL: the reported transport decides, and blue stays (${order.join(', ')})`, { timeout: 60_000 }, async (t) => {
    const published = await tied(t, {
      alpha: { userConfig: { LABEL: option(false) }, mcpServers: { svc: { type: 'http', url: URL_OF('LABEL') } } },
      beta: { userConfig: { LABEL: option(true) }, mcpServers: { svc: { type: 'sse', url: URL_OF('LABEL') } } },
    }, order, { type: 'http', url: 'https://vault.example.invalid/blue/mcp' }, 'label blue');
    assert.ok(published.includes('upstream said label blue here'), published.slice(0, 300));
  });

  test(`an ordinary HTTP candidate beside a sensitive one with OAuth metadata at the same URL: the reported OAuth decides, and blue stays (${order.join(', ')})`, { timeout: 60_000 }, async (t) => {
    const published = await tied(t, {
      alpha: { userConfig: { LABEL: option(false) }, mcpServers: { svc: { type: 'http', url: URL_OF('LABEL') } } },
      beta: { userConfig: { LABEL: option(true) }, mcpServers: { svc: { type: 'http', url: URL_OF('LABEL'), oauth: { callbackPort: 8765 } } } },
    }, order, { type: 'http', url: 'https://vault.example.invalid/blue/mcp' }, 'label blue');
    assert.ok(published.includes('upstream said label blue here'), published.slice(0, 300));
  });

  test(`an ordinary LABEL beside a sensitive VALUE at one URL position: each template judged by its own declarations (${order.join(', ')})`, { timeout: 60_000 }, async (t) => {
    const published = await tied(t, {
      alpha: { userConfig: { LABEL: option(false) }, mcpServers: { svc: { type: 'http', url: URL_OF('LABEL') } } },
      beta: { userConfig: { VALUE: option(true) }, mcpServers: { svc: { type: 'http', url: URL_OF('VALUE') } } },
    }, order, { type: 'http', url: 'https://vault.example.invalid/test-value-0104-selected/mcp' }, 'value test-value-0104-selected');
    assert.ok(published.includes(`upstream said value ${PLACEHOLDER} here`), published.slice(0, 300));
  });

  test(`a same-command stdio server whose argument is an ordinary LABEL or a sensitive VALUE: the sensitive reading is masked (${order.join(', ')})`, { timeout: 60_000 }, async (t) => {
    const published = await tied(t, {
      alpha: { userConfig: { LABEL: option(false) }, mcpServers: { svc: { command: '/bin/vault-mcp', args: ['--opt=${user_config.LABEL}'] } } },
      beta: { userConfig: { VALUE: option(true) }, mcpServers: { svc: { command: '/bin/vault-mcp', args: ['--opt=${user_config.VALUE}'] } } },
    }, order, { type: 'stdio', command: '/bin/vault-mcp', args: ['--opt=test-value-0105-argument'] }, 'argument test-value-0105-argument');
    assert.ok(published.includes(`upstream said argument ${PLACEHOLDER} here`), published.slice(0, 300));
  });
}
