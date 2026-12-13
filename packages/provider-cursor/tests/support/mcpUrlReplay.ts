// ------------------------------------------------------------------------------------------------
//                mcpUrlReplay.ts - Replay native MCP URL echoes beside ordinary twins
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { createScriptedCursorSdk } from '../../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from '../support.js';
import { mcpWorkspace, observations, payload } from './mcpFixtures.js';
import { compatibility } from './recordings.js';

export type UrlEcho = { readonly text: string; readonly form?: string; readonly twin?: string };
export const untracedUrl = 'cursor_mcp_credential_url_untraced';
export const resourceDiscovery = '/.well-known/oauth-protected-resource';

export async function replayUrlEchoes(t: TestContext) {
  const { workspace, file } = await mcpWorkspace(t);
  const variable = 'MS010_URL_PARSER_TOKEN';
  const original = process.env[variable];
  t.after(() => { if (original === undefined) delete process.env[variable]; else process.env[variable] = original; });
  const reference = '${env:' + variable + '}';
  const sibling = 'test-value-0000-literal-github';
  async function check(template: string, value: string, echoes: readonly UrlEcho[], untraced = false) {
    process.env[variable] = value;
    await writeFile(file, JSON.stringify({ mcpServers: {
      probe: { url: template }, other: { type: 'stdio', command: 'probe', env: { GITHUB_TOKEN: sibling } },
    } }));
    const cases = [...echoes, { text: sibling, form: sibling, twin: 'ordinary-fixture-marker' }];
    const inputs = cases.map(({ text, form, twin }) => {
      if (form === undefined) return text;
      assert(text.includes(form), text);
      return text + ' | ' + text.replaceAll(form, twin ?? 'ordinary-mcp-text');
    });
    const expected = cases.map(({ text, form, twin }) => form === undefined ? text
      : text.replaceAll(form, '[REDACTED]') + ' | ' + text.replaceAll(form, twin ?? 'ordinary-mcp-text'));
    const displays: string[] = [];
    const reported: string[] = [];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(inputs.join(' | ')) });
    const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => sdk,
      displayPolicy(text) { displays.push(text); return text; },
      onDiagnostic(entry) { reported.push(entry.reasonCode); } });
    try {
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      const rows = events(await collect(session.startTurn(turn).outputs));
      assert.equal(rows.flatMap((entry) => entry.type === 'content.delta' ? [entry.payload.delta] : []).join(''),
        payload(expected.join(' | ')));
      const publicText = JSON.stringify([rows, displays]);
      for (const { form } of cases) if (form !== undefined) assert(!publicText.includes(form));
      assert.equal(rows.findLast((entry) => entry.type === 'turn.completed')?.payload.outcome, 'completed');
      if (untraced) {
        assert(reported.includes(untracedUrl));
        assert.deepEqual(rows.flatMap((entry) => entry.type === 'runtime.warning' ? [entry.payload.code] : []), [untracedUrl]);
        assert(rows.findIndex((entry) => entry.type === 'runtime.warning') < rows.findIndex((entry) => entry.type === 'content.delta'));
      } else {
        assert(!reported.includes(untracedUrl));
        assert(!rows.some((entry) => entry.type === 'runtime.warning'));
      }
    } finally { await registry.dispose(); }
  }
  return { reference, check };
}

export function retainedOrigin(form: string) {
  return { protectedResourceFallback: form, authorizationMetadata: form, openIdMetadata: form };
}
