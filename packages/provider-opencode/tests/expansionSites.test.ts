// ------------------------------------------------------------------------------------------------
//                expansionSites.test.ts - Every place OpenCode expands a variable, and the provider's handling of each (item 6, round 20 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeExpandedBaseUrl } from '../src/node/variableExpansions.js';
import { openCodeBinaryVersion } from './support/binarySweep.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';
import { minifiedOccurrences, minifiedText } from './support/minifiedText.js';
import { installedOpenCode } from './support/signInVariables.js';

type Site = Readonly<{ syntax: string; where: string; handling: string; reason?: string; provider: string; signatures: readonly string[] }>;
type BaseUrlCase = Readonly<{ baseURL: string; settings: Readonly<Record<string, unknown>>; env: Readonly<Record<string, string>>; sent?: string; refused?: string }>;
const CENSUS = JSON.parse(readFileSync(new URL('./support/expansionSites.json', import.meta.url), 'utf8')) as Readonly<{
  opencode: string;
  sites: Readonly<Record<string, Site>>;
  notExpansions: Readonly<Record<string, Readonly<{ reason: string; signatures: readonly string[] }>>>;
  differential: Readonly<{ 'base-url': Readonly<{ cases: readonly BaseUrlCase[] }> }>;
  /** A later release's literals its drift check found, recorded beside the recorded release's. */
  later: Readonly<Record<string, Readonly<{ source: string; notExpansions: Readonly<Record<string, Readonly<{ reason: string; signatures: readonly string[] }>>> }>>>;
}>;

/**
 * What the census must account for, wherever it occurs in the binary: a regular expression literal matching an expansion
 * syntax (`{env:`, `{file:`, `${`, `${?`, `$env:`, `HOME|PWD`), a literal string template (`replace("${NAME}", …)`), and
 * the converters an expansion runs through (`plutil`), so removing any site's entry fails.
 */
const FAMILIES = [
  new RegExp(String.raw`/(?:[^/\n\\]|\\.){0,80}?(?:\\\{env:|\\\$\\\{|\\\$\{\?|\\\$env:|\\\{file:|HOME\|PWD)(?:[^/\n\\]|\\.){0,80}/[gimsuy]*`, 'g'),
  /\.(?:replaceAll|replace)\((["'`])\$\{[A-Za-z_]\w*\}\1,/gu,
  /"plutil"/gu,
];
/** The recorded release's signatures, and a later release's recorded beside them for a binary reporting `version`. */
const signatures = (version?: string) => [...Object.values(CENSUS.sites), ...Object.values(CENSUS.notExpansions),
  ...Object.values(version === undefined ? {} : CENSUS.later[version]?.notExpansions ?? {})].flatMap((entry) => entry.signatures);

test('every site the census records has the provider\'s handling, and every untraced one its reason', () => {
  for (const [id, site] of Object.entries(CENSUS.sites)) {
    assert.ok(['evaluated', 'untraced'].includes(site.handling), id);
    if (site.handling === 'untraced') assert.ok(site.reason, `${id} says why it is untraced`);
    assert.ok(site.provider && site.signatures.length > 0, id);
  }
});

test('a model\'s baseURL expands as the recorded OpenCode expanded each case: AWS_REGION from the region setting, an empty value '
  + 'substituted, an unset one left as written and the model refused', () => {
  for (const recorded of CENSUS.differential['base-url'].cases) {
    const expanded = openCodeExpandedBaseUrl(recorded.baseURL.replace('PORT', '4096'), recorded.settings, recorded.env);
    if (recorded.sent) assert.equal(`POST ${new URL(expanded).pathname}/chat/completions`, recorded.sent, recorded.baseURL);
    else {
      const name = /\$\{([^}]+)\}/u.exec(expanded)?.[1];
      assert.ok(name && recorded.refused?.includes(name), `${recorded.baseURL} stays unresolved, and OpenCode names ${name}`);
    }
  }
});

const TOKEN = 'acme-token-value-0000';
const MODEL_SECRET = 'model-secret-value-00';
const baseUrls = {
  acme: { options: { baseURL: 'http://127.0.0.1:47399/${ACME_TOKEN}/v1' }, models: { m: { options: { baseURL: 'http://127.0.0.1:47399/${ACME_MODEL_SECRET}/v1' } } } },
  bedrock: { options: { region: 'eu-west-9', baseURL: 'https://bedrock.${AWS_REGION}.example.invalid/${ACME_HOST}' } },
  unset: { options: { baseURL: 'http://127.0.0.1:47399/${ACME_UNSET_TOKEN}/v1' } },
};
/** OpenCode 2 reports a provider's and model's `options` as `settings`, the `${NAME}` unexpanded: it expands only when a model loads. */
const reportedBaseUrls = { providers: Object.fromEntries(Object.entries(baseUrls).map(([id, provider]) => [id, {
  settings: provider.options, ...('models' in provider ? { models: { m: { settings: provider.models.m.options } } } : {}) }])) };
const scene = (env: Readonly<Record<string, string>> = {}, report: unknown = reportedBaseUrls) => openCodeConfigurationScene({
  written: { provider: baseUrls }, report: openCodeProjectReport(report as Readonly<Record<string, unknown>>),
  env: { OPENCODE_CONFIG_CONTENT: '{}', ACME_TOKEN: TOKEN, ACME_MODEL_SECRET: MODEL_SECRET, AWS_REGION: 'us-east-1-region',
    ACME_HOST: 'gateway-host-0000', ...env },
});

test('what a launched OpenCode expands into a baseURL is a secret as its variable\'s name says, from the environment it received; '
  + 'attached, a secret-named variable is untraced', async () => {
  const configured = scene();
  try {
    const launched = await openCodeGuardAfter(configured, 'spawn');
    assert.equal(launched.redact(`POST /${TOKEN}/v1/chat/completions failed; model ${MODEL_SECRET}`),
      'POST /[REDACTED]/v1/chat/completions failed; model [REDACTED]');
    assert.equal(launched.redact('region us-east-1-region, host gateway-host-0000'), 'region us-east-1-region, host gateway-host-0000');
    assert.deepEqual(launched.protection(), { status: 'complete' });
    const attached = await openCodeGuardAfter(configured, 'attach');
    assert.deepEqual(attached.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced', 'ambient_credentials_untraced'] });
  } finally {
    configured.dispose();
  }
});

test('a PowerShell shell, named by the launched environment\'s SHELL or a configuration\'s shell, puts any variable a command names '
  + 'into an approval: untraced; bash and zsh expand none', async () => {
  for (const [shell, report, mode, expected] of [
    ['/usr/local/bin/pwsh', reportedBaseUrls, 'spawn', true],
    ['/bin/zsh', reportedBaseUrls, 'spawn', false],
    ['/bin/bash', { ...reportedBaseUrls, shell: 'PowerShell' }, 'spawn', true],
    ['/bin/bash', { shell: '/opt/microsoft/powershell/7/pwsh' }, 'attach', true],
    ['/bin/bash', { shell: '/bin/bash' }, 'attach', false],
  ] as const) {
    const configured = scene({ SHELL: shell }, report);
    try {
      const protection = (await openCodeGuardAfter(configured, mode)).protection();
      const reasons: readonly string[] = protection.status === 'incomplete' ? protection.reasons : [];
      assert.equal(reasons.includes('configuration_values_untraced'), expected, `${mode} ${shell} ${JSON.stringify(report).slice(-60)}`);
    } finally {
      configured.dispose();
    }
  }
});

test('managed preferences, reported with the plist\'s path, have no known text: untraced, their credential positions learned as reported', async () => {
  const key = 'pref-header-value-0000';
  const configured = openCodeConfigurationScene({
    files: { 'prefs/ai.opencode.plist': '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict/></plist>\n' },
    report: (root) => [{ type: 'document', path: join(root, 'prefs', 'ai.opencode.plist'), info: { mcp: { servers: {
      corp: { type: 'remote', url: 'https://corp.example.invalid/mcp', headers: { 'X-Corp-Token': key } } } } } }],
    env: { OPENCODE_CONFIG_CONTENT: '{}' },
  });
  try {
    const guard = await openCodeGuardAfter(configured, 'spawn');
    assert.equal(guard.redact(`X-Corp-Token: ${key}`), 'X-Corp-Token: [REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced'] });
  } finally {
    configured.dispose();
  }
});

const binary = installedOpenCode();
test('the installed OpenCode expands a variable nowhere the census does not account for, and the recorded release where it recorded',
  { skip: binary === undefined && 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY (a copy outside the real home)', timeout: 60_000 }, () => {
    const text = readFileSync(binary!).toString('latin1');
    const version = openCodeBinaryVersion(text);
    const occurrences = signatures(version).flatMap((signature) => minifiedOccurrences(text, signature).map(({ start, end }) => ({ signature, start, end })));
    const unaccounted = FAMILIES.flatMap((family) => [...text.matchAll(family)])
      .filter((match) => !occurrences.some(({ start, end }) => start <= match.index && match.index < end)).map((match) => match[0]);
    assert.deepEqual(unaccounted, [], 'each expansion-syntax literal lies inside a recorded signature');
    if (version === CENSUS.opencode) {
      // Sites alike but for their local names are told apart by nothing else: each such shape occurs once per signature of it.
      const shape = (signature: string) => minifiedText(signature).pattern.source;
      for (const signature of signatures()) {
        assert.equal(occurrences.filter((entry) => entry.signature === signature).length,
          signatures().filter((other) => shape(other) === shape(signature)).length, signature);
      }
    }
  });
