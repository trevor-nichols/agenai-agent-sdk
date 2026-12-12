import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const masked = '[REDACTED]';
const fullToken = 'test-value-0000/token';
const shortScheme = 'Signature abc';
const longScheme = `Signature ${fullToken}`;
const distinct = `Token ${fullToken}`;
const rawFirst = `test-value-0000-first ${fullToken}`;
const ref = '${SHELL_INPUT}';
const shortMixed = `ab${ref}cd`;
const longMixed = `abcd${ref}efgh`;

const header = (name: string) => (value: string) => ({
  mcp: { servers: { fixture: { type: 'remote', url: 'http://127.0.0.1:1', headers: { [name]: value } } } },
});

const positions = [
  { name: 'Authorization', make: header('Authorization'), http: true },
  { name: 'Proxy-Authorization', make: header('Proxy-Authorization'), http: true },
  { name: 'credential header', make: header('X-Api-Key') },
  { name: 'MCP environment', make: (value: string) => ({ mcp: { servers: {
    fixture: { type: 'local', command: ['scripted-fixture'], environment: { SEARCH_TOKEN: value } },
  } } }) },
  { name: 'provider apiKey', anyLength: true,
    make: (value: string) => ({ provider: { fixture: { options: { apiKey: value } } } }) },
  { name: 'MCP query', isQuery: true, make: (value: string) => ({ mcp: { servers: {
    fixture: { type: 'remote', url: 'http://127.0.0.1:1/?sig=' + value },
  } } }) },
] as const;

const shapes = [
  { value: fullToken, probes: [fullToken], shown: [masked] },
  { value: 'abc', probes: ['abc'], shown: ['abc'], anyLength: [masked] },
  { value: 'Negotiate', probes: ['Negotiate'], shown: ['Negotiate'] },
  { value: shortScheme, probes: [shortScheme, 'Signature', 'Signature ab', 'abc'],
    shown: [masked, 'Signature', masked, 'abc'], anyLength: [masked, 'Signature', masked, masked] },
  { value: longScheme, probes: [longScheme, fullToken, 'Signature', 'Signature test-value-'],
    shown: [masked, masked, 'Signature', masked] },
  { value: distinct, probes: [distinct, fullToken], shown: [masked, masked] },
  { value: 'Bot abcdefghi', probes: ['Bot abcdefghi', 'Bot abcd', 'abcdefghi'],
    shown: [masked, masked, 'abcdefghi'], http: [masked, 'Bot abcd', masked] },
  { value: rawFirst, probes: [rawFirst, 'test-value-0000-first', fullToken],
    shown: [masked, 'test-value-0000-first', fullToken], http: [masked, masked, masked] },
  { value: longMixed, probes: [longMixed, ref], shown: [masked, ref] },
  { value: shortMixed, probes: [shortMixed, ref], shown: [shortMixed, ref], anyLength: [masked, ref], raw: [masked, ref] },
  { value: ref, probes: [ref], shown: [ref], raw: [masked] },
] as const;

const spellings = {
  literal: (value: string) => value,
  default: (value: string) => '${OUTER:-' + value + '}',
  nested: (value: string) => '${OUTER:-${INNER:-' + value + '}}',
  variable: () => '{env:MATRIX_VALUE_PATH}',
};

describe('effective credential values have the same admission at each position', { concurrency: 4 }, () => {
  for (const position of positions) {
    for (const shape of shapes) {
      test(`${position.name} / ${shape.value}`, async () => {
        for (const [form, write] of Object.entries(spellings)) {
          const variable = form === 'variable';
          const isQuery = 'isQuery' in position;
          const operand = isQuery ? encodeURIComponent(shape.value) : shape.value;
          const text = write(shape.value);
          const written = position.make(isQuery && !variable ? encodeURIComponent(text) : text);
          const effective = variable ? position.make(operand) : written;
          const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(effective),
            env: { OPENCODE_CONFIG_CONTENT: '{}', MATRIX_VALUE_PATH: operand, AWS_EC2_METADATA_DISABLED: 'true' } });
          try {
            const guard = await openCodeGuardAfter(scene, 'spawn');
            try {
              const expected = variable && 'raw' in shape ? shape.raw : 'http' in position && 'http' in shape ? shape.http
                : 'anyLength' in position && 'anyLength' in shape ? shape.anyLength : shape.shown;
              assert.deepEqual(shape.probes.map((probe) => guard.settleValue('Show ' + probe).text),
                expected.map((value) => 'Show ' + value), form);
            } finally {
              guard.dispose();
            }
          } finally {
            scene.dispose();
          }
        }
      });
    }
  }
});

describe('consumer readings are whole-only at equivalent configuration positions', { concurrency: 4 }, () => {
  const body = 'test-value-0000x';
  const newShapes = [
    { name: 'BOM and exact half', value: body + '\uFEFF',
      probes: ['Show <' + body + '> today.', 'Memo=' + body.slice(0, 8), 'Memo=' + body.slice(0, 9)],
      shown: ['Show <' + masked + '> today.', 'Memo=' + body.slice(0, 8), 'Memo=' + masked] },
    { name: 'admitted seven-character body', value: 'test-00\r\n',
      probes: ['Show <test-00> today.', 'Show <test-00\r\n> today.'],
      shown: ['Show <' + masked + '> today.', 'Show <' + masked + '> today.'] },
    { name: 'padded public scheme', value: '\u2060aPi-ToKeN\u0085',
      probes: ['Please \u2060aPi-ToKeN\u0085 now.', 'Please aPi-ToKeN now.'] },
    { name: 'format-only value', value: ' \u200B\uFEFF\u0085\r\n ',
      probes: ['Formatting < \u200B\uFEFF\u0085\r\n > stays.'] },
  ];
  for (const position of positions) {
    for (const { name, value, probes, shown = probes } of newShapes) {
      test(`${position.name} / ${name}`, async () => {
        const operand = 'isQuery' in position ? encodeURIComponent(value) : value;
        for (const referenced of [false, true]) {
          const effective = position.make(operand);
          const written = referenced ? position.make('{env:MATRIX_VALUE_PATH}') : effective;
          const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(effective),
            env: { OPENCODE_CONFIG_CONTENT: '{}', MATRIX_VALUE_PATH: operand, AWS_EC2_METADATA_DISABLED: 'true' } });
          try {
            const guard = await openCodeGuardAfter(scene, 'spawn');
            try {
              assert.deepEqual(probes.map((probe) => guard.settleValue(probe).text), shown);
            } finally {
              guard.dispose();
            }
          } finally {
            scene.dispose();
          }
        }
      });
    }
  }
});

describe('OTLP authored spellings keep the decoded credential range', { concurrency: 4 }, () => {
  const value = 'Signature test-value-0000/example';
  const probes = ['Show Signature', 'Show Signature test-value-', 'Show Signature test-value-0', 'Show <' + value + '> today.'];
  const expected = probes.slice(0, 2).concat('Show ' + masked, 'Show <' + masked + '> today.');
  for (const variable of ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS'] as const) {
    for (const configured of [false, true]) {
      test(`${variable} / ${configured ? 'settings' : 'inherited'}`, async () => {
        for (const spelling of [value, encodeURIComponent(value)]) {
          const headers = { [variable]: 'Authorization=' + spelling };
          const scene = openCodeConfigurationScene({ env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true',
            ...configured ? {} : headers },
          files: configured ? { 'home/.claude/settings.json': JSON.stringify({ env: headers }) } : {} });
          try {
            const guard = await openCodeGuardAfter(scene, 'spawn');
            try {
              assert.deepEqual(probes.map((probe) => guard.settleValue(probe).text), expected);
            } finally {
              guard.dispose();
            }
          } finally {
            scene.dispose();
          }
        }
      });
    }
  }
});
