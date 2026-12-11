// ------------------------------------------------------------------------------------------------
//                fittedPublication.test.ts - Audit fitted text across public Cursor ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, fakeKey, open, sessionInput, turn } from './support.js';
import { fixtureEnvironmentPreload } from './support/fixtureEnvironment.mjs';
import { childFixtureEnvironment } from './support/isolatedHome.mjs';
import { recordings } from './support/recordings.js';

const directory = fileURLToPath(new URL('../', import.meta.url));
const probeArgument = '--inspect-cursor-fitting';
const observationKey = Symbol.for('cursor.test.fitted-publication');
const trace = globalThis as typeof globalThis & { [observationKey]?: Set<string> };

const structural = new Set(['kind', 'type', 'category', 'source', 'providerKey', 'protocolVersion', 'delivery', 'mediaType',
  'itemKind', 'streamKind', 'status', 'owner', 'code', 'reasonCode', 'role', 'reason', 'outcome', 'changeKind', 'digest', 'algorithm',
  'method', 'scope', 'fieldKind', 'key', 'fieldKey', 'currentValue', 'applicationTiming', 'toolName', 'serverName', 'component', 'operation',
  'authSource', 'compatibility', 'truncationReason', 'containedIn']);

async function audit() {
  const fitted = trace[observationKey] = new Set();
  const authored = new Set(['Cursor default (Auto)']);
  const source = join(directory, 'src');
  const nodeModules = join(source, 'node');
  const authoredModules = [join(source, 'capabilities.ts'), ...(await readdir(nodeModules))
    .filter((name) => name.endsWith('.ts')).map((name) => join(nodeModules, name))];
  for (const filename of authoredModules) {
    const code = ts.createSourceFile(filename, await readFile(filename, 'utf8'), ts.ScriptTarget.Latest);
    function visit(node: ts.Node): void {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) authored.add(node.text);
      ts.forEachChild(node, visit);
    }
    visit(code);
  }
  const coverage = new Map<string, number>();
  const unmatched = new Set<string>();
  function check(port: string, value: unknown, path: readonly string[] = []) {
    if (typeof value === 'string') {
      const field = path.at(-1)!;
      const connectionDescription = path.slice(-3).join('.') === 'error.context.status';
      if (!connectionDescription && (structural.has(field) || /(?:^id$|Id$|Ids$|At$)/u.test(field)
        || path.includes('providerRefs') || path.includes('digest'))) return;
      if (!fitted.has(value) && !authored.has(value)) unmatched.add(`${port} ${path.join('.')}: ${JSON.stringify(value)}`);
      coverage.set(port, (coverage.get(port) ?? 0) + 1);
    } else if (value instanceof Uint8Array) {
      check(port, Buffer.from(value).toString('utf8'), [...path, 'bytes']);
    } else if (Array.isArray(value)) {
      for (const entry of value) check(port, entry, path);
    } else if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        if (key === 'data' && 'source' in value && value.source === 'cursor.native_identifiers') continue;
        check(port, entry, [...path, key]);
      }
    }
  }
  for (const recording of recordings) for (const ordered of [false, true]) {
    fitted.clear();
    let loggedIn = false;
    let failLogin = false;
    let failCatalog = false;
    const wire = createScriptedCursorSdk({ ...recording, rows: [
      ...recording.rows,
      { source: 'message', payload: { type: 'system', agent_id: recording.agentId,
        run_id: recording.result.id, futureField: 'native diagnostic fixture' } },
    ] }, { ordered });
    const diagnostics: unknown[] = [];
    const { registry, instance } = await open({ credentials: 'harness-login', extraSecretValues: [fakeKey],
      sdk: async () => ({
        ...wire, Cursor: { ...wire.Cursor, models: { async list(options) {
          if (failCatalog) throw new Error(`Native model diagnostic ${fakeKey}`);
          return wire.Cursor.models.list(options);
        } }, auth: {
          async status() { return loggedIn ? { status: 'logged-in', backendUrl: process.env.CURSOR_BACKEND_URL ?? 'https://api2.cursor.sh' }
            : { status: 'logged-out' }; },
          async login(options) {
            if (failLogin) throw new Error(`Native login error ${fakeKey}`, { cause: new Error('Fitter login cause') });
            options?.onLoginUrl?.('https://cursor.com/activate?method=fixture');
            loggedIn = true;
            return { apiKey: 'new-fixture-key-for-fitter', apiKeyExpiresAtMs: Date.now() + 60_000 };
          },
          async logout() { loggedIn = false; },
        } },
      }), onDiagnostic(value) { diagnostics.push(value); },
    });
    try {
      check('readiness', await registry.checkReadiness(definition.instanceId));
      check('catalog', await instance.configuration!.listConfiguration());
      check('auth state', await instance.authenticationState!.read());
      const auth = instance.adapter.authentication;
      assert(auth.kind === 'supported');
      check('auth flow', await collect(auth.start({ attemptId: 'attempt:fitter-probe', flow: 'browser' })));
      check('quota', instance.accountQuota);
      assert.equal(instance.accountQuota.kind, 'unsupported');
      failCatalog = true;
      check('readiness', await registry.checkReadiness(definition.instanceId));
      failCatalog = false;
      const session = await instance.adapter.createSession(sessionInput);
      if (session.configuration.kind === 'selectable') check('catalog', await session.configuration.listConfiguration());
      const outputs = await collect(session.startTurn(turn).outputs);
      check('turn output', outputs);
      check('auth result', await auth.signOut?.());
      failLogin = true;
      check('auth flow', await collect(auth.start({ attemptId: 'attempt:fitter-failure', flow: 'browser' })));
      check('diagnostics', diagnostics);
    } finally { await registry.dispose(); }
  }
  assert.deepEqual([...unmatched], [], 'display strings without a fitted or provider-authored source');
  for (const port of ['readiness', 'catalog', 'auth flow', 'turn output']) assert((coverage.get(port) ?? 0) > 0, port);
  process.stdout.write(JSON.stringify([...coverage]) + '\n');
}

if (process.argv.includes(probeArgument)) {
  await audit();
} else test('every display string on the recorded provider ports has a fitted or provider-authored source', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'cursor-fitter-audit-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  let root = dirname(directory.replace(/\/$/u, ''));
  while (!existsSync(join(root, 'pnpm-workspace.yaml'))) root = dirname(root);
  const candidate = join(scratch, relative(root, directory));
  await cp(join(directory, 'src'), join(candidate, 'src'), { recursive: true });
  await cp(join(directory, 'tests', 'support'), join(candidate, 'tests', 'support'), { recursive: true });
  for (const file of ['tests/support.ts', 'tests/fittedPublication.test.ts', 'package.json', 'tsconfig.json']) {
    await cp(join(directory, file), join(candidate, file));
  }
  for (const file of ['package.json', 'tsconfig.base.json', 'pnpm-workspace.yaml']) {
    await cp(join(root, file), join(scratch, file));
  }
  await symlink(join(root, 'node_modules'), join(scratch, 'node_modules'));
  await symlink(join(directory, 'node_modules'), join(candidate, 'node_modules'));
  const guard = join(candidate, 'src', 'node', 'textGuard.ts');
  const source = await readFile(guard, 'utf8');
  // Instrument the isolated copy. The production display interface never
  // accepts a provenance override or exposes its users' protected values.
  assert(source.includes('export function fitCursorText('));
  await writeFile(guard, source.replace('export function fitCursorText(', 'function fitSource(') + `
export function fitCursorText(...input: Parameters<typeof fitSource>) {
  const result = fitSource(...input);
  Reflect.get(globalThis, Symbol.for('cursor.test.fitted-publication'))?.add(result.text);
  return result;
}
`);
  const env: NodeJS.ProcessEnv = childFixtureEnvironment(process.env, process.env.HOME, scratch);
  delete env.CURSOR_API_KEY;
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const execute = promisify(execFile);
  await execute('git', ['init', '--quiet', '--template='], { cwd: scratch, env });
  const { stdout } = await execute(process.execPath,
    ['--import', fixtureEnvironmentPreload, '--import', 'tsx', join(candidate, 'tests', 'fittedPublication.test.ts'), probeArgument],
    { cwd: candidate, env, timeout: 45_000 });
  assert.deepEqual(JSON.parse(stdout), [
    ['readiness', 80], ['catalog', 520], ['auth flow', 60], ['turn output', 642], ['diagnostics', 20],
  ]);
  t.diagnostic(`fitted or authored fields by public port ${stdout.trim()}`);
});
