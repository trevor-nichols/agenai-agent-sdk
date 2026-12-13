// ------------------------------------------------------------------------------------------------
//                credentialUrlUnits.test.ts - A URL value's units, masked whole in every text Claude Code builds (checklist 6)
// ------------------------------------------------------------------------------------------------
// The forms the provider learns of a value a reference put into a URL, applied to each text Claude
// builds from it (the inventory in tests/support/releases/2.1.328/url-texts.json): every unit the value
// supplies is masked whole, an escape with the rest of its UTF-8 sequence, an address, a port, a punycode
// label, judged after the parser's normalisation. Every IPv4 octet and every port has a twin that keeps
// the structure; where none can, everything the value reaches is masked and the URL is untraced.

import assert from 'node:assert/strict';
import test from 'node:test';

import { judged, MASK, portSweep } from './support/urlPorts.js';

const PASSWORD = 'admin:fake-pass-0000@';

test('a port the value starts with is masked whole, its leading zero dropped as the parser drops it', () => {
  const { texts, untraced } = judged('https://mcp.example.invalid:${V}', '018443/T000/B000/fake0000secret');
  assert.equal(untraced, false);
  assert.equal(texts.href, `https://mcp.example.invalid:${MASK}`);
  assert.equal(texts.target, MASK);
  assert.equal(texts.metadata, `https://mcp.example.invalid:${MASK}`);
  assert.equal(texts.metadataTarget, `/.well-known/oauth-protected-resource${MASK}`);
});

test('an escape the value supplies only part of is masked whole, with the rest of its UTF-8 sequence', () => {
  const lead = judged('https://mcp.example.invalid/p%C${V}', '3fake-secret-0000');
  assert.equal(lead.texts.href, `https://mcp.example.invalid/p${MASK}`);
  const trail = judged('https://mcp.example.invalid/${V}3/x', 'fake-secret-0000%C');
  assert.equal(trail.texts.href, `https://mcp.example.invalid/${MASK}/x`);
  const sequence = judged('https://mcp.example.invalid/${V}%AC/x', 'fake-secret-0000%E2%82');
  assert.equal(sequence.texts.href, `https://mcp.example.invalid/${MASK}/x`);
  assert.ok(sequence.forms.includes('fake-secret-0000%E2%82%AC'), JSON.stringify(sequence.forms));
  for (const { untraced } of [lead, trail, sequence]) assert.equal(untraced, false);
});

test('fullwidth digits the parser reads as an address are masked as the address they become', () => {
  const { texts, untraced } = judged('https://${V}/api', `${PASSWORD}１９２．１６８．１．１:8443`);
  assert.equal(untraced, false);
  assert.equal(texts.href, `https://${MASK}/api`);
  assert.equal(texts.origin, `https://${MASK}`);
  assert.equal(texts.redacted, `https://${MASK}/api`);
  assert.equal(texts.basic, MASK);
});

test('a punycode label the value supplies part of is masked whole, written as punycode or as the text it encodes', () => {
  const written = judged('https://xn--bcher-${V}.example.invalid/mcp', 'kva.fake-0000');
  assert.equal(written.texts.href, `https://${MASK}.example.invalid/mcp`);
  const inner = judged('https://shop.xn--bcher-${V}/mcp', 'kva/fake-path-0000');
  assert.equal(inner.texts.href, `https://shop.${MASK}/mcp`);
  for (const { untraced } of [written, inner]) assert.equal(untraced, false);
  const encoded = judged('https://${V}-shop.example.invalid/mcp', 'bücher-fake-0000');
  assert.equal(encoded.texts.href, `https://${MASK}.example.invalid/mcp`);
});

test('an address the value overlaps only where no twin can vary it, a trailing dot the parser drops or a closing bracket, is masked whole', () => {
  for (const [template, value] of [['https://192.168.1.10${V}', './fake-path-0000'], ['https://１９２．１６８．１．１０${V}', '．/fake-path-0000'],
    ['https://[::ffff:c0a8:10a${V}', ']/fake-path-0000']]) {
    const { texts, untraced } = judged(template, value);
    assert.equal(untraced, false, template);
    assert.equal(texts.href, `https://${MASK}`, template);
    assert.equal(texts.origin, `https://${MASK}`, template);
  }
});

test('every IPv4 octet at every position, plain, fullwidth or mapped into IPv6, has a twin and its address is masked whole', () => {
  const base = [192, 168, 1, 10];
  const wide = (text: string) => text.replace(/[\d.]/gu, (character) => String.fromCharCode(character.charCodeAt(0) + 0xfee0));
  let checked = 0;
  for (const position of base.keys()) for (let octet = 0; octet <= 255; octet++) {
    const dotted = base.map((part, index) => (index === position ? octet : part)).join('.');
    for (const host of [dotted, wide(dotted), `[::ffff:${dotted}]`]) {
      const { texts, untraced } = judged('https://${V}/api', PASSWORD + host);
      if (untraced || texts.href !== `https://${MASK}/api` || texts.origin !== `https://${MASK}`) assert.fail(`${host}: ${JSON.stringify(texts)}`);
      checked++;
    }
  }
  assert.equal(checked, 3072);
});

// Every port runs in tests/exhaustive/credentialUrlUnits.test.ts.
portSweep('default', 'a port at the value\'s start, each digit count\'s bounds and every thirteenth with and without a leading zero, has a twin and is masked whole; a default port is dropped');

test('with no twin that keeps the structure, everything the value reaches is masked and the URL is untraced', () => {
  const { texts, untraced } = judged('https://mcp.example.invalid/v1/${V}', '{}<>"`{}<>"`');
  assert.equal(untraced, true);
  assert.equal(texts.href, `https://mcp.example.invalid${MASK}`);
});

test('a host the parser rewrites is masked whole from the labels the value reaches, and untraced, wherever the rewritten character is', () => {
  // An escape decoding to a separator, a full stop's variants IDNA maps to one, and characters that print nothing.
  const marks = ['%2E', '%EF%BC%8E', '．', '。', '\u00AD', '\u200D', '\u200C', '\uFE0F', '\uFEFF'];
  let checked = 0;
  for (const mark of marks) {
    for (const [template, value] of [[`https://\${V}${mark}example.invalid/mcp`, 'fake-host-secret-0000'], [`https://pre${mark}\${V}.example.invalid/mcp`, 'fake-host-secret-0000'],
      ['https://${V}.example.invalid/mcp', `fake-host${mark}secret-0000`]] as const) {
      if (!URL.canParse(template.replace('${V}', value))) continue;
      const { texts, untraced } = judged(template, value);
      const shown = Object.values(texts).join(' ');
      if (!untraced || shown.includes('fake-host') || shown.includes('secret-0000')) assert.fail(`${JSON.stringify(mark)} in ${template}: ${shown}`);
      checked++;
    }
  }
  assert.ok(checked >= 18, `${checked} cases parse`);
  const plain = judged('https://${V}.example.invalid/mcp', 'fake-host-secret-0000');
  assert.equal(plain.untraced, false, 'a plain host is traced character by character');
  assert.equal(plain.texts.href, `https://${MASK}.example.invalid/mcp`);
});

test('a value beginning with dot segments the parser removes masks nothing of the template before it', () => {
  for (const [value, kept] of [['../fake-secret-0000', '/v1/'], ['./fake-secret-0000', '/v1/api/'], ['%2e%2e/fake-secret-0000', '/v1/'], ['.%2E/fake-secret-0000', '/v1/']]) {
    const { texts, untraced } = judged('https://mcp.example.invalid/v1/api/${V}', value);
    assert.equal(untraced, false, value);
    assert.equal(texts.href, `https://mcp.example.invalid${kept}${MASK}`, value);
  }
});

test('a password with a bare % (decodeURIComponent throws) keeps its raw form, and the Basic token is built from its raw bytes', () => {
  const { forms, texts, untraced } = judged('https://agent:${V}@mcp.example.invalid/x', 'p%zz-test-value-0000');
  assert.equal(untraced, false);
  assert.ok(forms.includes('p%zz-test-value-0000'), JSON.stringify(forms));
  assert.ok(forms.includes(Buffer.from('agent:p%zz-test-value-0000', 'latin1').toString('base64')), JSON.stringify(forms));
  assert.ok(!texts.href.includes('zz-test-value'), texts.href);
});
