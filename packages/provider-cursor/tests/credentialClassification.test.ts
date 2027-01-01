// ------------------------------------------------------------------------------------------------
//                credentialClassification.test.ts - Targeted item 6 and D56 rows through Cursor's public driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { labelCaseText, logCell } from './support/caseLog.js';
import { base, checks, clientInfo, commands, configuredAuth, env, fixture, header, headerReading, headerSetCases, installedText,
  paddedHeader, rawRoutes, readsPrefixedKey, sources, unicodeWritten, unlockedPem } from './support/credentialMatrix.js';
import { item6Json as encodeJson, item6FormEncode as encodeForm, item6OpaqueClaims as opaqueClaims } from './support/item6Oracle.js';
import { holdReads } from './support/mcpFixtures.js';
import { authDataDir, authStore } from './support/mcpAuthStore.js';

test('short raw scheme tokens keep the public scheme word visible', async (t) => {
  for (const route of ['api-key', 'environment', 'oauth-store', 'project'] as const) await t.test(route, async (row) => {
    const fx = await fixture(row);
    const text = 'Show Signature';
    const value = 'Signature 7xy';
    assert.equal(await installedText(row, text, async (workspace) => {
      if (route !== 'project') return fx.raw(route, value);
      process.env.ITEM6_FIXTURE_TOKEN = value;
      return fx.configure('project', header('Authorization', '${ITEM6_FIXTURE_TOKEN}'), undefined, workspace);
    }), text);
  });
});

test('ASCII names and scheme words exclude lookalikes', async (t) => {
  for (const source of sources) await t.test(source, async (row) => {
    const fx = await fixture(row);
    const text = '7x and inventory are ordinary labels.';
    for (const server of [env('X-Api-Key', 'ſignature 7xy'), env('X-ToKen', 'inventory'), header('X-ſecret', 'inventory')]) {
      assert.equal(await installedText(row, text, (workspace) => fx.configure(source, server, undefined, workspace)), text);
    }
  });
});

test('query and password spellings mask a Unicode-padded short token', async (t) => {
  for (const source of sources) await t.test(source, async (row) => {
    const fx = await fixture(row);
    const written = '%C2%A0Signature%207%2Fxy%EF%BB%BF';
    const text = 'Show ' + written + ' today.';
    for (const url of [base + '?sig=' + written, 'http://test:' + written + '@127.0.0.1:1/mcp']) {
      assert.equal(await installedText(row, text, (workspace) => fx.configure(source, { url }, undefined, workspace)),
        'Show [REDACTED] today.');
    }
    const literal = '\u00a0Signature%207%2Fxy\ufeff';
    for (const url of [base + '?sig=' + literal, 'http://test:' + literal + '@127.0.0.1:1/mcp']) {
      assert.equal(await installedText(row, text, (workspace) => fx.configure(source, { url }, undefined, workspace)),
        'Show [REDACTED] today.');
    }
  });
});

test('a client_secret_basic spelling counts only the secret token', async (t) => {
  await fixture(t);
  const id = 'fixture-id';
  const prefix = 'Signature ';
  const token = '7xy';
  await authStore(t, authDataDir(), 'item-6-basic',
    JSON.stringify({ relay: { clientInfo: { client_id: id, client_secret: prefix + token, redirect_uris: [base] } } }));
  const scheme = btoa(id + ':' + prefix);
  const encoded = btoa(id + ':' + prefix + token);
  assert.equal(await installedText(t, 'Show ' + scheme, async () => ({})), 'Show ' + scheme);
  assert.equal(await installedText(t, 'Show ' + encoded, async () => ({})), 'Show [REDACTED]');
});

for (const store of ['mcp-auth.json', 'mcp-inline-auth.json']) {
  test('Basic uses the exact stored pair in ' + store, async (t) => {
    await fixture(t);
    for (const secret of [' '.repeat(7) + 'q', '\u200b'.repeat(7) + 'q']) {
      const clientInfo = { client_id: 'A', client_secret: secret, redirect_uris: ['http://127.0.0.1/callback'],
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_basic' };
      await authStore(t, authDataDir(), 'item-6-exact-basic', JSON.stringify({ relay: { clientInfo } }), store);
      const basic = secret.startsWith(' ') ? ' Actual <' + btoa('A:' + secret) + '>.' : '';
      assert.equal(await installedText(t, 'Catalog entry QTpx. Reading <q>.' + basic, async () => ({})),
        'Catalog entry QTpx. Reading <[REDACTED]>.' + (basic ? ' Actual <[REDACTED]>.' : ''));
    }
  });

  test('the refresh form keeps ordinary separators in ' + store, async (t) => {
    await fixture(t);
    const inner = '\u00a0inventory\u00a0';
    const refresh = ' ' + inner + ' ';
    const tokens = { access_token: 'test-value-0000-access', token_type: 'Bearer', refresh_token: refresh };
    await authStore(t, authDataDir(), 'item-6-exact-refresh', JSON.stringify({ relay: { tokens } }), store);
    const input = 'Raw <' + inner + '>. Encoded <' + encodeForm(inner) + '>. Exact <' + encodeForm(refresh) + '>.';
    assert.equal(await installedText(t, input, async () => ({})),
      'Raw <\u00a0[REDACTED]\u00a0>. Encoded <%C2%A0[REDACTED]%C2%A0>. Exact <[REDACTED]>.');
  });
}

for (const { label, headers, sent } of headerSetCases) test('HTTP header wire spelling with ' + label, async (t) => {
  const fx = await fixture(t);
  const input = 'Label <' + headerReading + '>.';
  assert.equal(await installedText(t, input, (workspace) => fx.configure('project', { url: base, headers }, undefined, workspace)),
    sent ? 'Label <[REDACTED]>.' : 'Label <\u00a0[REDACTED]\u00a0>.');
});

test('an authored JSON spelling contributes only the written characters', async (t) => {
  const fx = await fixture(t);
  const value = 'inventory';
  const authored = unicodeWritten(value);
  const ordinary = 'Literal example <' + encodeJson(authored) + '>.';
  assert.equal(await installedText(t, 'Actual <' + authored + '>. ' + ordinary, (workspace) =>
    fx.configure('project', env('FIXTURE_TOKEN', value), (file) => file.replace(value, authored), workspace)),
  'Actual <[REDACTED]>. ' + ordinary);
});

test('configured OAuth protects the negotiated Basic and form body spellings', async (t) => {
  const fx = await fixture(t);
  const id = 'fixture-client';
  const secret = ' test-value-0000/+ ';
  const basic = btoa(id + ':' + secret);
  const input = 'Basic <' + basic + '>. Form <' + encodeForm(secret) + '>.';
  assert.equal(await installedText(t, input, (workspace) =>
    fx.configure('project', configuredAuth('  ' + id + ' ', secret), undefined, workspace)),
  'Basic <[REDACTED]>. Form <[REDACTED]>.');
});

test('a rejected client record keeps its raw secret and contributes no OAuth wire spelling', async (t) => {
  await fixture(t);
  const id = 'fixture-client';
  const secret = 'test-value-0000/+';
  const label = 'Catalog <' + btoa(id + ':' + secret) + '> and <' + encodeForm(secret) + '>.';
  const rejected = { ...clientInfo(id, secret), redirect_uris: 17 };
  await authStore(t, authDataDir(), 'item-6-rejected', JSON.stringify({ relay: { clientInfo: rejected } }));
  assert.equal(await installedText(t, label + ' Raw <' + secret + '>.', async () => ({})),
    label + ' Raw <[REDACTED]>.');
});

// A file or inline server with a command runs over stdio; a plugin server with a URL runs over HTTP.
test('a server with a command and a URL teaches only from the transport Cursor gives it', async (t) => {
  for (const source of sources) await t.test(source, async (row) => {
    const fx = await fixture(row);
    const secret = 'test-value-0000/+';
    const server = { command: 'fixture-only', ...configuredAuth('fixture-client', secret), headers: { 'X-Fixture-Token': paddedHeader } };
    const input = 'Label <' + headerReading + '>. Basic <' + btoa('fixture-client:' + secret) + '>. Raw <' + secret + '>.';
    const http = source === 'plugin' || source === 'marketplace';
    assert.equal(await installedText(row, input, (workspace) => fx.configure(source, server, undefined, workspace)),
      http ? 'Label <[REDACTED]>. Basic <[REDACTED]>. Raw <[REDACTED]>.' : input);
  });
});

test('the worker PEM includes its final LF in whole echoes and at D56 cuts', async (t) => {
  const { exact, options } = unlockedPem();
  const withoutLF = exact.slice(0, -1);
  const beforeHalf = withoutLF.length / 2;
  assert(exact.endsWith('\n') && Number.isInteger(beforeHalf));
  for (const [label, input, expected] of [
    ['exact export', 'Echo <' + exact + '>.', 'Echo <[REDACTED]>.'],
    ['whole reading', 'Echo <' + withoutLF + '>.', 'Echo <[REDACTED]>.'],
    ['below half', 'Cut <' + exact.slice(0, beforeHalf), 'Cut <' + exact.slice(0, beforeHalf)],
    ['at half', 'Cut <' + exact.slice(0, beforeHalf + 1), 'Cut <[REDACTED]'],
  ] as const) await t.test(label, async (row) => {
    assert(await installedText(row, input, async () => options) === expected, 'unexpected publication at the PEM boundary');
  });
});

test('a timed-out file read cannot pass a differential comparison', { timeout: 6_000 }, async (t) => {
  const fx = await fixture(t);
  const options = await fx.configure('project', header('Authorization', 'Bearer test-value-0000'));
  const file = join(fx.workspace, '.cursor', 'mcp.json');
  const reads = holdReads(t, file, file);
  try {
    await assert.rejects(commands(['Ordinary command.'], fx, options), /credential discovery deadline/u);
    assert(reads.scans.some(({ signal }) => signal?.aborted));
  } finally { reads.release(); }
});

test('a retained final line terminator and its omitted spelling are both protected', async (t) => {
  const token = 'test-value-0000-fake/token';
  const diverging = 'Use test-value-0000-fake/tokem today.';
  const probesFor = (spellings: readonly string[]) => spellings.map((spelling) => 'Use ' + spelling + ' today.').concat(diverging);
  const masked = (spellings: readonly string[]) => spellings.map(() => 'Use [REDACTED] today.').concat(diverging);
  for (const source of sources) await t.test(source, async (row) => {
    const fx = await fixture(row);
    for (const ending of ['\n', '\r\n', '\r']) {
      const value = token + ending;
      const auth = { CLIENT_ID: 'fixture-client', CLIENT_SECRET: value };
      const cases = [
        { server: env('API_TOKEN', value), spellings: [value, token] },
        { server: { url: base, auth }, spellings: [value, token, encodeJson(value)] },
        { server: { url: base + '?sig=' + encodeForm(value) }, spellings: [value, token, encodeForm(value)] },
        { server: { url: 'http://test:' + encodeURIComponent(value) + '@127.0.0.1:1/mcp' },
          spellings: [value, token, encodeURIComponent(value)] },
      ];
      if (source !== 'inline') {
        process.env.ITEM6_FIXTURE_TOKEN = value;
        cases.push({ server: { command: 'fixture-only', args: ['${ITEM6_FIXTURE_TOKEN}'] }, spellings: [value, token] });
      }
      for (const { server, spellings } of cases) {
        const options = await fx.configure(source, server);
        assert.deepEqual(await commands(probesFor(spellings), fx, options), masked(spellings));
      }
    }
  });
  for (const route of rawRoutes) {
    if (route === 'declared' || route === 'inference-jwt' || (route === 'prefixed-environment' && !readsPrefixedKey)) {
      logCell(t, { kind: 'subtest', name: route }, true);
      continue;
    }
    await t.test(route, async (row) => {
      const fx = await fixture(row);
      for (const ending of ['\n', '\r\n', '\r']) {
        // Keep the preceding tab when exactly one final terminator is omitted.
        const line = token + '\t';
        const value = line + ending;
        const options = await fx.raw(route, value);
        const spellings = [value, line];
        if (route === 'oauth-store' || route === 'inline-oauth-store') spellings.push(encodeForm(value));
        assert.deepEqual(await commands(probesFor(spellings), fx, options, route === 'login' ? value : undefined), masked(spellings));
      }
    });
  }
});

test('credential readings through the installed SDK', async (t) => {
  const cases = [
    { name: 'padded public scheme', value: ' Negotiate ', input: 'Please Negotiate now.', output: 'Please Negotiate now.' },
    { name: 'padded public scheme as API key', value: ' Negotiate ', input: 'Please Negotiate now.', output: 'Please Negotiate now.', apiKey: true },
    { name: 'spaces only', value: ' '.repeat(8), input: 'Use <        > today.', output: 'Use <        > today.' },
    { name: 'spaces and BOM only', value: '    \ufeff   ', input: 'Use <    \ufeff   > today.', output: 'Use <    \ufeff   > today.' },
    { name: 'spaces and format characters only', value: '    \u200b   ', input: 'Use <    \u200b   > today.',
      output: 'Use <    \u200b   > today.', apiKey: true },
    ...[['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']].map(([name, ending]) => ({
      name: 'seven-character token plus ' + name, value: 'test-07' + ending,
      input: 'Use <test-07' + ending + '> and <test-07> today.', output: 'Use <[REDACTED]> and <[REDACTED]> today.',
    })),
    { name: 'trimmed half-length', value: 'test-00000          ', input: 'Use test-', output: 'Use test-' },
    { name: 'exact half-length', value: 'test-00000          ', input: 'Use test-00000 ', output: 'Use [REDACTED]' },
    { name: 'whole padded and trimmed values', value: '  test-value-0000  ',
      input: 'Use <  test-value-0000  > and <test-value-0000> today.', output: 'Use <[REDACTED]> and <[REDACTED]> today.' },
  ];
  for (const { name, value, input, output, apiKey } of cases) await t.test(name, async (row) => {
    const fx = await fixture(row);
    const server = env('FIXTURE_TOKEN', value);
    assert.equal(await installedText(row, input, () => apiKey ? fx.raw('api-key', value) : fx.configure('inline', server)), output);
  });
});

test('whole declared files include their final line terminator through the installed SDK', async (t) => {
  const fx = await fixture(t);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = String(privateKey.export({ type: 'pkcs8', format: 'pem' })).trimEnd();
  labelCaseText(pem, 'declared pem');
  for (const [name, body] of [['token', 'test-value-0000'], ['PEM', pem]] as const) {
    for (const [kind, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']] as const) {
      await t.test(name + ' with final ' + kind, async (row) => {
        const path = join(fx.workspace, 'fixture-' + name);
        await writeFile(path, body + ending);
        const declared = await readFile(path, 'utf8');
        assert.equal(await installedText(row, '<' + declared + '>', () => fx.raw('declared', declared)), '<[REDACTED]>');
      });
    }
  }
});

test('a differential comparison can wait past the one-second production budget', { timeout: 6_000 }, async (t) => {
  const fx = await fixture(t);
  const token = 'test-value-0000';
  const sample = { word: '', padding: '', separator: '', token };
  const options = await fx.configure('project', header('X-Fixture-Token', token));
  const reads = holdReads(t, join(fx.workspace, '.cursor', 'mcp.json'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { check, finish } = checks(t, fx);
  const comparison = check('delayed project read', sample, opaqueClaims(token, 8, 'native'), options);
  try {
    const [read] = reads.scans;
    assert(read);
    await Promise.race([read.entered.promise, comparison]);
    assert(read.signal);
    t.mock.timers.tick(1_001);
    assert.equal(read.signal.aborted, false);
  } finally {
    reads.release();
    await comparison;
  }
  finish();
});
