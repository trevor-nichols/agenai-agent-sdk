// ------------------------------------------------------------------------------------------------
//    homeGuardAccountHome.test.ts - The guard's account home: written paths, the stop, the fallback
// ------------------------------------------------------------------------------------------------
// Each case runs a child Node process under the guard and reads its exit status and output: the real
// home stays guarded beside a stand-in home (AGEN_AI_GUARD_ACCOUNT_HOME), which every other case points
// into; a path under a home as written is the home even when a link there leads to another volume; a
// tripped guard closes everything outside the repository and the run's temporary root, a resolver's
// lookups above the checkout among them; and the home `os.userInfo()` reports (what code falls back to
// without HOME) is a throwaway one whose looks are counted and fail.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./support/homeGuard.ts', import.meta.url));
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const accountHome = (globalThis as Record<symbol, unknown>)[Symbol.for('agen-ai.accountHome')] as { account: string };
const run = (source: string, inherited: readonly string[] = [], { with: loaded = guard, cwd = packageRoot, tsx = true } = {}) =>
  spawnSync('/usr/bin/env', [...inherited, process.execPath, '--import', loaded, ...(tsx ? ['--import', 'tsx'] : []), '--input-type=module', '-e', source],
    { cwd, env: process.env, encoding: 'utf8', timeout: 30_000 });
const attempt = `const attempt = (operation) => { try { operation(); return 'open'; } catch { return 'refused'; } };`;

function scratch(t: test.TestContext): string {
  const root = realpathSync(mkdtempSync('/tmp/agen-ai-guard-account-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

for (const supplied of [false, true]) {
  test(`the real home${supplied ? ', a stand-in beside it,' : ''} is guarded: a file read under it, even one the code swallows, fails the test process`, (t) => {
    // A value naming the real home is refused first, and the read is only tried once it was: a guard that no longer kept the real
    // home would see neither.
    const real = JSON.stringify(join(accountHome.account, '.agen-ai-guard-probe'));
    const result = run(`import { spawnSync } from 'node:child_process'; import { readFileSync } from 'node:fs';
      let guarded = false;
      try { spawnSync('/usr/bin/true', [], { env: { ...process.env, AGEN_AI_GUARD_NAMED: ${real} } }); } catch { guarded = true; }
      if (guarded) try { readFileSync(${real}); } catch {}
      process.stdout.write(String(guarded));`, supplied ? [`AGEN_AI_GUARD_ACCOUNT_HOME=${scratch(t)}`] : []);
    assert.equal(result.stdout, 'true', result.stderr);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Tests reached the real home[\s\S]*readFileSync .*\.agen-ai-guard-probe/u);
  });
}

test('a credential directory in the account home linked to another volume is still the home', (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  mkdirSync(join(root, 'volume', 'aws'), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(root, 'volume', 'aws', 'credentials'), 'test-value-elsewhere\n');
  symlinkSync(join(root, 'volume', 'aws'), join(home, '.aws'));
  const linked = JSON.stringify(join(home, '.aws', 'credentials'));
  const target = JSON.stringify(join(root, 'volume', 'aws', 'credentials'));
  const read = run(`import { readFileSync } from 'node:fs'; try { readFileSync(${linked}); } catch {}`, [`AGEN_AI_GUARD_ACCOUNT_HOME=${home}`]);
  assert.notEqual(read.status, 0);
  assert.match(read.stderr, /Tests reached the real home[\s\S]*\.aws\/credentials/u);
  const elsewhere = run(`import { readFileSync } from 'node:fs'; process.stdout.write(readFileSync(${target}, 'utf8'));`, [`AGEN_AI_GUARD_ACCOUNT_HOME=${home}`]);
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
  assert.equal(elsewhere.stdout, 'test-value-elsewhere\n', 'the volume itself, named there, is not the home');
});

test('once the guard trips, a read outside the repository and the run\'s temporary root is refused too, and those stay open', (t) => {
  const root = scratch(t);
  mkdirSync(join(root, 'home'));
  writeFileSync(join(root, 'credentials'), 'test-value-after\n');
  const probe = JSON.stringify(join(root, 'home', '.agen-ai-guard-probe'));
  const after = JSON.stringify(join(root, 'credentials'));
  const result = run([
    `import { readFileSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';`,
    `const attempt = (read) => { try { read(); return 'open'; } catch { return 'refused'; } };`,
    `const before = attempt(() => readFileSync(${after}));`,
    `try { readFileSync(${probe}); } catch {}`,
    `const elsewhere = attempt(() => readFileSync(${after}));`,
    `const temporary = attempt(() => writeFileSync(join(tmpdir(), 'kept'), 'x'));`,
    `const repository = attempt(() => readFileSync('package.json'));`,
    `process.stdout.write(JSON.stringify({ before, elsewhere, temporary, repository }));`,
  ].join('\n'), [`AGEN_AI_GUARD_ACCOUNT_HOME=${join(root, 'home')}`]);
  assert.notEqual(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { before: 'open', elsewhere: 'refused', temporary: 'open', repository: 'open' });
  assert.match(result.stderr, /readFileSync .*credentials after the guard tripped/u);
});

test('once the guard trips, a resolver walking up from a checkout in the home is refused what it was open to: a package manifest in an ancestor\'s node_modules, and metadata above the checkout', (t) => {
  // A checkout in a stand-in home, with this guard in its place and a package in the node_modules of the folder above it.
  const home = join(scratch(t), 'home');
  const checkout = join(home, 'work', 'checkout');
  const support = join(checkout, 'packages', 'ai', 'provider-claude-code', 'tests', 'support');
  mkdirSync(support, { recursive: true });
  writeFileSync(join(checkout, 'pnpm-workspace.yaml'), 'packages: []\n');
  writeFileSync(join(checkout, 'package.json'), '{ "name": "agen-ai-guard-checkout", "type": "module" }\n');
  copyFileSync(guard, join(support, 'homeGuard.ts'));
  const manifest = join(home, 'work', 'node_modules', 'agen-ai-guard-ancestor', 'package.json');
  mkdirSync(join(manifest, '..'), { recursive: true });
  writeFileSync(manifest, '{ "name": "agen-ai-guard-ancestor" }\n');
  // The manifest read as a resolver reads it (a read that opens the file itself), its metadata, and a folder above the checkout.
  const lookups = (label: string) => `const ${label} = { manifest: await Promise.resolve().then(() => readFile(${JSON.stringify(manifest)})).then(() => 'open', () => 'refused'),
    metadata: attempt(() => statSync(${JSON.stringify(manifest)})), above: attempt(() => statSync(${JSON.stringify(join(home, 'work'))})) };`;
  const result = run([`import { readFileSync, statSync } from 'node:fs'; import { readFile } from 'node:fs/promises';`, attempt, lookups('before'),
    `try { readFileSync(${JSON.stringify(join(home, '.agen-ai-guard-probe'))}); } catch {}`, lookups('after'),
    `process.stdout.write(JSON.stringify({ before, after }));`].join('\n'),
  [`AGEN_AI_GUARD_ACCOUNT_HOME=${home}`], { with: join(support, 'homeGuard.ts'), cwd: checkout, tsx: false });
  assert.notEqual(result.status, 0);
  assert.notEqual(result.stdout, '', result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { before: { manifest: 'open', metadata: 'open', above: 'open' },
    after: { manifest: 'refused', metadata: 'refused', above: 'refused' } }, result.stderr);
  assert.match(result.stderr, /readFile .*agen-ai-guard-ancestor\/package\.json after the guard tripped/u);
});

test('the account home os.userInfo() reports is throwaway and outside the real home, and every look into it is counted and fails the test process', () => {
  const result = run([
    `import { readFileSync } from 'node:fs'; import { userInfo } from 'node:os'; import { join } from 'node:path';`,
    `const home = userInfo().homedir;`,
    `try { readFileSync(join(home, '.aws', 'credentials')); } catch {}`,
    `const { reads } = globalThis[Symbol.for('agen-ai.accountHome')];`,
    `process.stdout.write(JSON.stringify({ home, reads: [...reads] }));`,
  ].join('\n'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Tests looked into the account home code falls back to without HOME[\s\S]*\.aws\/credentials/u);
  const { home, reads } = JSON.parse(result.stdout) as { home: string; reads: string[] };
  assert.ok(!(home + sep).startsWith(accountHome.account + sep), `${home} is outside the real home`);
  assert.ok(home.startsWith(tmpdir() + sep), `${home} is in the run's temporary root, which the child shares`);
  const credentials = join(home, '.aws', 'credentials');
  assert.ok(reads.includes(`readFileSync ${credentials}`), reads.join('\n'));
  assert.deepEqual(new Set(reads.map((read) => read.slice(read.indexOf(' ') + 1))), new Set([credentials]));
});
