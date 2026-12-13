// ------------------------------------------------------------------------------------------------
//                credentialCatalog.test.ts - The synthetic model catalog on every credential route
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { syntheticModels } from '../src/testing/fixtures/syntheticModels.js';
import { fakeKey } from './support.js';
import { routes, withCredentialRoute } from './support/credentialRoutes.js';
import { replace, visit } from './support/wire.js';
import { fixture, twin, mask } from './support/credentialPorts.js';

test('the synthetic catalog preserves required IDs and guards every label on every credential route', async (t) => {
  const positions = visit(syntheticModels, (value) => typeof value === 'string');
  assert.equal(syntheticModels.length, 11);
  assert.equal(positions.length, 308);
  for (const route of routes) {
    const read = async (models: typeof syntheticModels, source: typeof route | 'none') => {
      const native = createScriptedCursorSdk(fixture);
      const sdk = { ...native, Cursor: { ...native.Cursor, models: { async list() { return models; } } } };
      const seen: string[] = [];
      return withCredentialRoute(source, sdk, async ({ instance }) => ({
        catalog: await instance.configuration!.listConfiguration(), seen,
      }), { displayPolicy(value) { seen.push(value); return value; } });
    };
    function canonical(value: unknown, field?: string): unknown {
      if (typeof value === 'string') {
        if (field === 'key' || field === 'optionId' || field === 'currentValue' || field === 'fieldKey' || field === 'defaultOptionId') {
          return value.replaceAll(fakeKey, twin);
        }
        assert(!value.includes(fakeKey));
        return mask(value);
      }
      if (Array.isArray(value)) return value.map((entry) => canonical(entry, field))
        .sort((a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, canonical(entry, key)]));
      return value;
    }
    assert.deepEqual(await read(syntheticModels, route), await read(syntheticModels, 'none'));
    let checked = 0;
    for (const path of positions) for (const fraction of [0, 0.5, 1]) {
      const plant = (secret: string) => replace(syntheticModels, path, (value) => {
        const raw = String(value);
        const at = Math.floor(raw.length * fraction);
        return raw.slice(0, at) + secret + raw.slice(at);
      });
      const privateModels = plant(fakeKey);
      const ordinaryModels = plant(twin);
      assert.notDeepEqual(privateModels, ordinaryModels);
      const guarded = await read(privateModels, route);
      const control = await read(ordinaryModels, route);
      assert.deepEqual(canonical(guarded), canonical(control), JSON.stringify({ route, path, fraction }));
      checked++;
    }
    assert.equal(checked, positions.length * 3);
    t.diagnostic(`${route}: ${checked} catalog comparisons`);
  }
});
