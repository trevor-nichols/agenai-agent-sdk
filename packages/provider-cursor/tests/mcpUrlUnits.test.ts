// ------------------------------------------------------------------------------------------------
//                mcpUrlUnits.test.ts - Declared URL credentials in inline and project servers
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { mcpWorkspace, observations, payload } from './support/mcpFixtures.js';
import { untracedUrl } from './support/mcpUrlReplay.js';
import { compatibility } from './support/recordings.js';

test('declared URL credentials use the same attribution and warning in inline and project servers', async (t) => {
  const value = './test-value-0000-declared-url';
  const invalid = 'https://[unparseable-declared/test-value-0000-credential';
  const base = 'https://example.invalid/v1/';
  const servers = { valid: { url: base + value }, invalid: { url: invalid } };
  for (const source of ['inline', 'project'] as const) await t.test(source, async (row) => {
    const { workspace, file } = await mcpWorkspace(row);
    if (source === 'project') await writeFile(file, JSON.stringify({ mcpServers: servers }));
    const reported: string[] = [];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(
      new URL(base + value).href + ' ' + invalid + ' ' + base + 'ordinary-declared-url') });
    const { registry, instance } = await open({ sdk: async () => sdk, extraSecretValues: [value, invalid],
      ...(source === 'inline' ? { settingSources: [], mcpServers: servers } : { settingSources: ['project'] }),
      onDiagnostic(entry) { reported.push(entry.reasonCode); } });
    try {
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      const rows = events(await collect(session.startTurn(turn).outputs));
      assert.equal(rows.flatMap((entry) => entry.type === 'content.delta' ? [entry.payload.delta] : []).join(''),
        payload(base + '[REDACTED] [REDACTED] ' + base + 'ordinary-declared-url'));
      assert(reported.includes(untracedUrl));
      assert.deepEqual(rows.flatMap((entry) => entry.type === 'runtime.warning' ? [entry.payload.code] : []), [untracedUrl]);
      assert.equal(rows.findLast((entry) => entry.type === 'turn.completed')?.payload.outcome, 'completed');
    } finally { await registry.dispose(); }
  });
});
