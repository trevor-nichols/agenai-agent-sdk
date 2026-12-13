// ------------------------------------------------------------------------------------------------
//                pathlessDocuments.test.ts - Only the inline configuration's text is known among documents with no path (round 19 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter } from './support/configurationScene.js';

const KEY = 'wk-key-value-0000';
/** A well-known integration's document as OpenCode 2.2.5 reports it: no path, and no integration id. */
const wellKnown = { type: 'document', info: { mcp: { servers: {
  corp: { type: 'remote', url: 'https://corp.example.invalid/mcp', headers: { 'X-Corp-Token': KEY } },
  tool: { type: 'local', command: ['corp-tool', `--token=${KEY}`] },
} } } };

/** 2.2.5's order: integration and well-known documents, the project's, then the inline one, with no path either. */
function scene(inline: string | undefined) {
  return openCodeConfigurationScene({
    written: { username: 'project-user' },
    report: (root) => [wellKnown, { type: 'document', path: join(root, 'proj', 'opencode.json'), info: { username: 'project-user' } },
      ...(inline === undefined ? [] : [{ type: 'document', info: { username: 'inline-user' } }])],
    env: inline === undefined ? {} : { OPENCODE_CONFIG_CONTENT: inline },
  });
}

test('a well-known integration\'s document ahead of the inline configuration is never taken for it: its credential-named header is '
  + 'learned as reported, and the document is untraced', async () => {
  const configured = scene('{"username":"inline-user"}');
  try {
    for (const mode of ['spawn', 'attach'] as const) {
      const guard = await openCodeGuardAfter(configured, mode);
      assert.equal(guard.redact(`X-Corp-Token: ${KEY} and --token=${KEY}`), 'X-Corp-Token: [REDACTED] and --token=[REDACTED]', mode);
      assert.deepEqual(guard.protection(), { status: 'incomplete',
        reasons: ['configuration_values_untraced', ...(mode === 'attach' ? ['ambient_credentials_untraced'] : [])] }, mode);
    }
  } finally {
    configured.dispose();
  }
});

test('an inline configuration OpenCode drops, its substituted text failing to parse even escaped, is never taken for the last '
  + 'document with no path: the well-known one is learned as reported and untraced', async () => {
  const configured = openCodeConfigurationScene({
    written: { username: 'project-user' },
    report: (root) => [wellKnown, { type: 'document', path: join(root, 'proj', 'opencode.json'), info: { username: 'project-user' } }],
    env: { OPENCODE_CONFIG_CONTENT: '{"username":"inline-user" /* {env:XC} */}', XC: 'a*/b' },
  });
  try {
    const guard = await openCodeGuardAfter(configured, 'spawn');
    assert.equal(guard.redact(`X-Corp-Token: ${KEY} and --token=${KEY}`), 'X-Corp-Token: [REDACTED] and --token=[REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced'] });
  } finally {
    configured.dispose();
  }
});

test('without OPENCODE_CONFIG_CONTENT no document is the inline one: the last document with no path is untraced too', async () => {
  const base = scene(undefined);
  const { OPENCODE_CONFIG_CONTENT: _inline, ...env } = base.env;
  const unset = { ...base, env };
  try {
    const guard = await openCodeGuardAfter(unset, 'spawn');
    assert.equal(guard.redact(`header ${KEY}`), 'header [REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced'] });
  } finally {
    unset.dispose();
  }
});
