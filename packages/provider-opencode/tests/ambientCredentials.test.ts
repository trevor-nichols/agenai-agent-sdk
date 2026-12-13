// ------------------------------------------------------------------------------------------------
//                ambientCredentials.test.ts - Every credential store OpenCode or a library it bundles reads, censused from its binary (item 6, round 22 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { OPENCODE_NPM_ENTRY_FIELDS } from '../src/node/ambient/npm.js';
import { openCodeBinaryBuild, openCodeBinaryVersion } from './support/binarySweep.js';
import { installedOpenCode } from './support/signInVariables.js';

type Markers = Readonly<Record<string, Readonly<Record<string, readonly [string, number]>>>>;
type Counts = Readonly<Record<string, Readonly<Record<string, number>>>>;
const CENSUS = JSON.parse(readFileSync(new URL('./support/ambientCredentials.json', import.meta.url), 'utf8')) as Readonly<{
  opencode: string;
  build: string;
  builds: Readonly<Record<string, Counts>>;
  probes: Readonly<Record<string, string>>;
  stores: Readonly<Record<string, string>>;
  notStores: Readonly<Record<string, string>>;
  markers: Markers;
  absent: readonly string[];
  /** A later release's markers its drift check found, recorded beside the recorded release's. */
  later: Readonly<Record<string, Readonly<{ source: string; build: string; markers: Markers }>>>;
}>;

/** A variable is upper or lower case throughout: where the case changes, the Bun runtime's native strings meet end to end. */
const PACKED = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z0-9])(?=[a-z])/u;

/** What the probes find in a binary's text: each marker with how often it occurs, by probe. */
function probed(text: string): Record<string, Record<string, number>> {
  return Object.fromEntries(Object.entries(CENSUS.probes).map(([name, source]) => {
    const whole = new RegExp(`^(?:${source})$`, 'u');
    const counts: Record<string, number> = {};
    for (const [found] of text.matchAll(new RegExp(source, 'gu'))) {
      const markers = name === 'variables' && /[a-z]/u.test(found) && /[A-Z]/u.test(found) ? found.split(PACKED).filter((part) => whole.test(part)) : [found];
      for (const marker of markers) counts[marker] = (counts[marker] ?? 0) + 1;
    }
    return [name, counts];
  }));
}

/** What the census recorded for a build of its release: its own build's counts, with another's where its native strings differ. */
function recordedFor(build: string | undefined): Counts | undefined {
  if (build !== CENSUS.build && !(build !== undefined && Object.hasOwn(CENSUS.builds, build))) return undefined;
  return Object.fromEntries(Object.entries(CENSUS.markers).map(([name, markers]) => [name, Object.fromEntries(Object.entries(markers)
    .map(([marker, [, count]]) => [marker, (build === CENSUS.build ? undefined : CENSUS.builds[build!]?.[name]?.[marker]) ?? count] as const)
    .filter(([, count]) => count > 0))]));
}
/** The markers found that the census does not classify for a binary reporting `version`, and the absent ones present. */
function drift(text: string, version?: string): Readonly<{ unclassified: readonly string[]; present: readonly string[] }> {
  const found = probed(text);
  const later = version === undefined ? undefined : CENSUS.later[version]?.markers;
  return {
    unclassified: Object.entries(found).flatMap(([name, counts]) => Object.keys(counts)
      .filter((marker) => !Object.hasOwn(CENSUS.markers[name] ?? {}, marker) && !Object.hasOwn(later?.[name] ?? {}, marker))),
    present: CENSUS.absent.filter((marker) => text.includes(marker)),
  };
}

test('every marker belongs to a store the census lists or a reason it is none, and every store has a marker', () => {
  const classes = [CENSUS.markers, ...Object.values(CENSUS.later).map((release) => release.markers)]
    .flatMap((markers) => Object.values(markers).flatMap((found) => Object.values(found).map(([of]) => of)));
  assert.deepEqual(classes.filter((of) => !Object.hasOwn(CENSUS.stores, of) && !Object.hasOwn(CENSUS.notStores, of)), []);
  assert.deepEqual(Object.keys(CENSUS.stores).filter((store) => !classes.includes(store)), []);
});

test('the provider reads a registry entry by exactly npm\'s own list of its fields, as the census found it in the binary', () => {
  const list = Object.keys(CENSUS.markers.npmLists ?? {}).find((marker) => marker.includes('"keyfile"'));
  assert.ok(list, 'the census holds npm\'s nerfDarts list');
  assert.deepEqual((JSON.parse(list) as string[]).sort(), Object.keys(OPENCODE_NPM_ENTRY_FIELDS).sort());
});

test('the drift check fails on a store the census has not read: an Azure identity variable, a Docker or kube file, a new AWS config key', () => {
  assert.deepEqual(drift('process.env.AWS_REGION;readFile(".aws/config")'), { unclassified: [], present: [] });
  const added = 'process.env.AZURE_CLIENT_SECRET;new DefaultAzureCredential();join(home,".docker/config.json");profile.sso_legacy_token;process.env.KUBECONFIG';
  assert.deepEqual(drift(added), { unclassified: ['AZURE_CLIENT_SECRET', 'KUBECONFIG', '".docker', 'sso_legacy_token'],
    present: ['AZURE_CLIENT_SECRET', 'DefaultAzureCredential', '.docker/config.json'] });
  // The runtime's native names packed end to end, whatever string follows them in a build: each read as itself.
  for (const after of ['bun.lockb', 'failed to start']) {
    assert.deepEqual(drift(`\u0000NPM_CONFIG_USERCONFIGnpm_config_userconfigAWS_PACKED_SECRET${after}`).unclassified, ['AWS_PACKED_SECRET'], after);
  }
  const npm = 'nerfDarts:["_auth","_authToken","_password","certfile","email","keyfile","username","_secretToken"],t=o[`${i}:_secretToken`]';
  assert.deepEqual(drift(npm).unclassified, ['["_auth","_authToken","_password","certfile","email","keyfile","username","_secretToken"]', '}:_secretToken`']);
});

const binary = installedOpenCode();
test('the installed OpenCode reads no ambient store the census does not classify, bundles none it lists as absent, and the recorded '
  + 'release what it recorded', { skip: binary === undefined && 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY (a copy outside the real home)',
  timeout: 60_000 }, () => {
  const bytes = readFileSync(binary!);
  const text = bytes.toString('latin1');
  assert.deepEqual(drift(text, openCodeBinaryVersion(text)), { unclassified: [], present: [] });
  // The release and build from the binary's own bytes: running it would write to whatever home the test runs in.
  const recorded = openCodeBinaryVersion(text) === CENSUS.opencode ? recordedFor(openCodeBinaryBuild(bytes)) : undefined;
  if (recorded) assert.deepEqual(probed(text), recorded);
});
