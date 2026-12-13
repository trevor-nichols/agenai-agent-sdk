// ------------------------------------------------------------------------------------------------
//                credentialLoaderPairs.test.ts - A configured client from each of Claude Code's loaders, paired by server name (K-L1)
// ------------------------------------------------------------------------------------------------
// Claude Code loads MCP servers from the user and local scopes of its global config, every ancestor's project `.mcp.json`, the
// enterprise `managed-mcp.json`, managed policy's `managedMcpServers` (read literally), the application's `mcpServers` and the
// installed plugins. A configured client ID from each is paired with the stored secret of its server's name, before Claude
// reports what it loaded; a configured server of another name never is.

import { join } from 'node:path';

import { pairTests, type PairScenario } from './support/pairScenarios.js';
import { sdkSpellings } from './support/tokenRequestStores.js';

const ID = 'loader client+1';
const SECRET = 'test-value-0050+/ =%&é-loader';
const OTHER = { other: { type: 'http', url: 'https://other.example.invalid/mcp', oauth: { clientId: 'other-client-0051' } } };
const DEFINITION = { type: 'http', url: 'https://svc.example.invalid/mcp', oauth: { clientId: ID } };
const store = (server: string) => ({ mcpOAuthClientConfig: { [`${server}|0123456789abcdef`]: { clientSecret: SECRET } } });

async function spellings() {
  const paired = await sdkSpellings(ID, SECRET);
  return { hidden: [paired.basic!, paired.secret], shown: [btoa(`other-client-0051:${SECRET}`)] };
}

const LOADERS: Readonly<Record<string, Omit<PairScenario, 'hidden' | 'shown'>>> = {
  'the user scope': { home: () => ({ '.claude/.credentials.json': store('svc'), '.claude/.claude.json': { mcpServers: { ...OTHER, svc: DEFINITION } } }) },
  'the local scope': { home: (cwd) => ({ '.claude/.credentials.json': store('svc'),
    '.claude/.claude.json': { mcpServers: OTHER, projects: { [cwd]: { mcpServers: { svc: DEFINITION } } } } }) },
  'an ancestor\'s project .mcp.json': { project: { 'project/.mcp.json': { mcpServers: { svc: DEFINITION } } },
    home: () => ({ '.claude/.credentials.json': store('svc'), '.claude/.claude.json': { mcpServers: OTHER } }) },
  'the enterprise managed-mcp.json': { own: { 'managed/managed-mcp.json': { mcpServers: { svc: DEFINITION } } },
    env: (own) => ({ CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(own, 'managed') }),
    home: () => ({ '.claude/.credentials.json': store('svc'), '.claude/.claude.json': { mcpServers: OTHER } }) },
  'managed policy\'s managedMcpServers': { own: { 'managed/managed-settings.json': { managedMcpServers: { svc: DEFINITION } } },
    env: (own) => ({ CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(own, 'managed') }),
    home: () => ({ '.claude/.credentials.json': store('svc'), '.claude/.claude.json': { mcpServers: OTHER } }) },
  'the application\'s mcpServers': { options: () => ({ mcpServers: { svc: DEFINITION } as never }),
    home: () => ({ '.claude/.credentials.json': store('svc'), '.claude/.claude.json': { mcpServers: OTHER } }) },
  'a user-scope plugin install': { own: { 'plugin/.mcp.json': { mcpServers: { svc: DEFINITION } } },
    home: (_cwd, own) => ({ '.claude/.credentials.json': store('plugin:vault:svc'), '.claude/.claude.json': { mcpServers: OTHER },
      '.claude/settings.json': { enabledPlugins: { 'vault@market': true } },
      '.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'vault@market': [{ scope: 'user', installPath: join(own, 'plugin') }] } } }) },
};

for (const [loader, scenario] of Object.entries(LOADERS)) pairTests(`a configured client from ${loader}`, async () => ({ ...scenario, ...await spellings() }));
