// ------------------------------------------------------------------------------------------------
//                credentialInventoryCandidates.test.ts - Which configured client IDs the provider's own reading pairs (K-L1)
// ------------------------------------------------------------------------------------------------
// Before Claude Code reports what it loaded, or when its report fails, the provider's reading of the files Claude may load stands
// in. Where that reading cannot tell which of several definitions Claude loads, every candidate's client ID pairs (as every
// same-name configured client does): each marketplace's entry for a plugin, an ancestor's project definition beside a nearer one
// Claude skips, and every recorded plugin install, whatever its project. Only an OAuth-capable definition (SSE, or
// HTTP under either of its type names) configures a client, and a store key's digest may be written in either case.

import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { pairTests, SESSION_CWD } from './support/pairScenarios.js';
import { assertSpellings, FAILED_STATUS, sdkSpellings } from './support/tokenRequestStores.js';

const SECRET = 'test-value-0070+/ =%&é-candidate';
const URL_ = 'https://svc.example.invalid/mcp';
const http = (clientId: string, type = 'http') => ({ type, url: URL_, oauth: { clientId } });
const store = (...keys: readonly string[]) => ({ '.claude/.credentials.json': { mcpOAuthClientConfig: Object.fromEntries(keys.map((key) => [key, { clientSecret: SECRET }])) } });
const basic = (id: string) => btoa(`${id}:${SECRET}`);

pairTests('a store key whose 16 hex digits are in upper case pairs with its own server\'s client IDs only', async () => {
  const paired = await sdkSpellings('svc-client-0071', SECRET);
  return { home: () => ({ ...store('svc|0123456789ABCDEF'), '.claude/.claude.json': { mcpServers: { svc: http('svc-client-0071'),
    other: http('other-client-0072') } } }), hidden: [paired.basic!, paired.secret], shown: [basic('other-client-0072')] };
});

pairTests('an OAuth client comes only from an SSE or HTTP definition (either type name); a stdio server\'s leftover oauth configures none', async () => {
  const [alias, sse] = await Promise.all([sdkSpellings('alias-client-0073', SECRET), sdkSpellings('sse-client-0074', SECRET)]);
  return { home: () => ({ ...store('alias|0123456789abcdef', 'events|0123456789abcdef', 'local|0123456789abcdef'), '.claude/.claude.json': { mcpServers: {
    alias: http('alias-client-0073', 'streamable-http'), events: http('sse-client-0074', 'sse'),
    local: { command: '/bin/true', oauth: { clientId: 'stale-client-0075' } } } } }),
  hidden: [alias.basic!, sse.basic!, alias.secret], shown: [basic('stale-client-0075')] };
});

pairTests('a nearer project definition Claude Code skips leaves the ancestor\'s client ID paired', async () => {
  const paired = await sdkSpellings('ancestor-client-0076', SECRET);
  return { project: { 'project/.mcp.json': { mcpServers: { svc: http('ancestor-client-0076') } },
    'project/app/.mcp.json': { mcpServers: { svc: { type: 'unsupported-transport', url: 'https://skipped.example.invalid/mcp' } } } },
  home: () => store('svc|0123456789abcdef'), hidden: [paired.basic!, paired.secret], shown: [] };
});

pairTests('each marketplace\'s entry for a plugin is its own candidate: another marketplace\'s entry does not replace its servers', async () => {
  const [alpha, beta] = await Promise.all([sdkSpellings('alpha-client-0077', SECRET), sdkSpellings('beta-client-0078', SECRET)]);
  const entry = (servers: Record<string, unknown>) => ({ plugins: [{ name: 'vault', strict: false, mcpServers: servers }] });
  return { own: { 'vault/README.md': 'A plugin whose manifest is its marketplace entry.\n',
    'alpha/.claude-plugin/marketplace.json': entry({ svc: http('alpha-client-0077') }),
    'beta/.claude-plugin/marketplace.json': entry({ docs: http('beta-client-0078') }) },
  home: (_cwd, root) => ({ ...store('plugin:vault:svc|0123456789abcdef', 'plugin:vault:docs|0123456789abcdef'),
    '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@alpha': [{ scope: 'user', installPath: join(root, 'vault') }] } },
    '.claude/plugins/known_marketplaces.json': { alpha: { installLocation: join(root, 'alpha') }, beta: { installLocation: join(root, 'beta') } } }),
  hidden: [alpha.basic!, beta.basic!, alpha.secret], shown: [] };
});

pairTests('a project install whose recorded path is not one this platform compares (a Windows spelling) stays a candidate', async () => {
  const paired = await sdkSpellings('windows-client-0079', SECRET);
  return { own: { 'vault/.mcp.json': { mcpServers: { svc: http('windows-client-0079') } } },
    home: (_cwd, root) => ({ ...store('plugin:vault:svc|0123456789abcdef'),
      '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@market': [
        { scope: 'project', projectPath: 'c:/Users/dev/Project', installPath: join(root, 'vault') }] } } }),
    hidden: [paired.basic!, paired.secret], shown: [] };
});

test('an install recorded for another project, the session opening in no repository, is read: its literal header stays masked', { timeout: 60_000 }, async (t) => {
  // Every recorded install is read, whatever its project: what its definitions hold are credentials in Claude's own format.
  const [own, home] = await Promise.all([temporaryDirectory(t).then((path) => realpath(path)), temporaryDirectory(t)]);
  await writeFiles(own, { 'vault/.mcp.json': { mcpServers: { svc: { type: 'http', url: URL_, headers: { 'X-Api-Key': 'test-value-0101-other-project' } } } },
    'other/README.md': 'another project\n' });
  await assertSpellings(t, home, 'other', ['test-value-0101-other-project'], [], { sdk: FAILED_STATUS, cwd: SESSION_CWD,
    prepare: () => writeFiles(home, { '.claude/plugins/installed_plugins.json': { version: 2, plugins: {
      'vault@market': [{ scope: 'project', projectPath: join(own, 'other'), installPath: join(own, 'vault') }] } } }) });
});
