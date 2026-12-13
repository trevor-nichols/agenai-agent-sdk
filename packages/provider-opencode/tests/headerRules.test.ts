// ------------------------------------------------------------------------------------------------
//                headerRules.test.ts - Literal headers by OpenCode's one literal rule, header lists in Claude Code's settings env as launched (review 22, item 6 P1-b and P1-c)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });
const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const env = { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', GOOGLE_APPLICATION_CREDENTIALS: '' };

async function guarded(files: Readonly<Record<string, string>>) {
  const scene = openCodeConfigurationScene({ files, report, env });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}

test('review 22 P1-b: a literal header with no credential term in .claude.json (X-Environment, X-Team, Accept, X-MCP-Toolsets) leaves '
  + 'ordinary text unchanged, as the same headers in OpenCode\'s own configuration do', async () => {
  const guard = await guarded({ 'home/.claude.json': JSON.stringify({ mcpServers: {
    corp: { type: 'http', url: 'https://mcp.corp.example/mcp', headers: { 'X-Environment': 'production', 'X-Team': 'platform-eng', Accept: 'application/json' } },
    github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { 'X-MCP-Toolsets': 'repos,issues,pull_requests' } } } }) });
  const scene = openCodeConfigurationScene({ env, report: openCodeProjectReport({ providers: { corp: { settings: {},
    headers: { 'X-Environment': 'production', 'X-Team': 'platform-eng' } } } }) });
  try {
    const own = await openCodeGuardAfter(scene, 'spawn');
    for (const text of ['Deploy the build to production after review.', 'Ask platform-eng about the outage.', 'The API returns application/json.',
      'Enabled toolsets: repos,issues,pull_requests']) {
      assert.equal(guard.redact(text), text);
      assert.equal(own.redact(text), text);
    }
  } finally {
    scene.dispose();
  }
});

test('review 22 P1-c: header lists in Claude Code\'s settings env are read as the launch environment reads them: a bearer in '
  + 'ANTHROPIC_CUSTOM_HEADERS and an OTLP header key are protected, a configuration header stays ordinary', async () => {
  const guard = await guarded({ 'home/.claude/settings.json': JSON.stringify({ env: {
    ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer test-value-0000-custom-header-bearer\nX-Request-Id: request-0000-ordinary',
    OTEL_EXPORTER_OTLP_HEADERS: 'x-honeycomb-team=test-value-0000-otlp-header-key' } }) });
  assert.deepEqual(['test-value-0000-custom-header-bearer', 'test-value-0000-otlp-header-key'].filter((value) => !hidden(guard, value)), []);
  assert.equal(guard.redact('request-0000-ordinary'), 'request-0000-ordinary');
});
