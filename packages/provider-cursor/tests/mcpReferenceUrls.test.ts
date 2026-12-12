// ------------------------------------------------------------------------------------------------
//                mcpReferenceUrls.test.ts - MCP URL credentials, location names and nested references
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { unset, sources, url, header, env, configurationFixture, published, v } from './support/mcpReferenceFixture.js';

for (const source of sources) test(`a ${source} MCP URL query scheme accepts plus and percent-encoded spaces`, async (t) => {
  const { workspace, configure } = await configurationFixture(t, source);
  const token = 'fixture/url-query-0000';
  const encoded = 'fixture%2Furl-query-0000';
  const spelling = String.raw`fixture\u00252Furl-query-0000`;
  for (const separator of ['+', '%20']) {
    const serverUrl = url + '?sig=Signature' + separator + encoded;
    const options = await configure({ url: serverUrl }, (config) => JSON.stringify(config).replace(encoded, spelling));
    const forms = [token, encoded, ...(source === 'inline' ? [] : [spelling])];
    const prefix = 'Use Signature here. ';
    const note = prefix + serverUrl + ' and ' + forms.join(', ') + ' today.';
    assert.equal(await published(note, workspace, options), prefix + url +
      '?sig=[REDACTED] and ' + forms.map(() => '[REDACTED]').join(', ') + ' today.');
    for (const [word, rawToken] of [
      ['Signature ', token], ['Signature' + separator, encoded],
      ...(source === 'inline' ? [] : [['Signature' + separator, spelling]] as const),
    ] as const) {
      const publicPrefix = 'Use ' + word;
      const half = Math.ceil(rawToken.length / 2);
      assert.equal(await published(publicPrefix, workspace, options), publicPrefix);
      assert.equal(await published(publicPrefix + rawToken.slice(0, half - 1), workspace, options),
        publicPrefix + rawToken.slice(0, half - 1));
      assert.equal(await published(publicPrefix + rawToken.slice(0, half), workspace, options), 'Use [REDACTED]');
    }
  }
});

for (const source of sources) if (source !== 'inline') test(`a ${source} substituted query scheme counts only its token`, async (t) => {
  const { workspace, configure } = await configurationFixture(t, source);
  const variable = 'MS010_QUERY_SCHEME_TOKEN';
  const previous = process.env[variable];
  t.after(() => { if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous; });
  for (const separator of ['+', '%20']) {
    const token = 'fixture%2Furl-query-0000';
    const configuredValue = 'Signature' + separator + token;
    process.env[variable] = configuredValue;
    for (const entry of ['${' + variable + '}', '${MS010_MATRIX_UNSET_TOKEN:-' + configuredValue + '}']) {
      const options = await configure({ url: url + '?sig=' + entry });
      const prefix = 'Use Signature' + separator + token.slice(0, Math.ceil(token.length / 2) - 1);
      assert.equal(await published(prefix, workspace, options), prefix);
      assert.equal(await published('Use Signature in prose and ' + token + ' today.', workspace, options),
        'Use Signature in prose and [REDACTED] today.');
    }
  }
});

for (const source of sources) test(`an invalid ${source} MCP URL supplies neither a password nor a query credential`, async (t) => {
  const { workspace, configure } = await configurationFixture(t, source);
  const valid = 'https://fixture:inventory@example.invalid/mcp?sig=Signature+daily-fixture-value';
  const invalid = valid.replace('/mcp', ' /mcp');
  const text = 'Daily inventory. Keep daily-fixture-value in this example.';
  assert.equal(await published(text, workspace, await configure({ url: invalid })), text);
  assert.equal(await published(text, workspace, await configure({ url: valid })),
    'Daily [REDACTED]. Keep [REDACTED] in this example.');
});

for (const source of sources) test(`a ${source} MCP URL form-decodes malformed and valid escapes together`, async (t) => {
  const { workspace, configure } = await configurationFixture(t, source);
  const encoded = 'test-value-0000%+tail%2Fpart';
  const decoded = 'test-value-0000% tail/part';
  const written = String.raw`test-value-0000\u0025+tail%2Fpart`;
  const options = await configure({ url: url + '?token=' + encoded },
    (config) => JSON.stringify(config).replace(encoded, written));
  const forms = [decoded, encoded, ...(source === 'inline' ? [] : [written])];
  assert.equal(await published('Show ' + forms.join(', ') + ' today.', workspace, options),
    'Show ' + forms.map(() => '[REDACTED]').join(', ') + ' today.');
});

for (const source of sources) test(`a ${source} MCP configuration keeps location filenames visible`, async (t) => {
  const { workspace, configure } = await configurationFixture(t, source);
  const filename = 'fixture-ca-bundle.pem';
  const text = 'Read ' + filename + ' today.';
  for (const name of ['X-Key-File', 'X-Token-Path', 'X-Secret-Dir']) {
    const options = await configure(header(name, filename));
    assert.equal(await published(text, workspace, options), text);
    assert.equal(await published(text, workspace, await configure(env(name, filename))), text);
  }
});

for (const source of sources) test(`a ${source} nested MCP reference contributes no characters to the credential floor`, async (t) => {
  const { workspace, configure } = await configurationFixture(t, source);
  const nested = '${' + unset + ':-' + v + '}';
  const percent = (text: string) => [...text].map((character) => '%' + character.codePointAt(0)!.toString(16)).join('');
  for (const [left, right, masked] of [['ab', 'cde', false], ['abcd', 'efgh', true]] as const) {
    for (const template of [v, nested]) {
      const effective = left + (source === 'inline' ? template : v) + right;
      const prefix = 'Use ';
      for (const server of [header('X-Auth-Mode', left + template + right),
        { url: url + '?token=' + percent(left) + template + percent(right) }]) {
        const options = await configure(server);
        assert.equal(await published(prefix + effective + ' today.', workspace, options),
          prefix + (masked ? '[REDACTED]' : effective) + ' today.');
      }
    }
  }
});
