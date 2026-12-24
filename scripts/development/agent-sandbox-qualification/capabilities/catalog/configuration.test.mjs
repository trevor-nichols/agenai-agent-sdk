import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGuestConfig } from './protocol.mjs';

test('offline catalog admits only the scripted peer and rejects live manifests and credential fields', () => {
  const config = { format: 'agenai.native-catalog-guest-config.v1', observation: 'scripted',
    scenario: 'success', project: '/fixture/project', profile: '/fixture/profile' };
  assert.deepEqual(parseGuestConfig(config), config);
  for (const extra of [{ observation: 'native' }, { scenario: 'unknown' }, { native: { executable: '/unopened/grok' } },
    { credentialSource: 'selected_existing_account' }, { authFile: '/unopened/auth.json' }, { apiKey: 'synthetic-unused-key' },
    { get authFile() { assert.fail('read a retired login path'); } }]) {
    const input = Object.defineProperties({ ...config }, Object.getOwnPropertyDescriptors(extra));
    assert.throws(() => parseGuestConfig(input), { code: 'protocol' });
  }
});
