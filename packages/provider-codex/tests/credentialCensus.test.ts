// ------------------------------------------------------------------------------------------------
//                credentialCensus.test.ts - Every place Codex's configuration holds or names a credential, as the census records it - Dependencies: credentials, credentialSites, pluginServers, ambientCredentials, substitutionCensus, installedConfigRead
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { promisify } from 'node:util';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { codexUntracedCredentialSites } from '../src/node/credentialSites.js';
import { readCodexAmbientCredentials } from '../src/node/ambientCredentials.js';
import { readCodexRedactedLayers } from '../src/node/redactedLayers.js';
import { readCodexPluginServers } from '../src/node/pluginServers.js';
import { CODEX_RECORDED_RELEASES, codexInstalledRecord } from './support/codexReleases.js';
import { installedCodexVersion } from './support/installedCodex.js';
import { installedConfigRead, installedPlugin } from './support/installedConfigRead.js';
import { credentialAmbientCases } from './support/credentialAmbientCases.js';
import { ambientHome, CENSUS, censusRelease, censusSiteIn, placed, pluginCache, userLayers, type CensusSite } from './support/substitutionCensus.js';

const HELD = [...CENSUS.sites.filter((site) => site.ambient === undefined), ...credentialAmbientCases()]
  .filter((site) => site.handling !== 'refused');

// ------------------------------------------------------------------------------------------------
//                The Census
// ------------------------------------------------------------------------------------------------

for (const id of ['environments.toml (unread)', 'Google subject token (JSON format)']) {
  test('the ambient census fails when ' + id + ' is removed', () => {
    assert.throws(() => credentialAmbientCases(CENSUS.sites.filter((site) => site.id !== id)),
      (error: unknown) => error instanceof Error && error.message.includes('Ambient credential census needs one fixture for ' + id));
  });
}

test('every census site has a handling, a learned one its rule, every other its reason, and a refused one no value', () => {
  for (const site of CENSUS.sites) {
    assert.ok(['learned', 'untraced', 'ordinary', 'refused'].includes(site.handling), site.id);
    assert.equal(site.handling === 'learned' ? Boolean(site.rule && site.credential) : Boolean(site.reason), true, site.id);
    assert.equal(site.config === undefined || site.config === null, site.handling === 'refused', site.id);
    assert.deepEqual((site.releases ?? []).filter((release) => !(CODEX_RECORDED_RELEASES as readonly string[]).includes(release)), [], site.id);
  }
});

/** At `path` within `value`. */
const at = (value: unknown, path: readonly string[]) => path.reduce<unknown>((node, key) => (node as Record<string, unknown> | null | undefined)?.[key], value);

/** The credentials a site's home teaches, and the sites only Codex sees there. */
async function learnSite(site: CensusSite) {
  const cache = site.plugin ? await pluginCache([site]) : undefined;
  const store = site.ambient ? await ambientHome(site) : undefined;
  const layers = await userLayers([site]);
  const config = cache?.config ?? store?.config ?? placed(site);
  const credentials = createCodexCredentialSet({ env: { ...site.env, ...store?.env } });
  credentials.learnConfiguration({ config });
  const redacted = await readCodexRedactedLayers({ config, origins: layers.origins }, AbortSignal.timeout(10_000));
  credentials.learnRedacted(redacted.entries);
  const plugins = cache && await readCodexPluginServers(cache.codexHome, config, AbortSignal.timeout(10_000));
  if (plugins) credentials.learnPluginServers(plugins);
  const ambient = store && await readCodexAmbientCredentials({ codexHome: store.codexHome, env: store.env }, config, undefined, AbortSignal.timeout(10_000));
  if (ambient) {
    credentials.learnEnvironment(ambient.environment, { read: { config } });
    credentials.learnStored(ambient.values);
    credentials.learnStored(ambient.configured, undefined, [], 'configured');
    credentials.learnStored(ambient.documented, 1, [], 'configured');
  }
  if (ambient?.remotePlugins) credentials.learnPluginServers(ambient.remotePlugins);
  const fill = (value: string) => cache ? cache.expand(site, value) : store ? store.fill(value) : value;
  const untraced = codexUntracedCredentialSites(config, plugins, ambient, redacted);
  return { credentials, fill, untraced, dispose: async () => { await cache?.dispose(); await store?.dispose(); await layers.dispose(); } };
}

for (const site of HELD) {
  test(`census site ${site.id} is ${site.handling}`, async () => {
    const { credentials, fill, untraced, dispose } = await learnSite(site);
    try {
      // An untraced site's credential is the static value Codex exchanges or obtains more from, learned as well.
      if (site.credential !== undefined) assert.equal(credentials.exposes(`before ${fill(site.credential)} after`), site.handling === 'learned' || site.handling === 'untraced');
      for (const value of [site.ordinary, ...(site.handling === 'learned' ? [] : Object.values(site.env ?? {}).filter((entry) => entry !== site.credential))]) {
        if (value !== undefined) assert.equal(credentials.exposes(`before ${fill(value)} after`), false, value);
      }
      assert.equal(untraced.includes(site.id), site.handling === 'untraced', JSON.stringify(untraced));
    } finally {
      await dispose();
    }
  });
}

test('a literal under a credential-term name is a secret from 8 characters, a system or location name never is, and a variable\'s own name counts', () => {
  const credentials = createCodexCredentialSet({ env: { REGION_TOKEN: 'test-value-region-token-0000' } });
  credentials.learnConfiguration({ config: {
    mcp_servers: { census: { command: 'census-server', env: {
      API_TOKEN: 'seven77', SECRET_KEY: 'eight888', PWD: 'test-value-pwd-0000', TOKEN_PATH: 'test-value-token-path-0000',
    } } },
    model_providers: { census: { name: 'Census', env_http_headers: { 'x-region': 'REGION_TOKEN' } } },
  } });

  assert.deepEqual(['seven77', 'eight888', 'test-value-pwd-0000', 'test-value-token-path-0000', 'test-value-region-token-0000']
    .map((value) => credentials.exposes(value)), [false, true, false, false, true]);
});

test('a literal made only of references with no default, or an empty one, is never learned; a non-empty default is a literal', () => {
  const credentials = createCodexCredentialSet({});
  credentials.learnConfiguration({ config: { mcp_servers: {
    census: { command: 'census-server', env: {
      BRACED_TOKEN: '${CENSUS_API_TOKEN}', BARE_TOKEN: '$CENSUS_API_TOKEN', EMPTY_TOKEN: '${API_TOKEN:-}', JOINED_TOKEN: '${CENSUS_A}$CENSUS_B',
      API_TOKEN: '${API_TOKEN:-test-value-0000-default-secret}', LOG_LEVEL: '${LOG_LEVEL:-info-level-default}', MIXED_TOKEN: 'test-value-${CENSUS_A}-0000',
    } },
    census_http: { url: 'https://census.example.com/mcp', http_headers: { Authorization: 'Bearer ${MCP_ACCESS_TOKEN_VALUE}' } },
  } } });

  const exposed = (value: string) => credentials.exposes(`before ${value} after`);
  assert.deepEqual(['${CENSUS_API_TOKEN}', '$CENSUS_API_TOKEN', '${API_TOKEN:-}', '${CENSUS_A}$CENSUS_B', '${MCP_ACCESS_TOKEN_VALUE}', '${LOG_LEVEL:-info-level-default}'].map(exposed),
    [false, false, false, false, false, false]);
  assert.deepEqual(['${API_TOKEN:-test-value-0000-default-secret}', 'test-value-0000-default-secret', 'test-value-${CENSUS_A}-0000'].map(exposed), [true, true, true]);
});

// ------------------------------------------------------------------------------------------------
//                Drift
// ------------------------------------------------------------------------------------------------

/** Configuration structs naming a credential, and every struct holding or naming an MCP server definition outside `config.toml`. */
const WATCHED = /^(?=.*(?:Config|Toml|Info)$)(?=.*(?:Secret|Credential|Header|Auth|Token|Env|OAuth|Oauth|Key|Proxy|Mcp|Provider|Board|Otel|Network|Aws|Shell))|^[A-Za-z]*(?:Plugin[A-Za-z]*Mcp|Mcp[A-Za-z]*Plugin|PluginManifest$|(?:Project|Remote)McpServer)/u;

test('the installed Codex has its release\'s census structs and reports each of its sites as recorded (AGEN_AI_CODEX_SCHEMA=1)', async (t) => {
  if (process.env.AGEN_AI_CODEX_SCHEMA !== '1') return t.skip('Set AGEN_AI_CODEX_SCHEMA=1 to compare with the installed Codex.');
  const installed = codexInstalledRecord(await installedCodexVersion());
  assert.ok(installed.recorded, `${installed.drift} Record its census structs and field runs.`);
  const recorded = censusRelease(installed.release);
  const sites = CENSUS.sites.filter((site) => censusSiteIn(site, installed.release));
  const { stdout } = await promisify(execFile)('which', ['codex']);
  const binary = await readFile(stdout.trim(), 'latin1');
  const structs = new Map<string, Set<number>>();
  // No trailing `s?`: the literal after a one-element struct's often begins `struct`, and its `s` would hide that struct.
  for (const [, name, count] of binary.matchAll(/struct (?:variant )?([A-Za-z0-9_:]+) with (\d+) element/gu)) {
    structs.set(name!, (structs.get(name!) ?? new Set()).add(Number(count)));
  }
  const watched = Object.fromEntries([...structs].filter(([name]) => WATCHED.test(name) || sites.some((site) => site.struct === name))
    .sort(([left], [right]) => left.localeCompare(right)).map(([name, counts]) => [name, [...counts].sort((left, right) => left - right)]));
  const target = `${process.platform}-${process.arch}`;
  assert.ok(Object.hasOwn(recorded.watched, target), `The census records no ${installed.release} ${target} build: regenerate it with that binary.`);
  assert.deepEqual(watched, recorded.watched[target], 'A configuration struct changed: classify its fields in the census.');
  for (const [name, run] of Object.entries(recorded.fields)) {
    const parts = typeof run !== 'string' ? run : name === 'remote plugin marketplaces' ? run.split(' ') : [run];
    for (const part of parts) assert.ok(binary.includes(part), `${name}: Codex's field names changed; re-read the struct and the census`);
  }
  for (const [name, fields] of Object.entries(CENSUS.reads)) {
    assert.deepEqual(fields.filter((field) => !binary.includes(field)), [], `${name}: a field the provider reads is gone from Codex`);
  }

  for (const site of sites.filter((entry) => entry.toml !== undefined)) {
    assert.deepEqual(at(await installedConfigRead(site.toml!), site.path), site.config, `${site.id}: the installed Codex reports the site differently`);
  }
  for (const site of sites.filter((entry) => entry.files)) {
    const installed = await installedPlugin(site.files!);
    const found = site.plugin === 'agent' ? installed.servers.agent : installed.servers.codex;
    assert.deepEqual([installed.names, found.map(({ name }) => name).sort(), installed.servers.unread], [site.servers, site.servers, false], `${site.id}: Codex loads the plugin differently`);
    if (site.path.length > 2 && site.kind !== 'expansion') {
      assert.deepEqual(at(found[0]!.server, site.path.slice(2)), site.config, `${site.id}: the provider reads the cached plugin differently`);
    }
  }
});
