// ------------------------------------------------------------------------------------------------
//                controlledInstructions.test.ts - Private Grok rule and owned session context
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ControlError } from '@agen-ai/provider-kit';

import { bindInstructions, validInstructions } from '../src/node/controls/instructions.js';

const text = 'Private rule. "quoted": exact ✨\n';
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const refused = (code: string, phase: string) => (error: unknown) => {
  assert.ok(error instanceof ControlError);
  assert.equal(error.reason.code, code);
  assert.equal(error.reason.phase, phase);
  assert.equal(error.reason.field, 'instructionFiles');
  assert.doesNotMatch(error.message + JSON.stringify(error), /private|rule|grok-instructions|prompt_context/iu);
  return true;
};

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-instructions-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cwd = join(home, "lane !'()*%");
  const profile = join(home, 'profile');
  const rules = join(home, 'rules');
  for (const path of [home, cwd, profile, rules]) mkdirSync(path, { mode: 0o700 });
  const file = join(rules, 'rule.md');
  writeFileSync(file, text, { mode: 0o600 });
  const input = { file, sha256: digest(text) };
  const bind = () => bindInstructions(input, cwd, home, profile);
  const bucket = join(profile, 'sessions', encodeURIComponent(home) + '%2Flane%20%21%27%28%29%2A%25');
  const id = randomUUID();
  const session = join(bucket, id);
  const context = join(session, 'prompt_context.json');
  const rule = { file_path: file, file_name: 'rule.md', source: 'configured', content: text };
  const body = {
    version: 1, audience: 'primary', working_directory: cwd, memory_v2_enabled: false,
    agents_md_files: [rule], unrelated: [{ native: 'preserved' }],
  };
  function publish(value = JSON.stringify(body, null, 2), directory = session) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    writeFileSync(join(directory, 'prompt_context.json'), value, { mode: 0o600 });
  }
  return { root, home, cwd, profile, rules, file, input, bind, bucket, id, session, context, rule, body, publish };
}

test('the private rule grant accepts exactly an ordinary absolute Markdown filename and a SHA-256 digest', t => {
  const { input, rules } = fixture(t);
  assert.equal(validInstructions(input), true);
  let reads = 0;
  for (const value of [
    null, [], { ...input, another: true }, { ...input, [Symbol()]: 'extra' },
    Object.defineProperty({ ...input }, 'hidden', { value: true }),
    { ...input, get file() { reads++; return input.file; } },
    { ...input, sha256: input.sha256.toUpperCase() }, { ...input, sha256: 'abc' },
    ...['rule.md', '/x/../rule.md', '/a//rule.md', join(rules, '.hidden.md'), join(rules, 'bad\n.md'),
      join(rules, 'settings.toml')].map(file => ({ ...input, file })),
  ]) assert.equal(validInstructions(value), false);
  assert.equal(reads, 0);
});

test('the rule must be alone, privately owned and disjoint from workspace and state', t => {
  const { rules, file, cwd, home, profile, input, bind } = fixture(t);
  const blocked = refused('unavailable', 'discover');
  const extra = join(rules, 'another.txt');
  writeFileSync(extra, 'other');
  assert.throws(bind, blocked);
  rmSync(extra);
  chmodSync(rules, 0o755);
  assert.throws(bind, blocked);
  chmodSync(rules, 0o700);
  chmodSync(file, 0o644);
  assert.throws(bind, blocked);
  chmodSync(file, 0o600);
  for (const directory of [cwd, profile, join(home, '.grok')]) {
    const nested = join(directory, 'rules');
    mkdirSync(nested, { recursive: true, mode: 0o700 });
    const copy = join(nested, 'other.md');
    writeFileSync(copy, text, { mode: 0o600 });
    assert.throws(() => bindInstructions({ ...input, file: copy }, cwd, home, profile), blocked);
  }
  const alias = join(home, 'alias');
  symlinkSync(rules, alias);
  assert.throws(() => bindInstructions({ ...input, file: join(alias, 'rule.md') }, cwd, home, profile), blocked);
  const link = join(home, 'link');
  linkSync(file, link);
  assert.throws(bind, blocked);
  rmSync(file);
  symlinkSync(link, file);
  assert.throws(bind, blocked);
});

test('the source must match the captured digest and round-trip through native rule extraction', t => {
  const { file, input, bind } = fixture(t);
  const blocked = refused('unavailable', 'discover');
  writeFileSync(file, 'different');
  assert.throws(bind, blocked);
  for (const bytes of ['', ' leading', '---\nname: unsafe\n---\nrule', '\ufeffrule', 'nul\0', Buffer.of(0xff),
    Buffer.alloc(65537, 65)]) {
    input.sha256 = digest(bytes);
    writeFileSync(file, bytes);
    assert.throws(bind, blocked);
  }
  const limit = Buffer.alloc(65536, 65);
  writeFileSync(file, limit);
  input.sha256 = digest(limit);
  const bound = bind();
  input.sha256 = digest('new');
  bound.check();
  writeFileSync(file, 'new');
  assert.throws(bound.check, refused('stale', 'open'));
});

test('source revalidation detects a byte-identical replacement and a later unapproved neighbor', t => {
  const { home, file, bind, rules } = fixture(t);
  const bound = bind();
  renameSync(file, join(home, 'old.md'));
  writeFileSync(file, text, { mode: 0o600 });
  assert.throws(bound.check, refused('stale', 'open'));
  const replacement = bind();
  writeFileSync(join(rules, '.extra'), 'unexpected');
  assert.throws(replacement.begin, refused('stale', 'open'));
});

test('only a fresh exact session can corroborate the configured file, including across successive launches', t => {
  const { bind, id, session, bucket, publish } = fixture(t);
  const bound = bind();
  const open = bound.begin();
  publish();
  // Grok writes its JSON with the native umask inside the private profile.
  chmodSync(bucket, 0o755);
  chmodSync(session, 0o755);
  chmodSync(join(session, 'prompt_context.json'), 0o644);
  const check = open(id);
  check();
  assert.throws(() => open(id), refused('reused', 'open'));
  assert.throws(() => bound.begin()(id), refused('mismatch', 'open'));
  const trial = bound.begin();
  const next = randomUUID();
  publish(undefined, join(bucket, next));
  trial(next)();
  check();
  const reused = bound.begin();
  const renamed = randomUUID();
  renameSync(session, join(bucket, renamed));
  assert.throws(() => reused(renamed), refused('mismatch', 'open'));
});

test('a caller reservation must be vacant before launch and match the newly opened session', t => {
  const { bind, id, publish } = fixture(t);
  const bound = bind();
  const claimed = bound.begin(id);
  const different = bound.begin(randomUUID());
  publish();
  claimed(id)();
  assert.throws(() => different(id), refused('mismatch', 'open'));
  assert.throws(() => bound.begin(id), refused('stale', 'open'));
  assert.throws(() => bound.begin('../' + id), refused('stale', 'open'));
});

test('a missing or partial native context reports incomplete evidence, and never searches other sessions', t => {
  const { bind, id, bucket, publish, body } = fixture(t);
  const bound = bind();
  const first = bound.begin();
  const second = bound.begin();
  publish(JSON.stringify({ ...body, agents_md_files: undefined }));
  assert.throws(() => first(id), refused('incomplete', 'open'));
  publish();
  assert.throws(() => second(randomUUID()), refused('incomplete', 'open'));
  assert.throws(() => bound.begin()('../' + id), refused('mismatch', 'open'));
  const third = bound.begin();
  const fresh = randomUUID();
  publish(undefined, join(bucket, fresh));
  const check = third(fresh);
  rmSync(join(bucket, fresh, 'prompt_context.json'));
  assert.throws(check, refused('incomplete', 'send'));
});

test('the native evidence must be unambiguous, bounded, primary, and contain only the approved configured rule', t => {
  const { bind, id, body, rule, publish, session } = fixture(t);
  const bound = bind();
  const valid = JSON.stringify(body);
  const samples = [
    'invalid private data', ' '.repeat(1024 * 1024) + valid,
    valid.replace('"version":', '"ver\\u0073ion":2,"version":'),
    valid.replace('"source":', '"source":"home","source":'),
    ...[
      { version: 2 }, { audience: 'child' }, { working_directory: '/foreign' }, { session_id: randomUUID() },
      { agents_md_files: [] }, { agents_md_files: [rule, rule] },
      ...[{ file_path: '/other' }, { file_name: 'other.md' }, { content: 'changed' }, { source: 'project' }]
        .map(change => ({ agents_md_files: [{ ...rule, ...change }] })),
    ].map(change => JSON.stringify({ ...body, ...change })),
  ];
  for (const sample of samples) {
    const open = bound.begin();
    publish(sample);
    assert.throws(() => open(id), refused('mismatch', 'open'));
    rmSync(session, { recursive: true });
  }
});

test('an altered saved context or a different inode with identical bytes invalidates the final check', t => {
  for (const changed of [true, false]) {
    const { bind, id, context, body, publish } = fixture(t);
    const open = bind().begin();
    publish();
    const check = open(id);
    renameSync(context, context + '.prior');
    publish(changed ? JSON.stringify({ ...body, unrelated: [] }) : undefined);
    assert.throws(check, refused('mismatch', 'send'));
  }
});

test('storage symlinks, multiple links, and untrusted writers cannot attest private instructions', t => {
  for (const change of ['bucket', 'session', 'context', 'hardlink', 'writer']) {
    const { bind, id, context, session, bucket, publish } = fixture(t);
    const bound = bind();
    const open = bound.begin();
    publish();
    if (change === 'hardlink') linkSync(context, context + '.other');
    else if (change === 'writer') chmodSync(context, 0o666);
    else {
      const path = change === 'session' ? session : change === 'bucket' ? bucket : context;
      renameSync(path, path + '.real');
      symlinkSync(path + '.real', path);
    }
    assert.throws(() => open(id), refused('mismatch', 'open'));
    if (change === 'bucket' || change === 'session') assert.throws(bound.begin, refused('stale', 'open'));
  }
});

test('a hashed cwd or an excessive existing session inventory refuses before use', t => {
  const { input, bind, home, profile, bucket } = fixture(t);
  const long = join(home, 'x'.repeat(245));
  mkdirSync(long, { mode: 0o700 });
  assert.throws(() => bindInstructions(input, long, home, profile), refused('unsupported', 'discover'));
  mkdirSync(bucket, { mode: 0o700, recursive: true });
  for (let i = 0; i <= 1024; i++) writeFileSync(join(bucket, String(i)), '');
  assert.throws(bind().begin, refused('stale', 'open'));
});
