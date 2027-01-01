// ------------------------------------------------------------------------------------------------
//                credentialClassificationRoutes.test.ts - Generated item 6 and D56 at raw routes, mixed names and URL readings
// ------------------------------------------------------------------------------------------------

import test from 'node:test';
import { base, checks, fixture, header, rawRoutes, readsPrefixedKey, sources } from './support/credentialMatrix.js';
import { item6JavaScriptWhitespace as javaScriptWhitespace, item6HttpWhitespace as httpWhitespace, item6WrittenJson as exactJson,
  item6WriteFile as jsonFile, item6FormEncode as encodeForm, item6Samples as samples, item6ReadingSamples as readingSamples,
  item6OpaqueClaims as opaqueClaims, type Item6Claim as Claim, item6Body as body, item6Scalar as scalar,
  item6Claims as forms } from './support/item6Oracle.js';

for (const route of rawRoutes) test('generated item 6 and D56 at ' + route, async (t) => {
  const fx = await fixture(t);
  const { check, finish } = checks(t, fx);
  const trim = route === 'inference-jwt' ? javaScriptWhitespace : httpWhitespace;
  const store = route.endsWith('store');
  const oauth = route === 'oauth-store' || route === 'inline-oauth-store';
  for (const sample of samples()) {
    const value = scalar(sample);
    const options = await fx.raw(route, value, jsonFile);
    let claims: Claim[] = [];
    if (route === 'declared') claims = opaqueClaims(value, 1, 'native');
    else if ((route !== 'prefixed-environment' || readsPrefixedKey) && (!oauth || value.length >= 8)) {
      claims = forms(sample, trim, route === 'inference-jwt' ? 'inference' : oauth ? 'oauth' : 'raw', '', store, oauth ? encodeForm : undefined);
    }
    await check(route, sample, claims, options, oauth ? [encodeForm(value), exactJson(value)] : [], route === 'login' ? value : undefined);
  }
  for (const sample of readingSamples()) {
    const value = scalar(sample);
    const mode = route === 'inference-jwt' ? 'inference' : route === 'declared' || oauth ? 'native' : 'bearer';
    const encoders = [...(store ? [exactJson] : []), ...(oauth ? [encodeForm] : [])];
    const claims = route === 'prefixed-environment' && !readsPrefixedKey ? [] : opaqueClaims(value, oauth ? 8 : 1, mode, encoders);
    await check(route + ' readings', sample, claims, await fx.raw(route, value, jsonFile), [], route === 'login' ? value : undefined);
  }
  finish();
});

test('generated mixed credential and authorization names use ASCII case', async (t) => {
  const fx = await fixture(t);
  const { check, finish } = checks(t, fx);
  for (const source of sources) {
    for (const [name, word] of [['X-π-Token', 'Signature'], ['aUtHoRiZaTiOn', 'Bot'], ['pRoXy-AuThOrIzAtIoN', 'Bot']] as const) {
      const sample = { word, token: '7/xy-fixture', padding: '', separator: ' ' };
      const options = await fx.configure(source, header(name, body(sample)), jsonFile);
      await check(name, sample, forms(sample, httpWhitespace, 'header', name, source !== 'inline'), options);
    }
  }
  finish();
});

test('generated readings of independently admitted URL scheme tokens', async (t) => {
  const fx = await fixture(t);
  const { check, finish } = checks(t, fx);
  const targets = [
    { name: 'password', word: 'Signature', floor: 8, wire: encodeURIComponent,
      url: (written: string) => 'http://test:' + written + '@127.0.0.1:1/mcp' },
    { name: 'credential query', word: 'Signature', floor: 8, wire: encodeForm, url: (written: string) => base + '?sig=' + written },
    { name: 'ordinary query', word: 'Token', floor: 16, wire: encodeForm, url: (written: string) => base + '?note=' + written },
  ];
  for (const source of sources) for (const { name, word, floor, wire, url } of targets) {
    const encoders = [wire, ...(source === 'inline' ? [] : [(value: string) => exactJson(wire(value))])];
    for (const token of ['test-0', 'test-07', 'test-value-0000', 'nEgOtIaTe']) for (const padding of ['\u200b', '\u{e0020}']) {
      const sample = { word: '', token, padding, separator: '' };
      const value = scalar(sample);
      const options = await fx.configure(source, { url: url(wire(word + ' ' + value)) }, jsonFile);
      await check(source + ' ' + name, sample, opaqueClaims(value, floor, 'native', encoders), options);
    }
  }
  finish();
});
