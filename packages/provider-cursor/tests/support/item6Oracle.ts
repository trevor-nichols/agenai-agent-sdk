// ------------------------------------------------------------------------------------------------
//                item6Oracle.ts - Item 6 samples, claims and probes for the credential matrix oracle
// ------------------------------------------------------------------------------------------------

import { referenceField } from './d56Oracle.js';

// The item 6 vocabulary and the ECMAScript/HTTP whitespace tables are fixture data. The referenceItem6Field
// claims below use the construction's known token coordinates, without parsing provider output.
const genuine = ['Basic', 'Bearer', 'Concealed', 'Digest', 'DPoP', 'GNAP', 'HOBA', 'Mutual', 'Negotiate', 'OAuth', 'PrivateToken',
  'SCRAM-SHA-1', 'SCRAM-SHA-256', 'vapid', 'AWS4-HMAC-SHA256', 'Signature'];
export const item6SingleTokenSchemes = ['Basic', 'Bearer', 'DPoP', 'Token', 'ApiKey', 'Api-Key', 'Api-Token'];
export const item6CredentialTerms = ['key', 'token', 'secret', 'auth', 'pass', 'pwd', 'cred', 'cookie', 'signature', 'jwt', 'bearer', 'dsn'];
export const item6TokenLengths = [1, 3, 8, 15, 16];
const whitespace = ['\u0009', '\u000a', '\u000b', '\u000c', '\u000d', '\u0020', '\u0085', '\u00a0', '\u1680',
  ...Array.from({ length: 11 }, (_, index) => String.fromCharCode(0x2000 + index)), '\u2028', '\u2029', '\u202f', '\u205f',
  '\u3000', '\ufeff'];
const format = ['\u180e', '\u200b', '\u200c', '\u200d', '\u2060'];
export const item6JavaScriptWhitespace = new Set(whitespace.filter((char) => char !== '\u0085'));
export const item6HttpWhitespace = new Set(['\t', '\n', '\r', ' ']);
const spaceOrTab = new Set([' ', '\t']);
export const item6Json = (value: string) => JSON.stringify(value).slice(1, -1);
export const item6WrittenJson = (value: string) => item6Json(value).replaceAll('7', '\\u0037');
export const item6WriteFile = (text: string) => text.replaceAll('7', '\\u0037');
export const item6FormEncode = (value: string) => new URLSearchParams([['', value]]).toString().slice(1);

export function item6Lookalikes(word: string) {
  return [...new Set([
    [...word].map((char) => char >= '!' && char <= '~' ? String.fromCodePoint(char.codePointAt(0)! + 0xfee0) : char).join(''),
    word.replace(/[sS]/u, 'ſ'), word.replace(/[kK]/u, 'K'), word.replace(/[iI]/u, 'ı'), word.replace(/[iI]/u, 'İ'),
  ])].filter((variant) => variant !== word);
}

export type Item6Sample = { word: string; padding: string; separator: string; token: string; side?: 'leading' | 'trailing' };
export function item6Samples(): Item6Sample[] {
  const make = (word: string, length: number, padding = '', separator = ' '): Item6Sample =>
    ({ word, padding, separator, token: '7/xy-fixture-00000'.slice(0, length) });
  return [
    ...[...new Set([...genuine, ...item6SingleTokenSchemes])].flatMap((word) => [word, word.toLowerCase(), ...item6Lookalikes(word)]
      .flatMap((variant) => item6TokenLengths.map((length) => make(variant, length)))),
    ...[...whitespace, ...format].flatMap((char, index) => {
      const length = item6TokenLengths[index % item6TokenLengths.length]!;
      return [make('Signature', length, char), make('Signature', length, '', char)];
    }),
    ...['\ufeff', '\u0085', '\u00a0', '\u200b', '\u2060'].flatMap((char) =>
      [{ ...make('Signature', 3, char), side: 'leading' as const }, { ...make('Signature', 3, char), side: 'trailing' as const }]),
    ...['\n', '\r\n', '\r'].map((ending) => ({ ...make('Signature', 3, ending), side: 'trailing' as const })),
  ];
}
const asciiLower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const registered = (word: string) => genuine.some((name) => asciiLower(name) === asciiLower(word));
export type Item6Claim = { value: string; range?: { at: number; count: number }; wholeOnly?: true };
const range = (prefix: string, token: string) => ({ at: prefix.length, count: token.length });
export const item6Body = ({ word, separator, token }: Item6Sample) => word + separator + token;
const left = (sample: Item6Sample) => sample.side === 'trailing' ? '' : sample.padding;
const right = (sample: Item6Sample) => sample.side === 'leading' ? '' : sample.padding;
export const item6Scalar = (sample: Item6Sample) => left(sample) + item6Body(sample) + right(sample);

function stripped(value: string, strip = (char: string) => whitespace.includes(char) || /\p{Cf}/u.test(char)) {
  const chars = Array.from(value);
  const first = chars.findIndex((char) => !strip(char));
  const last = chars.findLastIndex((char) => !strip(char));
  return first < 0 ? '' : chars.slice(first, last + 1).join('');
}

const admissible = (value: string) => stripped(value) !== '' && !registered(stripped(value));

export function item6Readings(value: string) {
  const ending = ['\r\n', '\n', '\r'].find((ending) => value.endsWith(ending));
  return [...new Set([stripped(value), ...(ending ? [value.slice(0, -ending.length)] : [])])]
    .filter((reading) => reading !== value && admissible(reading));
}

function whole(value: string): Item6Claim {
  return { value, wholeOnly: true };
}

function wholeJson(value: string) {
  return [whole(value), whole(item6Json(value))];
}

function httpHeader(value: string, mode: 'header' | 'bearer', name = 'Authorization') {
  // Use the literal header's boundaries, including the public prefix when it exists.
  const http = (char: string) => item6HttpWhitespace.has(char);
  const chars = Array.from(value);
  const sent = mode === 'header' ? stripped(value, http) : chars.slice(0, chars.findLastIndex((char) => !http(char)) + 1).join('');
  if (/[^!#$%&'*+.\^_`|~0-9A-Za-z-]/u.test(name) || /[^\u0000-\u00ff]/u.test(value) || /[\r\n\0]/u.test(sent)) return value;
  return sent;
}

export function item6OpaqueClaims(raw: string, floor: number, mode: 'native' | 'header' | 'bearer' | 'inference',
  encoders: readonly ((value: string) => string)[] = []) {
  const exact = mode === 'inference' ? stripped(raw, (char) => item6JavaScriptWhitespace.has(char)) : raw;
  if (exact.length < floor || !admissible(exact)) return [];
  const claims = [exact, item6Json(exact), ...encoders.map((encode) => encode(exact))].map((value): Item6Claim => ({ value }));
  claims.push(...item6Readings(exact).map(whole));
  if (exact !== raw) claims.push(...wholeJson(raw));
  if (mode === 'header' || mode === 'bearer') {
    const wire = httpHeader(raw, mode);
    if (wire !== raw && admissible(wire)) claims.push(...wholeJson(wire));
  }
  return claims;
}

export function item6ReadingSamples(): Item6Sample[] {
  return [
    ...[5, 6, 7, 8, 9, 10].flatMap((length) =>
      [' ', '          ', '\n', '\r\n', '\r', '\u0085', '\ufeff', '\u200b', '\u{e0020}', ' \u200b\n'].map((padding) =>
        ({ word: '', separator: '', token: 'test-00000'.slice(0, length), padding, side: 'trailing' as const }))),
    ...['', 'nEgOtIaTe', 'Signature'].flatMap((word) => [' ', '    ', '\ufeff', '\u0085', '\u200b', ' \u{e0020} '].map((padding) =>
      ({ word, separator: '', token: '', padding }))),
  ];
}

export function item6Claims(sample: Item6Sample, trim: ReadonlySet<string>, mode: 'raw' | 'header' | 'env' | 'url' | 'oauth' | 'inference',
  name: string, file: boolean, wire?: (value: string) => string) {
  const { padding, word, separator, token } = sample;
  const padded = item6Scalar(sample);
  const shown = [...padding].every((char) => trim.has(char)) ? item6Body(sample) : padded;
  // A retained non-whitespace format character after the token belongs to that token.
  const tokenTail = shown === padded && !left(sample) && [...padding].every((char) => !item6JavaScriptWhitespace.has(char))
    ? right(sample) : '';
  const actualToken = token + tokenTail;
  const clean = shown === item6Body(sample) || tokenTail !== '';
  const knownWord = registered(word) && clean;
  const genuinePair = knownWord && item6JavaScriptWhitespace.has(separator);
  const lowerName = asciiLower(name);
  const authorization = mode === 'header' && ['authorization', 'proxy-authorization'].includes(lowerName);
  const credential = item6CredentialTerms.some((term) => lowerName.includes(term));
  const recognized = (mode === 'header' || mode === 'env' || mode === 'url' && wire === item6FormEncode)
    && clean && spaceOrTab.has(separator) && item6SingleTokenSchemes.includes(word) && actualToken.length >= 16;
  const authPair = authorization && clean && spaceOrTab.has(separator);
  const rawWord = authPair && !knownWord && word.length >= 8;
  const standalone = (recognized || ((genuinePair && credential) || authPair) && actualToken.length >= 8);
  const learned = admissible(padded) && (mode === 'raw' || mode === 'inference' || mode === 'oauth'
    || credential && padded.length >= 8);
  const isPair = genuinePair || recognized || (authPair && !rawWord);
  const claims: Item6Claim[] = [];
  const add = (prefix: string, piece: string, suffix: string, split: boolean, encode: (value: string) => string = (value) => value) => {
    claims.push({ value: encode(prefix) + encode(piece) + encode(suffix), ...(split ? { range: range(encode(prefix), encode(piece)) } : {}) });
  };
  const all = (prefix: string, piece: string, suffix: string, split: boolean) => {
    add(prefix, piece, suffix, split);
    add(prefix, piece, suffix, split, item6Json);
    if (file && mode !== 'url') add(prefix, piece, suffix, split, item6WrittenJson);
  };
  if (learned) {
    const suffix = tokenTail ? '' : right(sample);
    const exact = mode === 'inference' ? shown : padded;
    const prefix = (exact === padded ? left(sample) : '') + word + separator;
    const end = exact === padded ? suffix : '';
    all(prefix, actualToken, end, isPair);
    if (wire) {
      add(prefix, actualToken, end, isPair, wire);
      if (file && mode === 'url') add(prefix, actualToken, end, isPair, (text) => item6WrittenJson(wire(text)));
    }
    claims.push(...item6Readings(exact).map(whole));
    if (exact !== padded) claims.push(...wholeJson(padded));
    if (mode === 'raw' || mode === 'header') {
      const sent = httpHeader(padded, mode === 'raw' ? 'bearer' : 'header', mode === 'raw' ? undefined : name);
      if (sent !== padded && admissible(sent)) claims.push(...wholeJson(sent));
    }
  }
  if (standalone) {
    all('', actualToken, '', false);
    claims.push(...item6Readings(actualToken).map(whole));
    if (wire) {
      add('', actualToken, '', false, wire);
      if (file) add('', actualToken, '', false, (text) => item6WrittenJson(wire(text)));
    }
  }
  if (rawWord) all('', word, '', false);
  return claims;
}

export function item6Probes(sample: Item6Sample, claims: readonly Item6Claim[], written: readonly string[]) {
  const texts = new Set([sample.word, sample.token + ' today.', 'inventory today.']);
  for (const value of new Set([item6Scalar(sample), item6Body(sample), ...written, ...claims.map((claim) => claim.value)])) {
    texts.add(value + ' today.');
    if (value.length > 1) texts.add(value.slice(0, Math.ceil(value.length / 2)));
  }
  for (const { value, range } of claims) if (range) {
    const at = range.at + Math.ceil(range.count / 2);
    for (const step of [-1, 0, 1]) texts.add(value.slice(0, at + step));
  }
  return [...texts].map((text) => 'Use ' + text);
}

export function referenceItem6Field(text: string, claims: readonly Item6Claim[]) {
  const ranges = new Map<string, { at: number; count: number }[]>();
  for (const claim of claims) {
    const found = ranges.get(claim.value) ?? [];
    if (!claim.wholeOnly) found.push(claim.range ?? { at: 0, count: claim.value.length });
    ranges.set(claim.value, found);
  }
  return referenceField(text, [...ranges.keys()], Object.fromEntries(ranges));
}
