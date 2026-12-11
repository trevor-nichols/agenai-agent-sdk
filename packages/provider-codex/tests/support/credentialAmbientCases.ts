import assert from 'node:assert/strict';

import { CODEX_AMBIENT_SELECTION_CENSUS, CODEX_AMBIENT_UNTRACED_SITES, CODEX_CREDENTIAL_SOURCES } from '../../src/node/credentialSources.js';
import { CENSUS, type CensusSite } from './substitutionCensus.js';

// These sites require a native requirements answer or system file. credentialManagedRequirements.test.ts
// exercises the readiness sites directly, including each site's distinct reason.
const managedReadiness = new Set<string>([
  CODEX_AMBIENT_UNTRACED_SITES.managedHeaderInjection,
  CODEX_AMBIENT_UNTRACED_SITES.configServerOAuth,
  CODEX_AMBIENT_UNTRACED_SITES.configServerOAuthUrls,
  CODEX_AMBIENT_UNTRACED_SITES.gatewayOAuth,
]);

const expected = {
  learned: [...Object.values(CODEX_CREDENTIAL_SOURCES).flatMap((source) =>
    'ambientCensus' in source ? [...source.ambientCensus] : []), ...CODEX_AMBIENT_SELECTION_CENSUS.learned],
  untraced: Object.values(CODEX_AMBIENT_UNTRACED_SITES).filter((site) => !managedReadiness.has(site)),
  ordinary: CODEX_AMBIENT_SELECTION_CENSUS.ordinary,
};

/** Production declares the placements. Fixture data supplies the files and public assertions for each one. */
export function credentialAmbientCases(sites: readonly CensusSite[] = CENSUS.sites): readonly CensusSite[] {
  const fixtures = sites.filter(({ ambient }) => ambient !== undefined);
  const declared = Object.entries(expected).flatMap(([handling, ids]) => ids.map((id) => {
    const matches = fixtures.filter((site) => site.id === id);
    assert.equal(matches.length, 1, 'Ambient credential census needs one fixture for ' + id);
    const site = matches[0]!;
    assert.equal(site.handling, handling, id);
    return site;
  }));
  assert.deepEqual(fixtures.map(({ id }) => id).sort(), declared.map(({ id }) => id).sort());
  return declared;
}
