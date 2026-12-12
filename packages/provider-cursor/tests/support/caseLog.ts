// ------------------------------------------------------------------------------------------------
//                caseLog.ts - Executed and skipped cell identities for the lane coverage proof
// ------------------------------------------------------------------------------------------------

import { appendFileSync } from 'node:fs';
import type { TestContext } from 'node:test';

// With AGEN_AI_CASE_LOG=<path> set, every executed cell of an instrumented test appends one JSON
// line naming it, with its ordered probes and expected outcomes, and every skipped cell appends its
// identity marked skipped. Lines are written once, when the test file's process exits.
// coverageProof.ts compares a lane's lines with a baseline.
const path = process.env.AGEN_AI_CASE_LOG;
const lines: string[] = [];
const ordinals = new WeakMap<TestContext, number>();
if (path) process.once('exit', () => { if (lines.length) appendFileSync(path, lines.join('')); });

// The ordinal of a test's next cell, counted whether or not the running lane executes that cell.
export function nextCell(t: TestContext) {
  const n = ordinals.get(t) ?? 0;
  ordinals.set(t, n + 1);
  return n;
}

type Identity = Readonly<Record<string, unknown>>;
export function logCell(t: TestContext, identity: Identity | (() => Identity), skipped = false) {
  if (!path) return;
  const fields = typeof identity === 'function' ? identity() : identity;
  lines.push(JSON.stringify({ test: t.fullName, ...fields, ...(skipped ? { skipped: true } : {}) }) + '\n');
}

// Fixture material generated afresh each run, such as a private key, is logged by a stable label:
// each run of 16 or more of its characters becomes <label from+length>. A text holds one such
// value, the one with its longest run; keys share their framing, so only that value labels runs.
const labels: (readonly [string, string])[] = [];
export function labelCaseText(value: string, label: string) {
  if (path) labels.push([value, label]);
}

function runAt(text: string, at: number, value: string) {
  let length = 0;
  while (at + length < text.length && value.includes(text.slice(at, at + length + 1))) length++;
  return length;
}

export function caseText(text: string) {
  let owner: { value: string; label: string; run: number } | undefined;
  for (const [value, label] of labels) {
    let run = 0;
    for (let at = 0; at < text.length; at++) run = Math.max(run, runAt(text, at, value));
    if (run >= 16 && (!owner || run > owner.run)) owner = { value, label, run };
  }
  if (!owner) return text;
  let out = '';
  for (let at = 0; at < text.length;) {
    const length = runAt(text, at, owner.value);
    if (length >= 16) {
      out += `<${owner.label} ${owner.value.indexOf(text.slice(at, at + length))}+${length}>`;
      at += length;
    } else out += text[at++];
  }
  return out;
}
