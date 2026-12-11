// ------------------------------------------------------------------------------------------------
//                credentialValueForms.test.ts - `${env.NAME}` is reference syntax, and a padded registered scheme is decided on its trimmed value - Dependencies: credentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';

const shown = (set: ReturnType<typeof createCodexCredentialSet>, text: string) => set.replace(text) === text;

test('`${env.NAME}` is reference syntax Codex sends as written: under a credential name it teaches nothing and stays visible', () => {
  const set = createCodexCredentialSet();
  set.learnConfiguration({ config: { mcp_servers: { tools: { command: 'tools', env: {
    GITHUB_TOKEN: '${env.GITHUB_TOKEN}', API_TOKEN: '${env.API_TOKEN} and test-value-0000-env-dotted-literal',
  } } } } });
  assert.deepEqual({ reference: shown(set, '${env.GITHUB_TOKEN}'), mixed: shown(set, '${env.API_TOKEN} and test-value-0000-env-dotted-literal') },
    { reference: true, mixed: false });
});

test("a registered scheme's value padded with whitespace under an ordinary header name has its token protected, decided on the trimmed value", () => {
  const set = createCodexCredentialSet();
  set.learnConfiguration({ config: { mcp_servers: { remote: { url: 'https://mcp.example.invalid/mcp', http_headers: {
    'X-Lead-Mode': ' Bearer test-value-0000-padded-lead-16',
    'X-Trail-Mode': 'Bearer test-value-0000-padded-trail-16 ',
  } } } } });
  assert.deepEqual({ lead: shown(set, 'test-value-0000-padded-lead-16'), trail: shown(set, 'test-value-0000-padded-trail-16'), word: shown(set, 'Bearer') },
    { lead: false, trail: false, word: true });
});
