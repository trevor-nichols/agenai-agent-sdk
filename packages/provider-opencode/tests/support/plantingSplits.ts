// ------------------------------------------------------------------------------------------------
//                plantingSplits.ts - A planted value split across the native values of one public stream - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from '../../src/node/credentials.js';
import type { OpenCodeRecordedEvent } from '../../src/testing/index.js';
import { OPENCODE_TEST_SESSION } from './harness.js';
import { UNECHOED_KEY } from './planting.js';
import type { PlantedValues } from './plantingReplay.js';

/** A credential of a key's length whose sixth character is its first, as P1-A's key: a beginning ending there also ends in a one-character beginning. */
export const BORDERED: PlantedValues = Object.freeze({
  credential: 'sk_testplanted_credential_0123456789ab', ordinary: 'sk_testordinary_plainword_0123456789ab', unechoed: UNECHOED_KEY,
});
const BODY = '0123456789abcdef'.repeat(160);
/** A credential longer than 2,048 characters, as a literal the application declares (`extraSecretValues`, a service account's key) can be. */
export const LONG: PlantedValues = Object.freeze({
  credential: `sk_planted_declared_secret_${BODY}`.slice(0, 2_516), ordinary: `sk_ordinary_declared_value_${BODY}`.slice(0, 2_516),
  // A body of its own: an unechoed key sharing the values' last half would have their second halves replaced (D56 rule (4)).
  unechoed: `sk_unechoed_declared_value_${'fedcba9876543210'.repeat(160)}`.slice(0, 2_516),
});

const pem = (key: KeyObject, type: 'pkcs8' | 'sec1') => String(key.export({ type, format: 'pem' })).trim();
/** `text`'s length and layout with every letter, digit and dash another, so no beginning of it begins a key's form. */
const disguised = (text: string) => text.replace(/[A-Za-z]/gu, (letter) => {
  const base = letter <= 'Z' ? 65 : 97;
  return String.fromCharCode(((letter.charCodeAt(0) - base + 13) % 26) + base);
}).replace(/[0-9]/gu, (digit) => String((Number(digit) + 5) % 10)).replaceAll('-', '=');
const [declaredKey, unechoedKey] = [0, 1].map(() => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey) as [KeyObject, KeyObject];
/**
 * An EC key each route carries as SEC1 (`BEGIN EC PRIVATE KEY`), planted as OpenSSL 3's `openssl pkey -in key.pem` prints
 * it, PKCS#8 (review 24 B); the ordinary replay's route carries another key. Generated for each run.
 */
export const PEM: PlantedValues = Object.freeze({
  key: pem(declaredKey, 'sec1'), credential: pem(declaredKey, 'pkcs8'), ordinary: disguised(pem(declaredKey, 'pkcs8')), unechoed: pem(unechoedKey, 'sec1'),
  lineEnded: true,
});

/** Where a site's first native value leaves the value (`end` characters in) and where its next one takes it up again. */
export interface SplitPoint {
  readonly id: string;
  readonly name: string;
  readonly end: (length: number) => number;
  /** `end`, or 1 (P1-A): the next value continues the one-character beginning the first also ends with, not the longer one. */
  readonly resume?: number;
}

export const SPLITS: readonly SplitPoint[] = [
  { id: 'first', name: 'inside its first characters', end: () => 5 },
  { id: 'middle', name: 'at its middle', end: (length) => Math.floor(length / 2) },
  { id: 'end', name: 'near its end', end: (length) => length - 3 },
  { id: 'border', name: 'where the released part ends in a character the value also starts with', end: () => 6, resume: 1 },
];
/** The long value is released after 1,100 characters, under half of it; its middle and end are held. */
export const LONG_SPLITS: readonly SplitPoint[] = [
  { id: 'declared', name: 'after 1,100 characters', end: () => 1_100 }, SPLITS[1]!, SPLITS[2]!,
];
/** A PEM key's sixth character is not its first, so P1-A's border split has no site in it. */
export const PEM_SPLITS: readonly SplitPoint[] = SPLITS.slice(0, 3);

export type SplitStream = 'command_output' | 'unknown' | 'file_change_output';
type Natives = readonly [first: string, next: string];

/** One kind of call whose native values feed one public stream, and the text around the value at one of its sites. */
export interface SplitShape {
  readonly id: string;
  readonly name: string;
  readonly stream: SplitStream;
  readonly head: (site: string) => string;
  readonly tail: (site: string) => string;
  /** The call at `site`, carrying its two native values as OpenCode sends them. */
  readonly call: (site: string, natives: Natives) => readonly OpenCodeRecordedEvent[];
  /** A snapshot field mirrors the next value as a bounded summary, so only a key-length value fits it whole. */
  readonly summarized?: true;
}

const wire = (type: string, data: Readonly<Record<string, unknown>>, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data } });
const ids = (site: string) => ({ sessionID: OPENCODE_TEST_SESSION, assistantMessageID: `msg_split_${site}`, id: `call_split_${site}` });
const started = (site: string, name: string, input: Readonly<Record<string, unknown>>) => [
  wire('session.tool.input.started', { ...ids(site), name }), wire('session.tool.called', { ...ids(site), input, executed: true }),
];
const parts = (...texts: readonly string[]) => texts.map((text) => ({ type: 'text', text }));

export const SHAPES: readonly SplitShape[] = [
  { id: 'shell', name: 'a shell result\'s text parts', stream: 'command_output',
    head: (site) => `Token for ${site}: `, tail: (site) => ` (${site})\n`,
    call: (site, natives) => [...started(site, 'shell', { command: `printenv TOKEN_${site}` }),
      wire('session.tool.success', { ...ids(site), content: parts(...natives), metadata: { status: 'completed', exit: 0 }, executed: true })] },
  { id: 'read', name: 'a read result\'s text parts', stream: 'unknown',
    head: (site) => `Read file notes/${site}.env, lines 1-2\n1: TOKEN=`, tail: (site) => `\n2: SITE=${site}`,
    call: (site, natives) => [...started(site, 'read', { path: `notes/${site}.env` }),
      wire('session.tool.success', { ...ids(site), content: parts(...natives), metadata: { truncated: false }, executed: false })] },
  // OpenCode 2.2.5 moves a shell to the background with a running result, and ends the call later.
  { id: 'background', name: 'a background shell\'s running result and the call\'s end', stream: 'command_output',
    head: (site) => `Command moved to the background (shell ID: sh_split_${site}): `, tail: (site) => ` (${site} interrupted)`,
    call: (site, [first, next]) => [...started(site, 'shell', { command: `serve --token-file ${site}` }),
      wire('session.tool.success', { ...ids(site), content: parts(first), metadata: { status: 'running', truncated: false, shellID: `sh_split_${site}` },
        executed: true }),
      wire('session.tool.failed', { ...ids(site), error: { type: 'aborted', message: next }, executed: true })] },
  { id: 'preview', name: 'a permission preview and the call\'s result parts', stream: 'unknown',
    head: (site) => `https://example.com/${site}?token=`, tail: (site) => ` was accepted (${site})`,
    call: (site, [first, next]) => [...started(site, 'webfetch', { format: 'markdown' }),
      wire('permission.asked', { id: `per_split_${site}`, sessionID: OPENCODE_TEST_SESSION, action: 'webfetch', resources: ['https://example.com/*'],
        save: ['https://example.com/*'], metadata: { url: first }, source: { type: 'tool', messageID: ids(site).assistantMessageID, id: ids(site).id } }),
      wire('permission.replied', { sessionID: OPENCODE_TEST_SESSION, requestID: `per_split_${site}`, reply: 'once' }, `permission:per_split_${site}`),
      wire('session.tool.success', { ...ids(site), content: parts(next), metadata: { truncated: false }, executed: false })] },
  { id: 'patch', name: 'several file diffs on one item', stream: 'file_change_output',
    head: (site) => `--- a/config/${site}.env\n+++ b/config/${site}.env\n@@ -1 +1 @@\n-TOKEN=\n+TOKEN=`,
    tail: (site) => `\n--- a/config/${site}.mode\n+++ b/config/${site}.mode\n@@ -1 +1 @@\n-MODE=draft\n+MODE=${site}\n`,
    call: (site, [first, next]) => [
      ...started(site, 'apply_patch', { patchText: `*** Begin Patch\n*** Update File: config/${site}.env\n*** Update File: config/${site}.mode\n*** End Patch` }),
      wire('session.tool.success', { ...ids(site), content: parts(`Success. Updated the following files:\nM config/${site}.env\nM config/${site}.mode`),
        metadata: { files: [{ file: `config/${site}.env`, status: 'modified', patch: first }, { file: `config/${site}.mode`, status: 'modified', patch: next }] },
        executed: false })] },
  // The item's summary mirrors the description, which the preview shows after the agent's name.
  { id: 'subagent', name: 'a subagent call\'s agent name and description in its preview, the description in its summary', stream: 'unknown',
    summarized: true, head: (site) => `agent-${site}-`, tail: (site) => ` (${site} plan)`,
    call: (site, [first, next]) => [...started(site, 'task', { subagent_type: first, description: next, prompt: `Plan ${site}.` }),
      wire('permission.asked', { id: `per_split_${site}`, sessionID: OPENCODE_TEST_SESSION, action: 'task', resources: [`task:${site}`],
        save: ['*'], metadata: {}, source: { type: 'tool', id: ids(site).id, messageID: ids(site).assistantMessageID } }),
      wire('permission.replied', { sessionID: OPENCODE_TEST_SESSION, requestID: `per_split_${site}`, reply: 'once' }, `permission:per_split_${site}`),
      wire('session.tool.success', { ...ids(site), content: [], metadata: {}, executed: true })] },
];

/** One call of a shape, its value split at a point. */
export interface SplitSite {
  readonly label: string;
  readonly shape: SplitShape;
  readonly point: SplitPoint;
}

export const splitSites = (shape: SplitShape, points: readonly SplitPoint[], prefix = ''): readonly SplitSite[] =>
  points.map((point) => ({ label: `${prefix}${shape.id}_${point.id}`, shape, point }));

/** The site's two native values for `value`: its beginning to `end` closing the first, the rest from `resume` opening the next. */
export function siteNatives({ label, shape, point }: SplitSite, value: string): Natives {
  const end = point.end(value.length);
  return [`${shape.head(label)}${value.slice(0, end)}`, `${value.slice(point.resume ?? end)}${shape.tail(label)}`];
}

/**
 * What the credential's replay publishes on the site's stream (D56's views): the stream holds the first value's
 * beginning, and the next value completes the credential, so it is replaced whole. Where the next value continues a
 * one-character beginning (P1-A), the longer beginning diverged, so only its first characters stay as written.
 */
export function siteStream({ label, shape, point }: SplitSite, credential: string, lineEnded = false): string {
  const end = point.end(credential.length);
  const tail = shape.tail(label);
  return `${shape.head(label)}${credential.slice(0, end - (point.resume ?? end))}${PLACEHOLDER}${lineEnded && tail.startsWith('\n') ? tail.slice(1) : tail}`;
}

/** What a field mirroring the site's next value alone shows: it begins inside the replaced credential. */
export function siteMirror({ label, shape }: SplitSite): string {
  return `${PLACEHOLDER}${shape.tail(label)}`;
}

/** Every site's split is real: neither native value carries the value whole, together they do, and a P1-A site ends in its first character. */
export function assertSplits(sites: readonly SplitSite[], value: string): void {
  for (const site of sites) {
    const natives = siteNatives(site, value);
    assert.ok(natives.every((text) => !text.includes(value)), `${site.label}: one native value carries the value whole`);
    assert.ok(natives.join('').includes(value), `${site.label}: the native values do not carry the value`);
    const end = site.point.end(value.length);
    const resume = site.point.resume ?? end;
    assert.ok(end > 0 && end < value.length, `${site.label}: the split falls outside the value`);
    assert.equal(value.slice(end - resume, end), value.slice(0, resume), `${site.label}: the first value does not end in the beginning the next continues`);
  }
}

/** The calls at every site, one after another. */
export const splitEvents = (sites: readonly SplitSite[], value: string): readonly OpenCodeRecordedEvent[] =>
  sites.flatMap((site) => site.shape.call(site.label, siteNatives(site, value)));

/** Each item's text on its site's stream, in the order the items began publishing there. */
export function siteTexts(outputs: readonly AgentProviderOutput[], stream: SplitStream): readonly string[] {
  const texts = new Map<string, string>();
  for (const output of outputs) {
    if (output.kind !== 'event' || output.event.type !== 'content.delta' || output.event.payload.streamKind !== stream) continue;
    texts.set(output.event.payload.itemId, (texts.get(output.event.payload.itemId) ?? '') + output.event.payload.delta);
  }
  return [...texts.values()];
}
