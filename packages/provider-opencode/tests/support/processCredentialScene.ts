import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { OpenCodeConfigurationScene } from './configurationScene.js';
import { credentialToolEchoes, readCredentialToolEchoes } from './credentialToolEcho.js';
import { createOpenCodeHarness } from './harness.js';

export const masked = '[REDACTED]';
export const remoteMcp = (oauth: Readonly<Record<string, unknown>>) => ({ type: 'remote', url: 'https://fixture.invalid/mcp', oauth });
export const mcpBasic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`, 'latin1').toString('base64')}`;

export function writeSceneFiles(scene: OpenCodeConfigurationScene, files: Readonly<Record<string, string>>) {
  for (const [name, text] of Object.entries(files)) {
    const path = join(scene.root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

export const serviceFile = (env: Readonly<Record<string, string>>) =>
  JSON.stringify({ hostname: '127.0.0.1', port: 49374, env });

export async function expectFreshToolResults(scene: OpenCodeConfigurationScene, cases: readonly (readonly [string, string])[]) {
  try {
    assert.ok(Array.isArray(scene.report));
    const harness = await createOpenCodeHarness({ version: '2.4.3', config: scene.report,
      events: [credentialToolEchoes(cases.map(([input]) => [input]))] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      const actual = await readCredentialToolEchoes(harness, scene.project);
      assert.deepEqual(actual, cases.map(([, expected]) => expected));
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
}
