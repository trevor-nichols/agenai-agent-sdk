// ------------------------------------------------------------------------------------------------
//                credentialVariableChecks.ts - Portable variable, discovery probe and driver checks
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { loadClaudeCodeCliProbes } from '@agen-ai/provider-claude-code/testing';

import {
  CLAUDE_CODE_AMBIENT_VARIABLES, CLAUDE_CODE_HEADER_MAP_VARIABLES, CLAUDE_CODE_OTEL_HEADER_VARIABLES,
  CLAUDE_CODE_PROBE_STRIPPED_VARIABLES, CLAUDE_CODE_SIGN_IN_VARIABLES,
} from '../../src/node/credentialVariables.js';
import { ambientKeys, customHeaders, documentedKeys, otlpHeaders } from './credentialSourceContract.js';
import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './harness.js';
import { upstreamEchoing } from './upstreamEcho.js';

export const protectedNames = [...documentedKeys, ...ambientKeys, ...customHeaders, ...otlpHeaders];
const protectedSet = new Set<string>(protectedNames);

/** Documented or binary names that look like credentials but carry none, each with Claude Code's own reason. */
const NOT_SIGN_IN: Readonly<Record<string, string>> = {
  ANTHROPIC_BETAS: 'beta header names',
  ANTHROPIC_PROFILE: 'the name of a profile file, not its credential',
  CLAUDE_CODE_API_KEY_HELPER_TTL_MS: 'refresh interval in milliseconds for the API key helper',
  CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS: 'refresh interval in milliseconds for the headers helper',
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: 'an on/off switch',
  CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS: 'allowed token service hosts and optional port numbers',
  CLAUDE_CODE_MAX_RETRIES: 'a retry count',
  CLAUDE_CODE_OAUTH_SCOPES: 'space-separated names of the scopes granted to the refresh token',
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: 'indicates that the embedding host manages provider routing',
  CLAUDE_CODE_SIMPLE: 'selects the minimal launch mode',
  CLAUDE_CODE_SKIP_FOUNDRY_AUTH: 'an on/off switch',
  DISABLE_LOGIN_COMMAND: 'hides the login command',
  ENABLE_PROMPT_CACHING_1H: 'an on/off switch',
  CLAUDE_CODE_CLIENT_KEY: 'a file path; its passphrase is listed',
  OTEL_EXPORTER_OTLP_CLIENT_KEY: 'a file path; the private key blocks of the file are learned (the otel.client-key store)',
  OTEL_EXPORTER_OTLP_LOGS_CLIENT_KEY: 'a file path; the private key blocks of the file are learned (the otel.client-key store)',
  OTEL_EXPORTER_OTLP_METRICS_CLIENT_KEY: 'a file path; the private key blocks of the file are learned (the otel.client-key store)',
  OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY: 'a file path; the private key blocks of the file are learned (the otel.client-key store)',
  OTEL_EXPORTER_OTLP_PROFILES_CLIENT_KEY: 'named only in Claude\'s lists of OpenTelemetry variables: it creates no profiles exporter',
  OTEL_EXPORTER_OTLP_PROFILES_HEADERS: 'named only in Claude\'s lists of OpenTelemetry variables: it creates no profiles exporter',
  GOOGLE_APPLICATION_CREDENTIALS: 'a file path read by Google\'s own chain',
  CLAUDE_CODE_GATEWAY_HINT_HEADERS: 'an on/off switch',
  AZURE_TOKEN_CREDENTIALS: 'selects Azure credential types, not a credential',
  CLAUDE_CODE_CCR_AFFINITY_KEY: 'undocumented routing key for Claude Code\'s own remote sessions',
  // Switches whose names hold a credential term: each is a boolean, never a credential.
  AZURE_IDENTITY_DISABLE_MULTITENANTAUTH: 'a boolean that turns off Azure multi-tenant authentication',
  CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH: 'a boolean that skips AWS authentication',
  CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH: 'a boolean that skips Google Cloud authentication',
  CLAUDE_CODE_SKIP_AWS_CRED_CACHE: 'a boolean that skips the AWS credential cache',
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: 'a boolean that skips Bedrock authentication',
  CLAUDE_CODE_SKIP_MANTLE_AUTH: 'a boolean that skips Mantle authentication',
  CLAUDE_CODE_SKIP_VERTEX_AUTH: 'a boolean that skips Vertex authentication',
};

export function credentialCandidates(strings: string): string[] {
  return strings.match(/\b(?:ANTHROPIC|CLAUDE_CODE|AWS|S3|AZURE|GOOGLE|MCP|OTEL)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD|PHRASE|WD)?|PWD|CRED(?:ENTIALS?|S)?|COOKIES?|SIGNATURE|JWT|BEARER|DSN|AUTH|HEADERS)\b/gu) ?? [];
}

export function requireDispositions(names: Iterable<string>): void {
  const unknown = [...new Set(names)].filter((name) => !protectedSet.has(name) && !Object.hasOwn(NOT_SIGN_IN, name));
  assert.deepEqual(unknown.sort(), [], 'credential names require review');
}

export async function documentedCandidates(): Promise<string[]> {
  const file = new URL('./documented-credential-variables.json', import.meta.url);
  const { names } = JSON.parse(await readFile(file, 'utf8')) as { names: string[] };
  assert.ok(names.length >= 10, `the documented list holds the page's table (${names.length} candidates)`);
  return [...names, 'ANTHROPIC_IDENTITY_TOKEN'];
}

export function checkVariableGroups(): void {
  assert.deepEqual(CLAUDE_CODE_SIGN_IN_VARIABLES, documentedKeys);
  assert.deepEqual(CLAUDE_CODE_AMBIENT_VARIABLES, ambientKeys);
  assert.deepEqual(CLAUDE_CODE_HEADER_MAP_VARIABLES, customHeaders);
  assert.deepEqual(CLAUDE_CODE_OTEL_HEADER_VARIABLES, otlpHeaders);
  assert.deepEqual(CLAUDE_CODE_PROBE_STRIPPED_VARIABLES, protectedNames);
  assert.equal(protectedNames.length, protectedSet.size);
  assert.deepEqual(Object.keys(NOT_SIGN_IN).filter((name) => protectedSet.has(name)), []);
  assert.ok(Object.values(NOT_SIGN_IN).every((reason) => reason.trim().length > 0));
}

/** Observe both probe subprocesses. Never record credential values, even for a failing probe. */
export async function checkProbeIsolation(t: TestContext): Promise<void> {
  checkVariableGroups();
  const directory = await temporaryDirectory(t);
  const probes = loadClaudeCodeCliProbes() as { version: { bundled: string }; help: { bundled: string } };
  for (const key of ['version', 'help'] as const) await writeFile(join(directory, key), probes[key].bundled);
  const claude = join(directory, 'claude');
  await writeFile(claude, `#!/bin/sh
case "$1" in
  --version|--help)
    env | cut -d= -f1 > "$HOME/$1.names"
    printf '%s' "$ORDINARY_MARKER" > "$HOME/$1.marker"
    cat "$HOME/\${1#--}" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  const env = { HOME: directory, ORDINARY_MARKER: 'fall-leaves-0314',
    ...Object.fromEntries(protectedNames.map((name) => [name, `FAKE-${name}-credential-0000`])) };
  const { instance } = await openTestInstance(t, [], { env, credentials: 'harness-login', pathToClaudeCodeExecutable: claude });
  await instance.checkReadiness();
  for (const flag of ['--version', '--help']) {
    const names = new Set((await readFile(join(directory, flag + '.names'), 'utf8')).split('\n'));
    assert.ok(names.has('ORDINARY_MARKER'), flag);
    assert.deepEqual(protectedNames.filter((name) => names.has(name)), [], flag);
    assert.equal(await readFile(join(directory, flag + '.marker'), 'utf8'), env.ORDINARY_MARKER, flag);
  }
}

/** Inspect exactly what reaches SDK startup, before the scripted SDK reduces its log to variable names. */
export async function variableTurn(t: TestContext, env: Record<string, string>, text: string, expected: string,
  { hidden = [], credentials = 'harness-login', ...options }: Pick<ClaudeCodeProviderOptions, 'credentials' | 'extraSecretValues'>
    & { hidden?: readonly string[] } = {}): Promise<void> {
  const { instance, directory, sdk, diagnostics } = await openTestInstance(t, [upstreamEchoing(text)], { ...options, credentials, env });
  const startup = t.mock.method(sdk, 'startup');
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  assert.equal(startup.mock.callCount(), 1);
  const input = startup.mock.calls[0]!.arguments[0].options;
  assert.ok(!Object.hasOwn(input, 'extraSecretValues'));
  const delivered = input.env as Record<string, string>;
  for (const [name, value] of Object.entries({ ...env, ...(credentials === 'harness-login' ? {} : { ANTHROPIC_API_KEY: credentials.apiKey }) })) {
    assert.equal(delivered[name], value, name);
  }
  const written = (value: string) => JSON.stringify(value).slice(1, -1);
  for (const secret of options.extraSecretValues ?? []) assert.ok(!JSON.stringify([input, sdk.received.userMessages]).includes(written(secret)));
  assert.deepEqual(turn.events.flatMap((event) => event.type === 'turn.completed' ? [event.payload.outcome] : []), ['completed']);
  const published = JSON.stringify([turn.outputs, diagnostics]);
  for (const secret of hidden) {
    assert.ok(!published.includes(written(secret)) && !published.includes(written(written(secret))), 'a protected value reached the application');
  }
  const actual = turn.events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'assistant_text'
    ? [event.payload.delta] : []).join('');
  assert.equal(actual, `upstream said ${expected} here`);
}

export async function checkSuppliedValue(t: TestContext, name: string, value: string, secret = true): Promise<void> {
  const escaped = JSON.stringify(value).slice(1, -1);
  const text = `before ${value} and ${escaped} after`;
  const env = { [name]: value };
  const ordinary = 'before ordinary "nearby" and ordinary after';
  // Also catch a leaked prefix before the quote, as in the original identity regression.
  const hidden = secret ? [value, value.split('"', 1)[0]!].filter(Boolean) : [];
  await variableTurn(t, env, text, secret ? 'before [REDACTED] and [REDACTED] after' : text, { hidden });
  await variableTurn(t, env, ordinary, ordinary, { hidden });
  await variableTurn(t, {}, ordinary, ordinary);
}
