// ------------------------------------------------------------------------------------------------
//                substitutedReferences.test.ts - Item 6 (MS011 round 13): reference syntax is judged only in text the user configured
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { openCodeConfigurationScene } from './support/configurationScene.js';

type Json = Readonly<Record<string, unknown>>;
const remote = (headers: Json): Json => ({ mcp: { search: { type: 'remote', url: 'https://search.invalid/mcp', headers } } });

/** `printed` as the guard shows it once it learned from `written`, as OpenCode reports it (`reported`), against `env`. */
async function shown(written: Json, reported: Json, env: Readonly<Record<string, string>>, printed: string): Promise<string> {
  const scene = openCodeConfigurationScene({ written, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', ...env },
    report: (root) => [{ type: 'document', path: join(root, 'proj', 'opencode.json'), info: reported }] });
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: scene.env }), []);
  try {
    await guard.observeReports({ configuration: scene.report }, { directory: scene.project, launched: { env: scene.env, cwd: scene.project } });
    return guard.redact(`<${printed}>`);
  } finally {
    guard.dispose();
    scene.dispose();
  }
}

test('a value OpenCode substitutes from the environment it inherited is learned whole whatever its shape; the same text written in the file is reference-only', { timeout: 60_000 }, async () => {
  const departures: string[] = [];
  for (const value of ['$TEST_VALUE_0000', '${TEST_VALUE_0000}', 'Bearer ${TEST_VALUE_0000}']) {
    // A header map's substitution is a credential as the header's name says: a credential header's (item 6).
    for (const header of ['X-Api-Key', 'Authorization']) {
      // OpenCode's whole-file substitution: the header holds what the environment holds, as OpenCode then reports it.
      const raw = await shown(remote({ [header]: '{env:MY_API_TOKEN}' }), remote({ [header]: value }), { MY_API_TOKEN: value }, value);
      if (raw !== '<[REDACTED]>') departures.push(`substituted into ${header}: ${value} -> ${raw}`);
      // The same text written in the file, which OpenCode sends on unexpanded: reference-only, learned as nothing.
      const configured = await shown(remote({ [header]: value }), remote({ [header]: value }), {}, value);
      if (configured !== `<${value}>`) departures.push(`written in ${header}: ${value} -> ${configured}`);
    }
  }
  assert.deepEqual(departures, []);
});
