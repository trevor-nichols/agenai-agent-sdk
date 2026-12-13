// ------------------------------------------------------------------------------------------------
//                credentialPairCases.test.ts - How configured-client secrets pair without Claude Code's store key (K-L1)
// ------------------------------------------------------------------------------------------------
// Each stored configured-client secret pairs with every configured client ID of the server name its key gives (the text before
// the key's final `|`, when 16 hex digits follow), whatever else the key holds; a key that does not parse that way pairs with
// every configured client ID. So a historical record and the current one both pair with the current ID, a secret whose own
// definition names no client pairs with a same-name definition's public ID (whose Base64 at a field's end is then masked, the
// documented cost), and a name may hold any character. Managed policy's servers count from policy only, and every recorded install
// of a plugin counts, whatever its project.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { ambientTurn, assistantText, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { pairTests } from './support/pairScenarios.js';
import { FAILED_STATUS, sdkSpellings, storeKey } from './support/tokenRequestStores.js';

const ID = 'current client+1';
const URL_ = 'https://svc.example.invalid/mcp';
const OTHER = { other: { type: 'http', url: 'https://other.example.invalid/mcp', oauth: { clientId: 'other-client-0061' } } };
const [CURRENT, HISTORICAL] = ['test-value-0062+/ =%&é-current', 'test-value-0063/historical=%é'];
const configured = (servers: Record<string, unknown>) => ({ '.claude/.claude.json': { mcpServers: { ...OTHER, ...servers } } });
const records = (entries: Record<string, string>) => ({ '.claude/.credentials.json': { mcpOAuthClientConfig: Object.fromEntries(
  Object.entries(entries).map(([key, secret]) => [key, { clientSecret: secret }])) } });
const other = (secret: string) => btoa(`other-client-0061:${secret}`);

pairTests('a historical record and the current record of one server, both paired with its current client ID', async () => {
  const [current, historical] = await Promise.all([sdkSpellings(ID, CURRENT), sdkSpellings(ID, HISTORICAL)]);
  return { home: () => ({ ...configured({ svc: { type: 'http', url: URL_, oauth: { clientId: ID } } }),
    ...records({ [storeKey('svc', { type: 'http', url: URL_ })]: HISTORICAL, 'svc|0123456789abcdef': CURRENT }) }),
  hidden: [current.basic!, historical.basic!, current.secret, historical.secret], shown: [other(CURRENT), other(HISTORICAL)] };
});

// A 72-byte public ID spells a 96-character Base64 prefix, more than half of its Basic with this secret.
const PUBLIC = 'fixture-public-client-0064-'.padEnd(72, '0');
const PREFIX = Buffer.from(PUBLIC).toString('base64');
const OWNERLESS = (cwd: string) => ({ ...records({ [storeKey('svc', { type: 'http', url: URL_ })]: CURRENT }),
  '.claude/.claude.json': { mcpServers: { ...OTHER, svc: { type: 'http', url: URL_ } }, projects: { [cwd]: { mcpServers: {
    svc: { type: 'http', url: 'https://svc-b.example.invalid/mcp', oauth: { clientId: PUBLIC } } } } } } });

pairTests('a secret whose definition names no client ID, paired with a same-name definition\'s public client ID', async () => {
  const paired = await sdkSpellings(PUBLIC, CURRENT);
  return { home: OWNERLESS, hidden: [paired.basic!, paired.secret], shown: [other(CURRENT)] };
});

test('the documented cost: a field that ends in that public client ID\'s Base64 is masked', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  assert.ok(btoa(`${PUBLIC}:${CURRENT}`).startsWith(PREFIX) && PREFIX.length * 2 >= btoa(`${PUBLIC}:${CURRENT}`).length);
  const run = await ambientTurn(t, `Public ${PREFIX}`, home, {}, {}, {}, {}, { sdk: FAILED_STATUS, cwd: 'project/app',
    prepare: (cwd) => writeFiles(home, OWNERLESS(cwd)) });
  assert.equal(assistantText(run.text), `Public ${PLACEHOLDER}`);
});

pairTests('a server name holding a line separator', async () => {
  const paired = await sdkSpellings(ID, CURRENT);
  return { home: () => ({ ...configured({ 'svc\u2028line': { type: 'http', url: URL_, oauth: { clientId: ID } } }),
    ...records({ 'svc\u2028line|0123456789abcdef': CURRENT }) }), hidden: [paired.basic!, paired.secret], shown: [other(CURRENT)] };
});

pairTests('a store key that names no server, paired with every configured client ID', async () => {
  const [paired, crossed] = await Promise.all([sdkSpellings(ID, CURRENT), sdkSpellings('other-client-0061', CURRENT)]);
  return { home: () => ({ ...configured({ svc: { type: 'http', url: URL_, oauth: { clientId: ID } } }), ...records({ 'svc-without-digest': CURRENT }) }),
    hidden: [paired.basic!, crossed.basic!, paired.secret], shown: ['svc-without-digest'] };
});

pairTests('managedMcpServers in user settings, which Claude Code honors only in managed policy, configures no client', async () => {
  const paired = await sdkSpellings(ID, CURRENT);
  return { home: () => ({ ...configured({}), ...records({ 'svc|0123456789abcdef': CURRENT }),
    '.claude/settings.json': { managedMcpServers: { svc: { type: 'http', url: URL_, oauth: { clientId: ID } } } } }),
  hidden: [paired.secret], shown: [paired.basic!, other(CURRENT)] };
});

test('managed policy\'s servers in the effective settings Claude reports count when its status read fails', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { ...configured({}), ...records({ 'svc|0123456789abcdef': CURRENT }) });
  const paired = await sdkSpellings(ID, CURRENT);
  const sentence = (values: readonly string[]) => `effective: ${values.join(' ')} | ${other(CURRENT)} end`;
  const run = await ambientTurn(t, sentence([paired.basic!]), home, {}, {}, {}, { managedMcpServers: { svc: { type: 'http', url: URL_, oauth: { clientId: ID } } } },
    { sdk: FAILED_STATUS });
  assert.equal(assistantText(run.text), sentence([PLACEHOLDER]));
});

pairTests('every recorded install of a plugin is read, whatever its project: each one\'s client ID pairs', async () => {
  const [own, foreign, linked, loose] = await Promise.all([sdkSpellings('plugin-own-0065', CURRENT), sdkSpellings('plugin-foreign-0066', CURRENT),
    sdkSpellings('plugin-undecided-0067', CURRENT), sdkSpellings('plugin-loose-0068', CURRENT)]);
  const plugin = (id: string) => ({ mcpServers: { svc: { type: 'http', url: URL_, oauth: { clientId: id } } } });
  // The session's project, another repository (`elsewhere`), a linked worktree (`linked`) and a directory in none (`loose`).
  return { own: { 'a/.mcp.json': plugin('plugin-own-0065'), 'b/.mcp.json': plugin('plugin-foreign-0066'), 'c/.mcp.json': plugin('plugin-undecided-0067'),
    'd/.mcp.json': plugin('plugin-loose-0068'), 'elsewhere/.git/HEAD': 'ref: refs/heads/main\n', 'linked/.git': 'gitdir: /nowhere/.git/worktrees/linked\n',
    'loose/README.md': 'loose\n' }, project: { 'project/.git/HEAD': 'ref: refs/heads/main\n' },
    home: (cwd, root) => ({ ...configured({}), ...records({ 'plugin:vault:svc|0123456789abcdef': CURRENT }),
      '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@market': [
        { scope: 'project', projectPath: cwd, installPath: join(root, 'a') },
        { scope: 'project', projectPath: join(root, 'elsewhere'), installPath: join(root, 'b') },
        { scope: 'project', projectPath: join(root, 'linked'), installPath: join(root, 'c') },
        { scope: 'project', projectPath: join(root, 'loose'), installPath: join(root, 'd') },
      ] } } }),
    hidden: [own.basic!, foreign.basic!, linked.basic!, loose.basic!, own.secret], shown: [] };
});
