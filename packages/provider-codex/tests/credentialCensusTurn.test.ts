// ------------------------------------------------------------------------------------------------
//                credentialCensusTurn.test.ts - A turn and readiness under every site the census records, through the public driver - Dependencies: substitutionCensus, credentialDifferential, seamsInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, snapshots, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { createSeamsInstance, recordedCodex } from './support/seamsInstance.js';
import { CENSUS, mergeConfiguration, placed, pluginCache, userLayers } from './support/substitutionCensus.js';

/** Configuration and plugin sites; each store site has a home and a store setting of its own, in credentialAmbientStores. */
const HELD = CENSUS.sites.filter((site) => site.handling !== 'refused' && !site.ambient);
const UNSET = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as { config: Record<string, unknown> };

test('a turn under every census site at once publishes each learned credential replaced and every other value as it is', async (t) => {
  const cache = await pluginCache(HELD);
  t.after(cache.dispose);
  const layers = await userLayers(HELD);
  t.after(layers.dispose);
  const config = [...HELD.map(placed), cache.config].reduce(mergeConfiguration, {});
  const env = Object.assign({ CODEX_HOME: cache.codexHome }, ...HELD.map((site) => site.env ?? {})) as Record<string, string>;
  const learned = HELD.flatMap((site) => site.handling === 'learned' ? [cache.expand(site, site.credential!)] : []);
  const ordinary = HELD.flatMap((site) => site.ordinary === undefined ? [] : [cache.expand(site, site.ordinary)]);
  const text = `Census note: ${[...learned, ...ordinary].join(', ')}.`;
  const shown = learned.reduce((published, credential) => published.replace(credential, '[REDACTED]'), text);
  const cut = Math.floor(text.length / 2);

  const run = await replay({
    env, policy: true, answers: { 'config/read': configRead(() => config, layers.origins) },
    turnsByPrompt: { census: messageTurn([text.slice(0, cut), text.slice(cut)]) },
  }, async (codex) => (await playTurn(codex, 'census')).published);

  assert.deepEqual([Object.values(streams(run.published)), snapshots(run.published, 'Census note:')], [[shown], [shown]]);
});

test('readiness reports partial protection, and onDiagnostic hears why, for each site only Codex can see', async (t) => {
  for (const site of HELD.filter((entry) => entry.handling === 'untraced')) await t.test(site.id, async () => {
    const diagnostics: CodexProviderDiagnostic[] = [];
    const cache = await pluginCache([site]);
    const fixture = await createSeamsInstance({
      configuration: { homePath: cache.codexHome, env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CODEX_HOME: cache.codexHome } },
      options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
      codex: (purpose) => purpose === 'probe' ? recordedCodex({ 'config/read': { result: {
        ...UNSET, config: { ...UNSET.config, ...placed(site), ...(site.plugin ? cache.config : {}) },
      } as CodexJsonValue } }) : undefined,
    });
    try {
      const readiness = await fixture.instance.checkReadiness();
      const data = JSON.parse(JSON.stringify(readiness.diagnostics)).data;
      assert.deepEqual([readiness.status, data.outputProtection], ['ready', { status: 'partial', reason: 'codex_configuration_credentials_untraced' }]);
      assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['codex_configuration_credentials_untraced']);
    } finally {
      await fixture.dispose();
      await cache.dispose();
    }
  });
});
