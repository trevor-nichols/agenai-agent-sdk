// ------------------------------------------------------------------------------------------------
//                credentialMatrixSources.ts - The generated item 6 and D56 matrix for one MCP configuration source
// ------------------------------------------------------------------------------------------------

import type { TestContext } from 'node:test';
import { base, checks, env, fixture, header, type Source } from './credentialMatrix.js';
import { item6SingleTokenSchemes as single, item6CredentialTerms as terms, item6TokenLengths as lengths,
  item6JavaScriptWhitespace as javaScriptWhitespace, item6HttpWhitespace as httpWhitespace,
  item6WrittenJson as exactJson, item6WriteFile as jsonFile, item6FormEncode as encodeForm,
  item6Lookalikes as lookalikes, type Item6Sample as Sample, item6Samples as samples,
  item6ReadingSamples as readingSamples, item6OpaqueClaims as opaqueClaims, item6Body as body, item6Scalar as scalar,
  item6Claims as forms } from './item6Oracle.js';

export async function generatedSource(t: TestContext, source: Source, select: { stride?: number } = {}) {
  const fx = await fixture(t);
  const { check, finish } = checks(t, fx, select);
  const file = source !== 'inline';
  for (const [index, sample] of samples().entries()) {
    const positions = sample.word === 'Signature' ? ['headers', 'env'] as const : [index % 2 ? 'headers' : 'env'] as const;
    for (const position of positions) {
      const trim = position === 'headers' ? httpWhitespace : javaScriptWhitespace;
      const mode = position === 'headers' ? 'header' : 'env';
      const map = position === 'headers' ? header : env;
      const names = sample.word === 'Signature' || sample.token.length === 16 ? ['X-Api-Key', 'X-Note'] : ['X-Api-Key'];
      for (const name of names) {
        const options = await fx.configure(source, map(name, scalar(sample)), jsonFile);
        await check(position + ' ' + name, sample, forms(sample, trim, mode, name, file), options,
          file ? [exactJson(scalar(sample))] : []);
      }
    }
    if (sample.word === 'Signature' || single.includes(sample.word) || [1, 16].includes(sample.token.length)) {
      const spellings = sample.word === 'Signature' ? [['query', encodeForm], ['password', encodeURIComponent]] as const
        : [sample.token.length % 2 === 0 ? ['query', encodeForm] as const : ['password', encodeURIComponent] as const];
      for (const [position, encode] of spellings) {
        const written = encode(scalar(sample));
        const url = position === 'query' ? base + '?sig=' + written : 'http://test:' + written + '@127.0.0.1:1/mcp';
        const options = await fx.configure(source, { url }, jsonFile);
        const claims = forms(sample, javaScriptWhitespace, 'url', 'X-Key', file, encode);
        await check(position, sample, claims, options, [written, ...(file ? [exactJson(written)] : [])]);
        if (position === 'query' && sample.token.length === 16 && single.includes(sample.word)) {
          const ordinary = await fx.configure(source, { url: base + '?note=' + written }, jsonFile);
          const tokenClaims = forms(sample, javaScriptWhitespace, 'url', 'X-Note', file, encode);
          await check('ordinary query name', sample, tokenClaims, ordinary, [written, ...(file ? [exactJson(written)] : [])]);
        }
      }
    }
    if (sample.word === 'Signature') {
      const value = scalar(sample);
      const auth = { CLIENT_ID: 'fixture-client', CLIENT_SECRET: value };
      await check('OAuth configuration', sample, forms(sample, new Set(), 'oauth', '', file), await fx.configure(source, { url: base, auth }, jsonFile));
      if (file) {
        process.env.ITEM6_FIXTURE_TOKEN = value;
        const template = '${ITEM6_FIXTURE_TOKEN}';
        await check('inherited header', sample, forms(sample, httpWhitespace, 'header', 'X-Api-Key', false),
          await fx.configure(source, header('X-Api-Key', template)));
        await check('inherited environment', sample, forms(sample, javaScriptWhitespace, 'env', 'X-Api-Key', false),
          await fx.configure(source, env('X-Api-Key', template)));
      }
    }
  }
  for (const term of terms) for (const name of [term, term.toUpperCase(), ...lookalikes(term)]) {
    for (const [index, length] of lengths.entries()) {
      const label: Sample = { word: '', padding: '', separator: '', token: 'inventory-fixture'.slice(0, length) };
      const map = index % 2 === 0 ? header : env;
      const claims = length >= 8 && /^[a-z]+$/i.test(name) ? [{ value: label.token }] : [];
      await check(name, label, claims, await fx.configure(source, map('X-' + name, label.token)));
    }
  }
  for (const name of ['Authorization', 'Proxy-Authorization']) for (const word of ['Bot', 'SharedKey', 'Signature', 'ApiKey']) {
    for (const length of lengths) {
      const sample: Sample = { word, padding: '', separator: ' ', token: '7/xy-fixture-00000'.slice(0, length) };
      await check(name, sample, forms(sample, httpWhitespace, 'header', name, file), await fx.configure(source, header(name, body(sample)), jsonFile));
    }
  }
  for (const length of lengths) {
    const sample: Sample = { word: 'Signature', padding: '\u00a0', separator: ' ', token: '7/xy-fixture-00000'.slice(0, length) };
    const encoded = encodeForm(scalar(sample));
    const options = await fx.configure(source, { url: base + '?sig=' + encoded }, jsonFile);
    const urlClaims = forms(sample, javaScriptWhitespace, 'url', 'X-Key', file, encodeForm);
    // Each of the raw-only, URL-only and coincident claims has a different threshold at a cut.
    await check('URL only', sample, urlClaims, options);
    await check('raw only', sample, [{ value: encoded }], { credentials: { apiKey: encoded } });
    await check('colliding URL and key', sample, [...urlClaims, { value: encoded }], { ...options, credentials: { apiKey: encoded } });
  }
  for (const sample of readingSamples()) {
    const value = scalar(sample);
    const exact = file ? [exactJson] : [];
    const targets = [
      { label: 'header readings', server: header('X-Fixture-Token', value), claims: opaqueClaims(value, 8, 'header', exact) },
      { label: 'environment readings', server: env('FIXTURE_TOKEN', value), claims: opaqueClaims(value, 8, 'native', exact) },
      { label: 'configured OAuth readings', server: { url: base, auth: { CLIENT_ID: 'fixture-id', CLIENT_SECRET: value } },
        claims: opaqueClaims(value, 1, 'native', exact) },
      ...([['query', encodeForm], ['password', encodeURIComponent]] as const).map(([label, wire]) => {
        const written = wire(value);
        const url = label === 'query' ? base + '?sig=' + written : 'http://test:' + written + '@127.0.0.1:1/mcp';
        return { label, server: { url }, claims: opaqueClaims(value, 8, 'native', [wire, ...(file ? [(text: string) => exactJson(wire(text))] : [])]) };
      }),
    ];
    for (const { label, server, claims } of targets) {
      await check(label, sample, claims, await fx.configure(source, server, jsonFile));
    }
    if (file) {
      process.env.ITEM6_FIXTURE_TOKEN = value;
      const inherited = await fx.configure(source, { command: 'fixture-only', args: ['${ITEM6_FIXTURE_TOKEN}'] });
      const floor = source === 'plugin' || source === 'marketplace' ? 1 : 8;
      await check('substitution readings', sample, opaqueClaims(value, floor, 'native'), inherited);
    }
  }
  finish();
}
