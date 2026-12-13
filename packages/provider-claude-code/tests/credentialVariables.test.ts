// ------------------------------------------------------------------------------------------------
//                credentialVariables.test.ts - The credential set follows Claude Code's own variables
// ------------------------------------------------------------------------------------------------
// The variable lists against Claude Code's documentation and binary, the probes, the ambient floor, the sign-in variables and
// the header rules; the driver-turn checks of ordinary values beside them are in tests/credentialVariableTurns.test.ts.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { loadClaudeCodeCliProbes } from '@agen-ai/provider-claude-code/testing';

import { claudeCodeLearnedText,
  CLAUDE_CODE_AMBIENT_VARIABLES, CLAUDE_CODE_HEADER_MAP_VARIABLES, CLAUDE_CODE_OTEL_HEADER_VARIABLES, CLAUDE_CODE_PROBE_STRIPPED_VARIABLES,
  CLAUDE_CODE_SIGN_IN_VARIABLES, claudeCodeEntrySecrets, claudeCodeHeaderSecrets,
} from '../src/node/credentialVariables.js';
import { claudeCodeCredentialValues } from '../src/node/environment.js';
import { installedClaudeCode } from './support/claudeBinary.js';
import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './support/harness.js';
import { upstreamEchoing as echoing } from './support/upstreamEcho.js';

/** The credential variables Claude Code's documentation names, recorded with the page and rule they were read by. */
const DOCUMENTED = new URL('./support/documented-credential-variables.json', import.meta.url);
const LISTED = new Set<string>([...CLAUDE_CODE_SIGN_IN_VARIABLES, ...CLAUDE_CODE_AMBIENT_VARIABLES, ...CLAUDE_CODE_HEADER_MAP_VARIABLES,
  ...CLAUDE_CODE_OTEL_HEADER_VARIABLES]);

/** Documented or binary names that look like credentials but carry none, each with Claude Code's own reason. */
const NOT_SIGN_IN: Readonly<Record<string, string>> = {
  ANTHROPIC_BETAS: 'beta header names',
  ANTHROPIC_PROFILE: 'the name of a profile file, not its credential',
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: 'an on/off switch',
  CLAUDE_CODE_MAX_RETRIES: 'a retry count',
  CLAUDE_CODE_SKIP_FOUNDRY_AUTH: 'an on/off switch',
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

test('every documented and binary credential variable is listed or excluded with a reason', async (t) => {
  const binary = installedClaudeCode();
  if (!binary) return t.skip('needs the installed Claude Code: the binary census reads the variable names it embeds');
  const { names } = JSON.parse(await readFile(DOCUMENTED, 'utf8')) as { names: string[] };
  assert.ok(names.length >= 10, `the documented list holds the page's table (${names.length} candidates)`);
  const documented = [...names, 'ANTHROPIC_IDENTITY_TOKEN'];
  const strings = execFileSync('strings', ['-n', '8', binary], { maxBuffer: 1 << 30 }).toString('latin1');
  const found = new Set(strings.match(/\b(?:ANTHROPIC|CLAUDE_CODE|AWS|AZURE|GOOGLE|MCP|OTEL)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD|PHRASE|WD)?|PWD|CRED(?:ENTIALS?|S)?|COOKIES?|SIGNATURE|JWT|BEARER|DSN|AUTH|HEADERS)\b/gu) ?? []);
  const unclassified = [...new Set([...documented, ...found])].filter((name) => !LISTED.has(name) && !(name in NOT_SIGN_IN)).sort();
  assert.deepEqual(unclassified, []);
  assert.deepEqual([...LISTED].filter((name) => !strings.includes(name)), [], 'every listed variable is read by the installed binary');
});

test('probes receive no sign-in variable or header map', async (t) => {
  const directory = await temporaryDirectory(t);
  const probes = loadClaudeCodeCliProbes() as { version: { bundled: string }; help: { bundled: string } };
  await writeFile(join(directory, 'version.txt'), probes.version.bundled);
  await writeFile(join(directory, 'help.txt'), probes.help.bundled);
  const claude = join(directory, 'claude');
  await writeFile(claude, `#!/bin/sh\ncase "$1" in\n  --version) env | cut -d= -f1 >> "${directory}/names.txt"; cat "${directory}/version.txt" ;;\n  --help) env | cut -d= -f1 >> "${directory}/names.txt"; cat "${directory}/help.txt" ;;\n  *) exit 2 ;;\nesac\n`);
  await chmod(claude, 0o755);
  const env = Object.fromEntries([['PATH', '/usr/bin:/bin'], ['HOME', directory],
    ...CLAUDE_CODE_PROBE_STRIPPED_VARIABLES.map((name) => [name, `Bearer FAKE-${name}-credential-0000`])]);
  const { instance } = await openTestInstance(t, [], { env, pathToClaudeCodeExecutable: claude });
  await instance.checkReadiness();
  const names = new Set((await readFile(join(directory, 'names.txt'), 'utf8')).split('\n'));
  assert.deepEqual(CLAUDE_CODE_PROBE_STRIPPED_VARIABLES.filter((name) => names.has(name)), []);
});

test('an ambient variable is replaced at the literal rule\'s 8-character floor, so LocalStack\'s test keys stay ordinary text', { timeout: 60_000 }, async (t) => {
  const published = async (env: Record<string, string>, sentence: string) => {
    const { instance, directory } = await openTestInstance(t, [echoing(sentence)], {
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!, ...env } });
    const { session } = await openTestSession(instance, directory);
    const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
    await session.close({ reason: 'shutdown' });
    return JSON.stringify(turn.outputs);
  };
  assert.ok((await published({ AWS_SECRET_ACCESS_KEY: 'test', AWS_SESSION_TOKEN: 'test' }, 'a test run')).includes('upstream said a test run here'));
  assert.ok((await published({ GITHUB_TOKEN: 'ghp_FAKE0000', AZURE_PASSWORD: 'FAKE-8cq' }, 'ghp_FAKE0000 and FAKE-8cq'))
    .includes('upstream said [REDACTED] and [REDACTED] here'));
});

for (const name of CLAUDE_CODE_SIGN_IN_VARIABLES) {
  for (const explicit of [false, true]) {
    test(`an inherited ${name}${explicit ? ' beside an explicit key' : ''} is replaced in Claude's output`, async (t) => {
      const value = `FAKE-${name.toLowerCase()}-credential-value-0000`;
      const { instance, directory } = await openTestInstance(t, [echoing(value)], {
        env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!, [name]: value },
        ...(explicit ? { credentials: { apiKey: 'sk-ant-api03-FAKE-explicit-key-0000' } } : {}),
      });
      const { session } = await openTestSession(instance, directory);
      const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
      const published = JSON.stringify(turn.outputs);
      assert.ok(!published.includes(value), `${name} reached the public output`);
      assert.ok(published.includes('upstream said [REDACTED] here'));
    });
  }
}

test('header secrets fail closed: scheme tokens, credential terms and uncategorized names are secrets, each at credential length', () => {
  const cases: readonly (readonly [string, string, string | readonly string[] | undefined])[] = [
    // A credential term or an auth scheme marks an inferred secret, at credential length (8 characters).
    ['x-goog-api-key', 'FAKE-goog-0000', 'FAKE-goog-0000'], ['PRIVATE-TOKEN', 'glpat-FAKE', 'glpat-FAKE'], ['Authorization', 'Bearer abcdefgh', ['abcdefgh', 'Bearer abcdefgh']],
    ['X-Region', 'Token shorter1', undefined], ['X-Project-Signature', 'sig-1234', 'sig-1234'], ['X-Api-Version-Key', 'v2-abcde', 'v2-abcde'],
    // A credential term always outweighs a category term.
    ['X-Project-Passphrase', 'pp-12345', 'pp-12345'], ['x-project-pwd', 'pw-12345', 'pw-12345'], ['X-Project-Cred', 'cr-12345', 'cr-12345'],
    ['X-Account-Cookie', 'ck-12345', 'ck-12345'], ['X-Org-Passwd', 'p1-23456', 'p1-23456'], ['X-Trace-Auth', 'a1-23456', 'a1-23456'],
    ['X-Project-Jwt', 'j1-23456', 'j1-23456'], ['X-Region-Bearer', 'b1-23456', 'b1-23456'], ['Sentry-Dsn', 'd1-23456', 'd1-23456'],
    // Inferred from a name or a scheme, a short value is never a secret: terms inside longer words, short tokens, flags.
    ['X-Bypass-Cache', '1', undefined], ['X-Compass-Mode', 'on', undefined], ['X-Credit-Tier', 'gold', undefined],
    ['x-goog-api-key', 'abc', undefined], ['Authorization', 'Bearer abc', 'Bearer abc'], ['Authorization', 'Bearer', undefined],
    // No term either way: a secret only at credential length.
    ['X-Team', 'platform', 'platform'], ['anthropic-beta', 'tools-2025', 'tools-2025'], ['X-Flag', 'enabled', undefined],
    ['X-Example-Features', '1', undefined], ['X-Example-Features', 'on', undefined],
    // A category term anywhere in the name, separators ignored.
    ['x-region', 'us-east-1', undefined], ['X-Project-Id', 'notes-project-1', undefined], ['OpenAI-Organization', 'org-12345678', undefined],
    ['anthropic-version', '2023-06-01', undefined], ['api-version', 'v2', undefined], ['x-datadog-trace-id', '1234567', undefined],
    ['Content-Type', 'application/json', undefined], ['User-Agent', 'claude-cli/2.1.328', undefined], ['traceparent', '00-abc-def-01', undefined],
    ['X-Request-Id', 'req-12345678', undefined], ['X-Org-Id', 'org-abcdefgh', undefined], ['X-Account', 'acme-corporation', undefined],
    // HTTP's credentials grammar: in `Authorization` and `Proxy-Authorization` a genuine scheme's word or one shorter than 8 is the scheme,
    // so the token after it is protected alone, at credential length as any scheme token is. A longer first word is no scheme: the header
    // is protected whole, and the word and what follows it each alone (OpenCode's review 33 B).
    ['Authorization', 'Bot FAKE-discord-0000', ['FAKE-discord-0000', 'Bot FAKE-discord-0000']],
    ['authorization', 'SharedKey acct:FAKE-sig-0000', ['SharedKey acct:FAKE-sig-0000', 'SharedKey', 'acct:FAKE-sig-0000']],
    ['Proxy-Authorization', 'GenieKey FAKE-genie-0000', ['GenieKey FAKE-genie-0000', 'GenieKey', 'FAKE-genie-0000']], ['Authorization', 'Bot abc', undefined],
    ['Authorization', 'FAKE-bare-token-0000', 'FAKE-bare-token-0000'],
    // Under a credential-term name any genuine scheme, in any case, teaches its token at the floor; any other word is no scheme there.
    ['x-api-key', 'digest FAKE-digest-0000-0000', ['FAKE-digest-0000-0000', 'digest FAKE-digest-0000-0000']],
    ['X-Auth-Token', 'NEGOTIATE FAKE-negotiate-01', ['FAKE-negotiate-01', 'NEGOTIATE FAKE-negotiate-01']],
    // The whole value stays protected beside the token: a password that begins with a scheme's word keeps that word hidden too.
    ['DB_PASSWORD', 'mutual octopus-river', ['octopus-river', 'mutual octopus-river']],
    // A location's name holds a credential term but teaches no scheme; a genuine scheme's name alone is public, whatever names it.
    ['X-Key-File', 'digest FAKE-located-value-0000', undefined], ['X-Auth-Mode', 'Negotiate', undefined],
    ['X-Api-Key', 'Bot FAKE-discord-0000', 'Bot FAKE-discord-0000'],
    // Under any other name only a scheme as registered teaches a token, and only one of 16 characters or more.
    ['X-Region', 'ApiKey FAKE-apikey-0000000000', 'FAKE-apikey-0000000000'], ['X-Region', 'DPoP FAKE-dpop-0000-000000', 'FAKE-dpop-0000-000000'],
    ['X-Region', 'Digest FAKE-digest-0000000000', undefined], ['X-Region', 'bearer FAKE-lowercase-000000', undefined],
    ['X-Region', 'Bearer FAKE-short-01', undefined],
  ];
  for (const [name, value, secret] of cases) {
    assert.deepEqual(claudeCodeHeaderSecrets(name, value).map(claudeCodeLearnedText), secret === undefined ? [] : typeof secret === 'string' ? [secret] : secret, `${name}: ${value}`);
  }
  // Claude Code expands `${VAR}` and `${VAR:-default}` in an MCP server's headers from its own environment, and nowhere else here;
  // a literal header under a credential-term name (`PRIVATE-TOKEN`) is a secret too.
  const harness = { MS011_TOKEN: 'tok-mcp-0000', MS011_REGION: 'us-east-1', MS011_FLAG: 'on', MS011_PART: 'part-secret-00', MS011_HOST: 'internal-host-0000',
    MS011_SIG: 'sig-part-0000', MS011_SCHEME: 'SharedKey ', MS011_KEY_ID: 'keyid-fake-0000', MS011_KEY_SECRET: 'keysecret-fake-0000' };
  const mcp = claudeCodeCredentialValues({ environments: { harness, probe: {}, inheritedCredentials: [] }, credentials: 'harness-login',
    mcpServers: { remote: { type: 'http', url: 'https://${MS011_HOST}/mcp', headers: {
      Authorization: 'Bearer ${MS011_TOKEN}', 'X-Region': '${MS011_REGION}', 'X-Feature': '${MS011_FLAG}', 'x-api-key': 'k-${MS011_PART}',
      'X-Other-Key': '${MS011_UNSET:-fallback-0000}', 'PRIVATE-TOKEN': 'glpat-FAKE', 'Proxy-Authorization': '${MS011_SCHEME} acct:${MS011_SIG}' } },
      signed: { type: 'http', url: 'https://signed.example.invalid/mcp', headers: { Authorization: '${MS011_KEY_ID} ${MS011_KEY_SECRET}' } } } });
  // Whichever branch learns a scheme's token, the header's whole value and the variable that filled part of the token are protected as well.
  // A first word of 8 or more that is no genuine scheme (`SharedKey`, a key id) is none: the whole value, the word, what follows it and
  // the variable that put the word there are each protected (OpenCode's review 33 B).
  assert.deepEqual(mcp.map(claudeCodeLearnedText), ['tok-mcp-0000', 'Bearer tok-mcp-0000', 'k-part-secret-00', 'part-secret-00', 'fallback-0000', 'glpat-FAKE',
    'SharedKey  acct:sig-part-0000', 'SharedKey', 'acct:sig-part-0000', 'SharedKey ', 'sig-part-0000', 'keyid-fake-0000 keysecret-fake-0000',
    'keyid-fake-0000', 'keysecret-fake-0000']);
  // A templated credential-named entry's whole expanded value is a secret whether or not a scheme matched, a short filling included.
  const templated = (servers: Record<string, unknown>) => claudeCodeCredentialValues({ environments: { harness: { MS011_X: 'x1', MS011_SHORT: 'abcdefg',
    MS011_TYPE: 'negotiate', MS011_TOK: 'tok-negotiate-0000' },
    probe: {}, inheritedCredentials: [] }, credentials: 'harness-login', mcpServers: servers as never }).map(claudeCodeLearnedText);
  assert.deepEqual(templated({ db: { type: 'stdio', command: 'db-tool', args: [], env: { DB_PASSWORD: 'hunter2-${MS011_X}' } } }), ['hunter2-x1']);
  assert.deepEqual(templated({ bot: { type: 'http', url: 'https://bot.example.invalid/mcp',
    headers: { Authorization: 'Bot ${MS011_SHORT}', 'X-Db-Password': 'hunter2-${MS011_X}' } } }), ['Bot abcdefg', 'hunter2-x1']);
  // A genuine scheme's name alone is public: never learned, whatever names it, so a credential-named TOKEN_TYPE masks nothing.
  assert.deepEqual(templated({ typed: { type: 'stdio', command: 'typed-tool', args: [], env: { TOKEN_TYPE: '${MS011_TYPE}' } },
    signed: { type: 'http', url: 'https://typed.example.invalid/mcp', headers: { Authorization: '${MS011_TYPE} ${MS011_TOK}' } } }),
  ['tok-negotiate-0000', 'negotiate tok-negotiate-0000']);
  // Literal text: under any other name only a registered scheme's long token is a secret, so a title stays ordinary; under a credential
  // name an env entry's token after a genuine scheme is protected beside the whole value.
  assert.deepEqual([claudeCodeEntrySecrets('headers', 'X-Title', 'Digest summarizer-for-release-notes', []),
    claudeCodeEntrySecrets('headers', 'X-Title', 'Bearer FAKE-literal-bearer-0000', []), claudeCodeEntrySecrets('env', 'SERVICE_TOKEN', 'Bearer FAKE-env-bearer-0000', [])].map((entries) => entries.map(claudeCodeLearnedText)),
    [[], ['FAKE-literal-bearer-0000'], ['Bearer FAKE-env-bearer-0000', 'FAKE-env-bearer-0000']]);
  assert.deepEqual(claudeCodeEntrySecrets('env', 'AUTH_TYPE', 'negotiate', []), [], 'a literal scheme name masks nothing');
  // Expanded from a variable too; a header named for a location (`-File`) is configuration; a value Claude marks sensitive is learned
  // at any length unless it is exactly a scheme's name.
  assert.deepEqual(claudeCodeCredentialValues({ environments: { harness: { MS011_MODE: 'Negotiate' }, probe: {}, inheritedCredentials: [] },
    credentials: 'harness-login', mcpServers: { m: { type: 'stdio', command: 'mode-tool', args: [], env: { AUTH_MODE: '${MS011_MODE}' } } } as never }), []);
  assert.deepEqual([claudeCodeEntrySecrets('headers', 'X-Key-File', '/keys/service.pem', []),
    claudeCodeEntrySecrets('env', 'PLUGIN_OPT', 'Negotiate', [{ name: 'opt', value: 'Negotiate', sensitive: true }]),
    claudeCodeEntrySecrets('env', 'PLUGIN_OPT', 'abc', [{ name: 'opt', value: 'abc', sensitive: true }])], [[], [], ['abc']]);
});

test('reference syntax a header map or the application\'s server leaves as written is no secret; its default, a query key and a password are', () => {
  // Claude sends ANTHROPIC_CUSTOM_HEADERS as written, and leaves an unset `${NAME}` in a server's headers as written.
  const harness = { ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer ${GITHUB_TOKEN}\nX-Api-Key: ${HEADER_KEY:-fake-map-default-01}\nX-Short-Key: ${SHORT_KEY:-none}',
    MS011_PLAIN: 'fake-app-filled-01' };
  const values = claudeCodeCredentialValues({ environments: { harness, probe: {}, inheritedCredentials: [] }, credentials: 'harness-login',
    mcpServers: { remote: { type: 'http', url: 'https://agent:p%40ss-app-fake-01@app.example.invalid/mcp?api_key=${MS011_PLAIN}&region=eu',
      headers: { Authorization: 'Bearer ${MS011_UNSET}', 'X-Api-Key': '${MS011_UNSET_KEY:-fake-app-default-01}', 'X-Other-Key': '${MS011_SHORT:-none}' } } } });
  // The password also in the Basic token Claude sends for the userinfo (`agent:p@ss-app-fake-01`).
  assert.deepEqual([...values].sort(), ['fake-map-default-01', 'fake-app-default-01', 'p%40ss-app-fake-01', 'p@ss-app-fake-01',
    'YWdlbnQ6cEBzcy1hcHAtZmFrZS0wMQ==', 'fake-app-filled-01'].sort());
});

