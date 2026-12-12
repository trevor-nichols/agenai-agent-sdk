import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { before, describe } from 'node:test';

import type { OpenCodeRecordedEvent, OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { credentialCaseTest, logCredentialComparisons } from './credentialCaseLog.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './harness.js';

type Fixture = Pick<OpenCodeScriptedScenario, 'providers' | 'configReads' | 'savedCredentials'> & Readonly<{
  written?: string;
  report?: Readonly<Record<string, unknown>>;
  env?: Readonly<Record<string, string>>;
  files?: Readonly<Record<string, string>>;
  project?: boolean;
}>;
export type ProxySite = readonly [label: string, fixture: (url: string) => Fixture];
export type ReviewCase = Fixture & Readonly<{ label: string; say: string; want: string; continuation?: string }>;

export const mcp = (value: string, header = 'Authorization') => ({ mcp: { search: { type: 'remote', url: 'http://127.0.0.1:1', headers: { [header]: value } } } });
export const provider = (value: string) => ({ provider: { fixture: { options: { apiKey: value } } } });
export const secret = 'test-value-0000/example';
export const ordinary = 'test-value-0000-ordinary';
export const embedded = '${A:-' + ordinary + '}';
export const writtenSecret = String.raw`test-value-0000\u002fexample`;
export const writtenScheme = String.raw`N\u0065gotiate`;
export const masked = '[REDACTED]';
export const reference = '${TEST_VALUE_0000}';
export const legacyAuth = (metadata: Record<string, unknown>) => ({
  'home/.local/share/opencode/auth.json': JSON.stringify({ fixture: { type: 'api', key: 'test-value-0000-primary', metadata } }),
});
export const serviceEnvironment = (env: Record<string, unknown>) => ({ 'home/.config/opencode/service.json': JSON.stringify({ env }) });
export const cloudSource = (url: string) => ({
  'home/.config/gcloud/application_default_credentials.json': JSON.stringify({ type: 'external_account', audience: 'fixture-audience', credential_source: { url } }),
});
export const hostDocument = (env: Record<string, unknown>) => JSON.stringify({ env, pid: process.pid, procStart: 1 });
export const hostProxy = (url: string) => ({
  files: { 'work/host.json': hostDocument({ HTTPS_PROXY: url }) },
  env: { CLAUDE_CODE_HOST_CREDS_FILE: 'host.json' },
});
export const querySources: readonly ProxySite[] = [
  ['MCP URL', (url) => ({ report: { mcp: { fixture: { type: 'remote', url } } } })],
  ['model base URL', (url) => ({ report: { provider: { fixture: { options: { baseURL: url } } } } })],
  ['provider report base URL', (url) => ({ providers: { data: [
    { id: 'fixture', integrationID: 'fixture', name: 'Fixture', activation: 'enabled', settings: { baseURL: url } },
  ] } })],
  ['a credential that is itself a URL', (url) => ({ report: provider(url) })],
  ['inherited proxy URL', (url) => ({ env: { HTTPS_PROXY: url } })],
  ['service settings proxy URL', (url) => ({ files: serviceEnvironment({ HTTPS_PROXY: url }) })],
  ['Claude settings proxy URL', (url) => ({ files: { 'home/.claude/settings.json': JSON.stringify({ env: { HTTPS_PROXY: url } }) } })],
  ['Claude handoff proxy URL', hostProxy],
  ['npm proxy URL', (url) => ({ files: { 'home/.npmrc': `proxy=${url}\n` } })],
  ['npm substituted proxy URL', (url) => ({ files: { 'home/.npmrc': 'proxy=${MATRIX_INPUT}\n' }, env: { MATRIX_INPUT: url } })],
  ['Google credential source URL', (url) => ({ files: cloudSource(url) })],
  ['AWS container credential URL', (url) => ({ env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: url } })],
  ['AWS profile SSO URL', (url) => ({ files: { 'home/.aws/config': `[default]\nsso_start_url = ${url}\n` } })],
];

const test = credentialCaseTest('review37B');

async function replay(fixture: Fixture, results: readonly string[]) {
  const { written, report = {}, files = {}, env = {}, project, providers, configReads, savedCredentials } = fixture;
  const root = mkdtempSync(join(tmpdir(), 'opencode-review37-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const config = join(home, '.config');
  try {
    mkdirSync(config, { recursive: true });
    mkdirSync(work);
    for (const [name, text] of Object.entries(files)) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    const path = join(work, 'opencode.json');
    if (project) {
      assert.equal(typeof written, 'string');
      writeFileSync(path, written!);
    }
    const frames = results.flatMap((text, index): OpenCodeRecordedEvent[] => {
      const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: `msg_review37_${index}`, ordinal: 0 };
      return [
        { event: { type: 'session.text.started', data } },
        { event: { type: 'session.text.delta', data: { ...data, delta: text } } },
        { event: { type: 'session.text.ended', data: { ...data, text } } },
      ];
    });
    const harness = await createOpenCodeHarness({ providers, configReads, savedCredentials, config: [{ type: 'document', info: report, ...project && { path } }],
      events: [openCodeSyntheticTurn(frames)],
    }, { driverConfiguration: { credentials: 'harness-login', env: { HOME: home, XDG_CONFIG_HOME: config, PATH: process.env.PATH,
      ...project ? {} : { OPENCODE_CONFIG_CONTENT: written ?? JSON.stringify(report) }, AWS_EC2_METADATA_DISABLED: 'true', ...env } } });
    try {
      const { events } = await collectOpenCodeTurn(await harness.createSession(undefined, work), openCodeTurn('Show the example.'));
      assert.deepEqual(events.flatMap((event) => event.type === 'turn.completed' ? [event.payload.outcome] : []), ['completed']);
      const published = new Map<string, string>();
      for (const event of events) {
        if (event.type === 'item.started' && event.payload.itemKind === 'assistant_message') published.set(event.payload.itemId, '');
        if (event.type === 'content.delta' && event.payload.streamKind === 'assistant_text') {
          const { itemId, delta } = event.payload;
          published.set(itemId, (published.get(itemId) ?? '') + delta);
        }
      }
      assert.equal(published.size, results.length);
      return [...published.values()];
    } finally {
      await harness.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Rows with the same launch/configuration fixture are separate native values in one public turn. */
export function registerReviewCases(cases: readonly ReviewCase[]) {
  const groups = new Map<string, { fixture: Fixture; rows: { label: string; input: string; expected: string }[] }>();
  for (const { label, say, want, continuation = ' today.', ...fixture } of cases) {
    const key = JSON.stringify(fixture);
    let group = groups.get(key);
    if (!group) groups.set(key, group = { fixture, rows: [] });
    group.rows.push({ label, input: `Show ${say}${continuation}`, expected: `Show ${want}${continuation}` });
  }
  for (const { fixture, rows } of groups.values()) {
    describe(rows[0]!.label, () => {
      let actual: readonly string[];
      before(async () => { actual = await replay(fixture, rows.map(({ input }) => input)); });
      for (const [index, { label, input, expected }] of rows.entries()) {
        test(label, () => {
          assert.equal(actual[index], expected);
          logCredentialComparisons([input], [actual[index]!]);
        });
      }
    });
  }
}
