// ------------------------------------------------------------------------------------------------
//                storeOrdinary.test.ts - Claude Code's plaintext store in 2.1.325's written shape: its tokens hidden, its configuration ordinary (item 6, review 23)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });

const CREDENTIALS = {
  claudeAiOauth: { accessToken: 'test-value-0000-claude-oauth-access', refreshToken: 'test-value-0000-claude-oauth-refresh', expiresAt: 1,
    scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code', 'user:mcp_servers'], subscriptionType: 'max',
    rateLimitTier: 'default_claude_max_20x' },
  mcpOAuth: { 'supabase|5f2a91c0d7e3b4a6': { serverName: 'supabase', serverUrl: 'https://mcp.supabase.com/mcp',
    accessToken: 'test-value-0000-supabase-mcp-access', refreshToken: 'test-value-0000-supabase-mcp-refresh', expiresAt: 1,
    scope: 'projects:read database:write', clientId: 'test-client-id-0000-supabase', issuer: 'https://api.supabase.com',
    redirectUri: 'http://localhost:53682/callback' } },
};

test('review 23: Claude Code\'s store protects its tokens, and ordinary text naming its MCP server, endpoint, scopes and tier stays ordinary', async () => {
  const scene = openCodeConfigurationScene({ files: { 'home/.claude/.credentials.json': JSON.stringify(CREDENTIALS) }, report,
    env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', GOOGLE_APPLICATION_CREDENTIALS: '' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const token of ['test-value-0000-claude-oauth-access', 'test-value-0000-supabase-mcp-access', 'test-value-0000-supabase-mcp-refresh']) {
      assert.equal(hidden(guard, token), true, token);
    }
    const ordinary = [
      'Run `npx supabase db push`, then import { createClient } from \'@supabase/supabase-js\'.',
      'The MCP endpoint is https://mcp.supabase.com/mcp and its issuer https://api.supabase.com.',
      'Request the user:profile scope; the tier is default_claude_max_20x.',
      'The callback listens on http://localhost:53682/callback.',
    ];
    const published = ordinary.map((text) => guard.redact(text));
    assert.deepEqual(published, ordinary, JSON.stringify(published, null, 1));
  } finally {
    scene.dispose();
  }
});
