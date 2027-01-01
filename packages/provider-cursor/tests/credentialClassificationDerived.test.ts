// ------------------------------------------------------------------------------------------------
//                credentialClassificationDerived.test.ts - Generated derived spellings follow their exact consumers
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { logCell } from './support/caseLog.js';
import { base, checks, clientInfo, commands, configuredAuth, env, fixture, header, headerReading, headerSetCases,
  paddedHeader, readsPrefixedKey, sources, unicodeWritten, unlockedPem } from './support/credentialMatrix.js';
import { item6Json as encodeJson, item6WrittenJson as exactJson, item6WriteFile as jsonFile, item6FormEncode as encodeForm,
  item6Readings as readings, item6OpaqueClaims as opaqueClaims, referenceItem6Field as expected } from './support/item6Oracle.js';
import { authDataDir, authStore } from './support/mcpAuthStore.js';

test('generated derived spellings follow their exact consumers', async (t) => {
  const fx = await fixture(t);
  const { check, finish } = checks(t, fx);
  const id = 'Fixture ID ';
  const token = 'test-value-0007+/"';
  const basic = (value: string) => Buffer.from(id + ':' + value, 'latin1').toString('base64');
  const rawOnly = ['id_token', 'software_statement', 'future_field'] as const;
  for (const padding of ['  ', ' \u00a0']) for (const ending of [' ', '\n', '\r\n', '\r']) {
    const value = padding + token + (padding === '  ' ? ' ' : '\u00a0 ') + ending;
    const sample = { word: '', separator: '', token: value, padding: '' };
    // Include unsent encodings as probes even though they carry no independent claim.
    const candidates = [value, ...readings(value), value.trim()].flatMap((text) =>
      [text, basic(text), encodeForm(text), encodeURIComponent(text), encodeJson(text), exactJson(text)]);
    for (const store of ['mcp-auth.json', 'mcp-inline-auth.json']) {
      for (const field of ['refresh_token', 'access_token', 'client_secret', ...rawOnly] as const) {
        const entry = field === 'client_secret' || field === 'software_statement'
          ? { clientInfo: { ...clientInfo(id, 'test-other-client-0000'), [field]: value } }
          : { tokens: { access_token: 'test-other-access-0000', token_type: 'Bearer', [field]: value } };
        await authStore(t, authDataDir(), 'item-6-generated-derived', jsonFile(JSON.stringify({ relay: entry })), store);
        const wire = [exactJson, ...(field === 'refresh_token' || field === 'client_secret' ? [encodeForm] : []),
          ...(field === 'client_secret' ? [basic] : [])];
        const claims = opaqueClaims(value, 8, field === 'access_token' ? 'bearer' : 'native', wire);
        await check(store + ' ' + field, sample, claims, {}, candidates);
      }
      await rm(join(authDataDir(), 'projects', 'item-6-generated-derived', store));
    }
    for (const source of sources) {
      const configuredWire = [(text: string) => btoa(id.trim() + ':' + text), encodeForm];
      const encoders = source === 'inline' ? configuredWire : [...configuredWire, exactJson];
      await check(source + ' OAuth', sample, opaqueClaims(value, 1, 'native', encoders),
        await fx.configure(source, configuredAuth('  ' + id, value), jsonFile), candidates);
      await fx.removeConfig(source);
    }
    const targets = [
      { label: 'configured header', server: header('X-Fixture-Token', value), claims: opaqueClaims(value, 8, 'header', [exactJson]) },
      { label: 'configured environment', server: env('FIXTURE_TOKEN', value), claims: opaqueClaims(value, 8, 'native', [exactJson]) },
      { label: 'query', server: { url: base + '?sig=' + encodeForm(value) },
        claims: opaqueClaims(value, 8, 'native', [encodeForm, (text) => exactJson(encodeForm(text))]) },
      { label: 'password', server: { url: 'http://test:' + encodeURIComponent(value) + '@127.0.0.1:1/mcp' },
        claims: opaqueClaims(value, 8, 'native', [encodeURIComponent, (text) => exactJson(encodeURIComponent(text))]) },
    ];
    for (const { label, server, claims } of targets) {
      await check(label, sample, claims, await fx.configure('project', server, jsonFile), candidates);
    }
    await mkdir(dirname(fx.authPath), { recursive: true });
    await writeFile(fx.authPath, jsonFile(JSON.stringify({ future_field: value })));
    await check('unclassified SDK store field', sample, opaqueClaims(value, 8, 'native', [exactJson]), {}, candidates);
    await rm(fx.authPath);
    for (const route of ['api-key', 'environment', 'prefixed-environment', 'login', 'sdk-store', 'inference-jwt', 'declared'] as const) {
      const mode = route === 'inference-jwt' ? 'inference' : route === 'declared' ? 'native' : 'bearer';
      const claims = route === 'prefixed-environment' && !readsPrefixedKey
        ? [] : opaqueClaims(value, 1, mode, route === 'sdk-store' ? [exactJson] : []);
      await check(route, sample, claims, await fx.raw(route, value, jsonFile), candidates, route === 'login' ? value : undefined);
      if (route === 'sdk-store') await rm(fx.authPath);
      if (route === 'inference-jwt') delete process.env.INFERENCE_PROXY_JWT;
      if (route === 'environment') delete process.env.CURSOR_API_KEY;
      if (route === 'prefixed-environment') delete process.env.GROK_BUILD_API_KEY;
    }
  }
  const invalidHeader = ' \u200b' + token + '\u200b \r\n';
  const invalidSample = { word: '', token: invalidHeader, padding: '', separator: '' };
  const invalidOptions = await fx.configure('project', header('X-Fixture-Token', invalidHeader), jsonFile);
  await check('invalid bytes in a configured header', invalidSample, opaqueClaims(invalidHeader, 8, 'header', [exactJson]),
    invalidOptions, ['\u200b' + token + '\u200b', encodeJson('\u200b' + token + '\u200b')]);
  await fx.removeConfig('project');
  for (const source of sources) {
    for (const { label, headers, sent } of headerSetCases) {
      const sample = { word: '', separator: '', token: paddedHeader, padding: '' };
      const claims = opaqueClaims(paddedHeader, 8, sent ? 'header' : 'native');
      await check(source + ' ' + label, sample, claims, await fx.configure(source, { url: base, headers }), [headerReading]);
    }
    // A file or inline server with a command runs over stdio, and a plugin server with a URL over HTTP;
    // the other transport's fields reach nothing.
    const secret = 'test-value-0000/+';
    const environment = 'test-value-0000-env';
    const secretSample = { word: '', separator: '', token: secret, padding: '' };
    const http = source === 'plugin' || source === 'marketplace';
    const both = await fx.configure(source, { command: 'fixture-only', env: { FIXTURE_TOKEN: environment },
      ...configuredAuth('fixture-client', secret), headers: { 'X-Fixture-Token': paddedHeader } });
    // Every probe is judged against all three values the server holds.
    const routed = http
      ? [...opaqueClaims(paddedHeader, 8, 'header'), ...opaqueClaims(secret, 1, 'native', [(text) => btoa('fixture-client:' + text), encodeForm])]
      : opaqueClaims(environment, 8, 'native');
    await check(source + ' command and URL header', { word: '', separator: '', token: paddedHeader, padding: '' }, routed, both, [headerReading]);
    await check(source + ' command and URL OAuth', secretSample, routed, both, [btoa('fixture-client:' + secret), encodeForm(secret)]);
    await check(source + ' command and URL environment', { word: '', separator: '', token: environment, padding: '' }, routed, both);
    await check(source + ' HTTP route environment', secretSample, [], await fx.configure(source, { url: base, env: { FIXTURE_TOKEN: secret } }));
    if (source === 'inline') {
      logCell(t, { kind: 'check', label: source + ' authored JSON' }, true);
      continue;
    }
    const value = 'inventory';
    const authored = unicodeWritten(value);
    const sample = { word: '', separator: '', token: value, padding: '' };
    await check(source + ' authored JSON', sample, opaqueClaims(value, 8, 'native', [unicodeWritten]),
      await fx.configure(source, env('FIXTURE_TOKEN', value), (file) => file.replace(value, authored)), [encodeJson(authored)]);
    await fx.removeConfig(source);
  }
  for (const store of ['mcp-auth.json', 'mcp-inline-auth.json']) {
    const secret = 'test-value-0000/+';
    const sample = { word: '', separator: '', token: secret, padding: '' };
    for (const [fields, accepted] of [[{ redirect_uris: 17 }, false], [{ contacts: [17] }, false],
      [{ client_uri: 'javascript:alert(1)' }, false], [{ redirect_uris: ['/callback'] }, false], [{ logo_uri: '' }, true]] as const) {
      const entry = { relay: { clientInfo: { ...clientInfo(id, secret), ...fields } } };
      await authStore(t, authDataDir(), 'item-6-generated-derived', JSON.stringify(entry), store);
      await check(store + (accepted ? ' accepted client' : ' rejected client'), sample,
        opaqueClaims(secret, 8, 'native', accepted ? [encodeForm, basic] : []), {}, [basic(secret), encodeForm(secret)]);
    }
    // The SDK keys a store that is an array by index, so a server named "0" uses its first entry.
    await authStore(t, authDataDir(), 'item-6-generated-derived', JSON.stringify([{ clientInfo: clientInfo(id, secret) }]), store);
    await check(store + ' array client', sample, opaqueClaims(secret, 8, 'native', [encodeForm, basic]), {}, [basic(secret), encodeForm(secret)]);
    const validTokens = { access_token: 'test-other-access-0000', token_type: 'Bearer', refresh_token: secret };
    for (const { label, entry, sent } of [
      { label: 'array tokens', entry: [{ tokens: validTokens }], sent: true },
      { label: 'legacy tokens', entry: { relay: validTokens }, sent: true },
      { label: 'rejected tokens', entry: { relay: { tokens: { ...validTokens, token_type: 1 } } }, sent: false },
      { label: 'nested tokens in legacy file', entry: { relay: { tokens: validTokens },
        legacy: { ...validTokens, refresh_token: 'test-other-refresh-0000' } }, sent: false },
    ]) {
      await authStore(t, authDataDir(), 'item-6-generated-derived', JSON.stringify(entry), store);
      await check(store + ' ' + label, sample, opaqueClaims(secret, 8, 'native', sent ? [encodeForm] : []), {}, [encodeForm(secret)]);
    }
    await rm(join(authDataDir(), 'projects', 'item-6-generated-derived', store));
  }
  const rejectedKey = '  ' + paddedHeader;
  await mkdir(dirname(fx.authPath), { recursive: true });
  await writeFile(fx.authPath, JSON.stringify({ version: 2, apiKey: rejectedKey }));
  await check('rejected SDK store envelope', { word: '', separator: '', token: rejectedKey, padding: '' },
    opaqueClaims(rejectedKey, 1, 'native'), {}, [rejectedKey.trimEnd()]);
  // The SDK never sends a rejected key, so a short one stays below the store floor.
  await writeFile(fx.authPath, JSON.stringify({ version: 2, backendUrl: 'https://api2.cursor.sh', createdAtMs: 1, apiKey: 'k-1234' }));
  await check('short key in a rejected SDK store envelope', { word: '', separator: '', token: 'k-1234', padding: '' }, [], {});
  await rm(fx.authPath);
  const { exact, options } = unlockedPem();
  const keyBody = exact.split('\n').slice(1, -2).join('\n');
  // Keep key bytes out of differential failure output.
  const inputs = [exact, exact.slice(0, -1), exact.slice(0, Math.floor(exact.length / 2)), encodeJson(exact)];
  const claims = [...opaqueClaims(exact, 1, 'native'), ...opaqueClaims(keyBody, 1, 'native')];
  const published = await commands(inputs, fx, options);
  finish();
  assert(inputs.length === published.length && inputs.every((input, index) => expected(input, claims) === published[index]),
    'generated worker PEM variants differ from the full-text oracle');
});
