import assert from 'node:assert/strict';
import test from 'node:test';

import { maskedIdentifier } from './support/differential.js';

test('namespaced identifiers retain their final segment while an absolute harness directory normalizes', () => {
  const names = ['team/agen-ai-opencode-alpha', 'team/agen-ai-opencode-bravo'];
  assert.deepEqual(names.map((name) => maskedIdentifier(name, [])), names);
  assert.equal(maskedIdentifier('/work/agen-ai-opencode-z[REDACTED]123/agen-ai-opencode-home-abcdef/file', ['/work']),
    '<root>/<directory>/<directory>/file');
});

test('MCP resource URIs preserve their authority and every resource segment', () => {
  const uris = ['mcp://catalog/agen-ai-opencode-alpha', 'mcp://catalog/agen-ai-opencode-bravo',
    `mcp://catalog/${'1'.repeat(64)}`, `mcp://catalog/${'2'.repeat(64)}`];
  assert.deepEqual(uris.map((uri) => maskedIdentifier(uri, [])), uris);
  assert.equal(maskedIdentifier('file:///work/agen-ai-opencode-fixture/resource', ['/work']), 'file://<root>/<directory>/resource');
});
