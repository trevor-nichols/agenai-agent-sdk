// ------------------------------------------------------------------------------------------------
//                authorizationSchemes.test.ts - The scheme word of an Authorization header, at every header source (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude Code sends each of these headers as written, after filling what it fills (an MCP server's headers, an HTTP hook's headers with
// its allowed variables), and reads no scheme in any: the scheme word decides only what the provider protects. Under `Authorization`
// or `Proxy-Authorization` a first word is a scheme only when it is a genuine scheme's name or shorter than the credential floor of 8;
// reference syntax after such a scheme, sent as written, learns nothing. Any longer first word is no scheme prefix (D56): the header
// is protected whole, and the word is learned on its own (OpenCode's review 33 B). Fake values only.

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeServerSecrets } from '../src/node/serverSecrets.js';
import { claudeCodeLearnedText, claudeCodeHeaderMapSecrets, claudeCodeOtelHeaderSecrets, claudeCodeStoredHeaderSecrets, claudeCodeVariableSecret } from '../src/node/credentialVariables.js';
import { claudeCodeHookSecrets } from '../src/node/expansionSites.js';
import { ambientTurn, writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';

const REF = 'fake-reference-value-0001';
const env = { REF };

interface Source { readonly name: string; readonly fills: boolean; readonly learn: (header: string, value: string) => readonly string[] }

const SOURCES: readonly Source[] = [
  { name: 'settings (an HTTP hook)', fills: true, learn: (header, value) => claudeCodeHookSecrets({ PostToolUse: [{ hooks: [{
    type: 'http', url: 'http://127.0.0.1:9/hook', headers: { [header]: value }, allowedEnvVars: ['REF'] }] }] }, env, undefined, false).map(claudeCodeLearnedText) },
  { name: '.mcp.json', fills: true, learn: (header, value) => claudeCodeServerSecrets(undefined,
    { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { [header]: value } }, env).map(claudeCodeLearnedText) },
  { name: 'a stored header', fills: false, learn: (header, value) => claudeCodeStoredHeaderSecrets(header, value).map(claudeCodeLearnedText) },
  { name: 'OTLP headers', fills: false, learn: (header, value) => claudeCodeOtelHeaderSecrets(`${header}=${encodeURIComponent(value)}`).map(claudeCodeLearnedText) },
  { name: 'ANTHROPIC_CUSTOM_HEADERS', fills: false, learn: (header, value) => claudeCodeHeaderMapSecrets(`${header}: ${value}`).map(claudeCodeLearnedText) },
];

const sent = (source: Source, value: string) => (source.fills ? value.replace('${REF}', REF) : value);

for (const source of SOURCES) {
  for (const header of ['Authorization', 'Proxy-Authorization']) {
    test(`${source.name}, ${header}: a genuine or short scheme before a reference is exempt as written; a long first word protects the header whole`, () => {
      for (const scheme of ['Bearer', 'Bot']) {
        const learned = source.learn(header, `${scheme} \${REF}`);
        if (source.fills) assert.ok(learned.includes(REF) && learned.includes(`${scheme} ${REF}`), `${scheme}: what Claude filled in is learned`);
        else assert.deepEqual(learned, [], `${scheme}: reference syntax after a scheme, sent as written, learns nothing`);
      }
      for (const word of ['SharedKey', 'fake-long-literal-0001', 'test-value-0000==']) {
        const value = `${word} \${REF}`;
        const learned = source.learn(header, value);
        assert.ok(learned.includes(sent(source, value)), `${value}: protected whole, as Claude sends it`);
        assert.ok(learned.includes(word), `${value}: the long first word is learned on its own`);
      }
    });
  }
}

// Codex's review 38 B: a value made only of references and whitespace learns nothing, and the floor counts only literal text, never a
// reference's spelling nor the whitespace beside it. Variables no source fills are left as written or empty, either way no literal.
for (const source of SOURCES) {
  for (const header of ['Authorization', 'Proxy-Authorization']) {
    test(`${source.name}, ${header}: references and whitespace alone learn nothing, and the floor never counts a reference's spelling`, () => {
      for (const value of ['${UNSET_A} ${UNSET_B}', '${UNSET_SCHEME} ${UNSET_TOKEN}', '  ${UNSET_A}   ${UNSET_B}  ', '${UNSET_A} abc']) {
        assert.deepEqual(source.learn(header, value), [], `${value}: no literal text at the floor`);
      }
      const value = '${UNSET_SCHEME} fake-literal-token-0001';
      const learned = source.learn(header, value);
      assert.ok(learned.includes('fake-literal-token-0001'), `${value}: the literal after a reference in the scheme's place is learned on its own`);
      assert.ok(!learned.includes('${UNSET_SCHEME}'), `${value}: a reference's spelling is never learned`);
    });
  }
}

test('a credential variable whose value is a reference learns its default alone, never the reference\'s spelling', () => {
  assert.equal(claudeCodeVariableSecret('API_TOKEN', '${UNSET_API_TOKEN:-fake-variable-default-01}'), 'fake-variable-default-01');
  assert.equal(claudeCodeVariableSecret('API_TOKEN', '${UNSET_A} ${UNSET_B}'), undefined);
  assert.equal(claudeCodeVariableSecret('API_TOKEN', '${UNSET_API_TOKEN:-short}'), undefined);
});

for (const source of SOURCES) {
  test(`${source.name} learns a raw first word before multiple tokens and preserves genuine scheme names`, () => {
    for (const header of ['Authorization', 'Proxy-Authorization']) {
      for (const scheme of ['Negotiate', 'Signature', 'AWS4-HMAC-SHA256']) {
        assert.deepEqual(source.learn(header, scheme), []);
        assert.ok(!source.learn(header, scheme + ' test-value-0000').includes(scheme));
      }
      for (const word of ['tv0000raw-first-0034', 'Api-Token']) {
        assert.ok(source.learn(header, word + ' tok-a tok-b').includes(word));
      }
    }
  });
}

test('OTLP protects each credential word in both wire and configured spellings', async (t) => {
  const words = ['test-value-0000/a', 'test-value-0001+b', 'test-value-0002=c'];
  const encoded = words.map(encodeURIComponent);
  const home = await temporaryDirectory(t);
  const output = await ambientTurn(t, 'values ' + [...encoded, ...words].join(' | ') + ' end', home,
    { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=' + encoded.join('%20') });
  assert.ok(output.text.includes('values ' + Array(6).fill('[REDACTED]').join(' | ') + ' end'));
});

test('OTLP sends a configured reference after Bot without masking its encoded or decoded spelling', async (t) => {
  const home = await temporaryDirectory(t);
  const token = '${OTLP_REF_NAME}';
  const decoded = 'Bot ' + token;
  const written = encodeURIComponent(decoded);
  const ordinary = [token, encodeURIComponent(token), decoded, written].join(' | ');
  const run = await ambientTurn(t, ordinary, home, { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=' + written });
  assert.ok(run.text.includes(JSON.stringify(ordinary)), run.text);
});

test('a public Authorization header preserves scheme-only letters and masks a run covering half its token', async (t) => {
  const home = await temporaryDirectory(t);
  const env = { ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Signature keyId=xx' };
  for (const [native, expected] of [['gnat landed.', 'gnat landed.'], ['ignature landed.', 'ignature landed.'],
    ['ure keyI landed.', '[REDACTED] landed.']] as const) {
    const run = await ambientTurn(t, native, home, env);
    assert.ok(run.text.includes(JSON.stringify(expected)), run.text);
  }
});

test('An Api-Token prefix teaches no independent word under a credential-named header', async (t) => {
  const home = await temporaryDirectory(t);
  const ordinary = 'The inventory meeting is today.';
  const run = await ambientTurn(t, ordinary, home, { ANTHROPIC_CUSTOM_HEADERS: 'X-Auth-Mode: Api-Token inventory' });
  assert.ok(run.text.includes(JSON.stringify(ordinary)), run.text);
});

test('Api-Token uses the token length for D56 at the 16-character boundary', async (t) => {
  const home = await temporaryDirectory(t);
  const run = await ambientTurn(t, 'Api-Token tes', home, { ANTHROPIC_CUSTOM_HEADERS: 'X-Auth-Mode: Api-Token test-value-0000x' });
  assert.ok(run.text.includes(JSON.stringify('Api-Token tes')), run.text);
});

test('Api-Token teaches a token of at least 16 characters under an ordinary header', async (t) => {
  const home = await temporaryDirectory(t);
  const ordinary = 'The release label is test-value-0000-extra today.';
  const run = await ambientTurn(t, ordinary, home, { ANTHROPIC_CUSTOM_HEADERS: 'X-Release-Version: Api-Token test-value-0000-extra' });
  assert.ok(run.text.includes(JSON.stringify('The release label is [REDACTED] today.')), run.text);
});

for (const [shape, template] of [
  ['two references', 'Negotiate ${TEST_VALUE_0000_A} ${TEST_VALUE_0000_B}'],
  ['a nested reference-only default', 'Negotiate ${TEST_VALUE_0000:-${A} ${B}}'],
] as const) {
  test(`settings env preserves a genuine scheme followed by ${shape}`, async (t) => {
    const home = await temporaryDirectory(t);
    const settings = { SERVICE_PASSWORD: template };
    await writeFiles(home, { '.claude/settings.json': { env: settings } });
    const ordinary = `The template is ${template} today.`;
    const run = await ambientTurn(t, ordinary, home, {}, settings);
    assert.ok(run.text.includes(JSON.stringify(ordinary)), run.text);
  });
}

for (const header of ['X-Note', 'Authorization']) {
  test(`the ${header} header and an identical declared credential keep the same D56 scheme boundary`, async (t) => {
    const home = await temporaryDirectory(t);
    const declared = 'Bearer abcdef';
    const options = {
      extraSecretValues: [declared],
      mcpServers: { example: { type: 'http' as const, url: 'http://127.0.0.1:9/mcp', headers: { [header]: declared } } },
    };
    const prefix = await ambientTurn(t, 'Bearer a', home, {}, {}, options);
    assert.ok(prefix.text.includes('"delta":"Bearer a"'), prefix.text);
    const whole = await ambientTurn(t, `Echo ${declared} here.`, home, {}, {}, options);
    assert.ok(whole.text.includes('Echo [REDACTED] here.'), whole.text);
  });
}

test('JSON escaping preserves the recorded scheme token bounds before a trailing tab', async (t) => {
  const home = await temporaryDirectory(t);
  const settings = { SERVICE_PASSWORD: 'Signature t\t' };
  await writeFiles(home, { '.claude/settings.json': { env: settings } });
  for (const [native, expected] of [
    ['\\t denotes a tab.', '\\t denotes a tab.'],
    ['Serialized Signature t\\t here.', 'Serialized [REDACTED] here.'],
  ] as const) {
    const run = await ambientTurn(t, native, home, {}, settings);
    assert.ok(run.text.includes(JSON.stringify(expected)), run.text);
  }
});
