import { describe } from 'node:test';

import { credentialCaseTest } from './support/credentialCaseLog.js';
import type { D56Claim } from './support/d56Oracle.js';
import { fromMcp, fromProvider, shellRef, verify, type Fixture } from './support/credentialRulePublication.js';
import { spaces } from './support/credentialRuleVocabulary.js';

const test = credentialCaseTest('G-O1');

describe('independent D56 claims on a colliding spelling', { concurrency: 4 }, () => {
  for (const source of ['inherited proxy + provider field', 'settings proxy + explicit declaration', 'npm proxy + credential environment'] as const) {
    for (const [raw, written] of [['Signature 7xy', 'Signature%207xy'], ['Signature 7xy', 'Signature%20%37xy']] as const) {
      for (const combined of [false, true]) {
        test(source + ' / ' + written + ' / ' + (combined ? 'both claims' : 'scheme control'), async () => {
          const url = 'http://u:' + written + '@127.0.0.1:1';
          const name = 'HTTPS_PROXY';
          const fixture: Fixture = source === 'inherited proxy + provider field'
            ? { effective: combined ? fromProvider(written) : {}, env: { [name]: url } }
            : source === 'settings proxy + explicit declaration'
              ? { effective: {}, declared: combined ? [written] : [], files: { 'home/.config/opencode/service.json': JSON.stringify({ env: { [name]: url } }) } }
              : { effective: {}, env: combined ? { TOGETHER_AI_API_KEY: written } : {}, files: { 'home/.npmrc': 'proxy=' + url + '\n' } };
          const prefix = written.indexOf('%20') + 3;
          const probe = written.slice(prefix - 3, prefix + (written.includes('%37') ? 3 : 2));
          const claims: D56Claim[] = [{ text: raw, token: ['Signature '.length, raw.length] }, { text: written, token: [prefix, written.length] }];
          if (combined) claims.push({ text: written });
          await verify(fixture, ['Show ' + written + ' now.', 'Memo=Signature', probe + ' is an ordinary label.', probe], claims);
        });
      }
    }
  }
});

const components = [
  ['scheme', 'ht', 'tp', (part: string) => part + '://u:p@127.0.0.1:1/path?note=1'],
  ['username', 'test-', 'user-0000', (part: string) => 'http://' + part + ':p@127.0.0.1:1/path?note=1'],
  ['password', 'test-', 'value-0000', (part: string) => 'http://u:' + part + '@127.0.0.1:1/path?note=1'],
  ['host', '127', '.0.0.1', (part: string) => 'http://u:p@' + part + ':1/path?note=1'],
  ['port', '12', '34', (part: string) => 'http://u:p@127.0.0.1:' + part + '/path?note=1'],
  ['path', 'test-', 'path-0000', (part: string) => 'http://u:p@127.0.0.1:1/' + part + '?note=1'],
  ['query name', 'test-', 'name-0000', (part: string) => 'http://u:p@127.0.0.1:1/path?' + part + '=1'],
  ['query value', 'test-', 'query-0000', (part: string) => 'http://u:p@127.0.0.1:1/path?note=' + part],
  ['fragment', 'test-', 'frag-0000', (part: string) => 'http://u:p@127.0.0.1:1/path?note=1#' + part],
] as const;

describe('authored and substituted URL positions across public drivers', { concurrency: 4 }, () => {
  for (const [component, first, last, url] of components) {
    for (const layout of ['one', 'separate', 'adjacent'] as const) {
      for (const mode of ['spawn', 'attach'] as const) {
        test(component + ' / ' + layout + ' / ' + mode, async () => {
          const fixedSeparator = component === 'host' || component === 'scheme' || component === 'port';
          const separator = layout !== 'separate' ? '' : fixedSeparator ? last[0]! : '-';
          const second = separator && fixedSeparator ? last.slice(1) : last;
          const restored = first + separator + second;
          const left = layout === 'one' ? restored : first;
          const template = '{env:FIRST_COMPONENT_PATH}' + (layout === 'one' ? '' : separator + '{env:SECOND_COMPONENT_PATH}');
          const query = 'sig=' + shellRef + '&token=';
          const fill = (componentValue: string, value: string) => url(componentValue).replace('?', '?' + query + value + '&');
          const raw = '$RAW_ROUTE_VALUE_0000';
          const authored = fromMcp(fill(template, '{env:QUERY_VALUE_PATH}'));
          const effective = fromMcp(fill(restored, '%24RAW_ROUTE_VALUE_0000'));
          const env = { FIRST_COMPONENT_PATH: left, SECOND_COMPONENT_PATH: second, QUERY_VALUE_PATH: '%24RAW_ROUTE_VALUE_0000' };
          const claims = [{ text: raw }, { text: '%24RAW_ROUTE_VALUE_0000' }];
          await verify({ mode, authored, effective, env }, ['Show ' + shellRef + '.', 'Show ' + raw + '.', 'Show %24RAW_ROUTE_VALUE_0000.'], claims);
        });
      }
    }
  }
});

describe('npm reference origin inside URL-valued credentials', { concurrency: 4 }, () => {
  for (const part of ['password', 'query'] as const) {
    for (const spelling of ['unresolved', 'escaped', 'percent encoded', 'substituted', 'mixed'] as const) {
      test(part + ' / ' + spelling, async () => {
        const encoded = '%24%7BTEST_VALUE_0000%7D';
        const operand = spelling === 'escaped' ? '\\' + shellRef : spelling === 'percent encoded' ? encoded
          : spelling === 'substituted' ? '${NPM_INPUT_0000}' : spelling === 'mixed' ? 'test-value-' + shellRef : shellRef;
        const value = spelling === 'mixed' ? operand : shellRef;
        const url = (text: string) => part === 'password' ? 'http://u:' + text + '@127.0.0.1:1/' : 'http://127.0.0.1:1/?sig=' + text;
        const effective = url(spelling === 'percent encoded' ? encoded : value);
        const claims: D56Claim[] = [{ text: effective }];
        if (spelling !== 'unresolved') {
          const serialized = part === 'password' ? new URL(effective).password : spelling === 'percent encoded' ? encoded : value;
          claims.push({ text: value }, { text: serialized });
        }
        await verify({ effective: {}, files: { 'home/.npmrc': '//localhost/:_authToken=' + url(operand) + '\n' },
          env: { NPM_INPUT_0000: shellRef } }, ['Show ' + shellRef + '.', 'Show ' + value + '.', 'Show ' + effective + '.'], claims);
      });
    }
  }
});

describe('decoded and percent-written D56 ranges for padded URL credentials', { concurrency: 4 }, () => {
  for (const code of spaces) {
    const pad = String.fromCodePoint(code);
    const codePoint = 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
    for (const source of ['inherited proxy', 'npm proxy', 'MCP signed query'] as const) {
      test(codePoint + ' / ' + source, async () => {
        const head = 'Signature ';
        const token = '7xy';
        const writtenHead = 'Signature%20';
        const writtenToken = '%37%78%79';
        const encodedPad = encodeURIComponent(pad);
        const text = pad + head + token + pad;
        const written = encodedPad + writtenHead + writtenToken + encodedPad;
        const proxy = 'http://u:' + written + '@127.0.0.1:1';
        const fixture: Fixture = source === 'inherited proxy' ? { effective: {}, env: { HTTPS_PROXY: proxy } }
          : source === 'npm proxy' ? { effective: {}, files: { 'home/.npmrc': 'proxy=' + proxy + '\n' } }
          : { effective: fromMcp('http://127.0.0.1:1/?sig=' + written) };
        const claims: D56Claim[] = [];
        const probes = ['Echo ' + text + '.', 'Echo ' + written + '.', 'Echo ' + head + token + '.', 'Memo=Signature'];
        // These JS routes retain NEL as literal data. The other Unicode padding is trimmed for the scheme check.
        for (const [padding, scheme, body] of [[pad, head, token], [encodedPad, writtenHead, writtenToken]] as const) {
          const start = padding.length + scheme.length;
          const full = padding + scheme + body + padding;
          const half = Math.ceil(body.length / 2);
          const hasScheme = code !== 0x85;
          const raw = { text: full, token: hasScheme ? [start, start + body.length] as const : undefined };
          claims.push(raw);
          claims.push({ text: scheme + body, wholeOnly: true });
          probes.push('Cut=' + full.slice(0, start + half - 1), 'Cut=' + full.slice(0, start + half),
            full.slice(start - 1, start + half) + ' is a sample.');
        }
        await verify(fixture, probes, claims);
      });
    }
  }
});
