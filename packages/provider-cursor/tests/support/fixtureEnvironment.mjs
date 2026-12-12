// @ts-check
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { guardFixtureFiles } from './fixtureFiles.mjs';
import { hasAccountEnvironmentPath, isWithin, physicalPath } from './fixturePaths.mjs';

const marker = 'AGEN_AI_CURSOR_FIXTURE_HOME';
const accountKey = Symbol.for('agenai.cursor.test.accountHome');
const shellStartupVariables = new Set(['ZDOTDIR', 'BASH_ENV', 'ENV']);
/** @type {string} */
const accountHome = Reflect.get(globalThis, accountKey) ?? physicalPath(userInfo().homedir);
Reflect.set(globalThis, accountKey, accountHome);
export const fixtureScratchRoot = tmpdir();
assertFixtureScratch(fixtureScratchRoot);

/** @param {string} home */
function configEnvironment(home) {
  return {
    [marker]: home,
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_RUNTIME_DIR: join(home, 'runtime'),
    XDG_CONFIG_DIRS: join(home, '.config'),
    XDG_DATA_DIRS: join(home, '.local', 'share'),
    CURSOR_DATA_DIR: join(home, '.cursor'),
    CURSOR_SANDBOX_POLICY_DIR: join(home, '.cursor', 'sandbox-policies'),
  };
}

/** @param {string} directory */
function assertOutsideAccountHome(directory) {
  assert(isAbsolute(directory) && !isWithin(accountHome, physicalPath(directory)),
    'Cursor fixture home must be outside the operating system account home.');
}

/** @param {string} directory */
function assertFixtureScratch(directory) {
  assert(isAbsolute(directory) && !isWithin(accountHome, physicalPath(directory)),
    'Cursor fixture TMPDIR must be outside the operating system account home.');
}

/** @param {string | undefined} inherited */
function isolatedPath(inherited) {
  const entries = (inherited ?? '').split(delimiter).filter((entry) => {
    if (!isAbsolute(entry)) return false;
    try { return !isWithin(accountHome, physicalPath(entry)); }
    catch { return false; }
  });
  return entries.join(delimiter) || '/usr/bin:/bin';
}

/** @param {string} key @param {string | undefined} value */
function dropInheritedVariable(key, value) {
  return key.startsWith('XDG_') || shellStartupVariables.has(key) || hasAccountEnvironmentPath(accountHome, value);
}

/**
 * @param {string} home
 * @param {string} scratch
 * @param {NodeJS.ProcessEnv} inherited
 */
export function fixtureEnvironment(home, scratch, inherited = {}) {
  assert(isAbsolute(home), 'Cursor fixture home must be an absolute path.');
  assertOutsideAccountHome(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const config = configEnvironment(home);
  const env = { ...inherited, ...config, TMPDIR: scratch, PATH: isolatedPath(inherited.PATH ?? process.env.PATH) };
  for (const [key, value] of Object.entries(inherited)) {
    if (!Object.hasOwn(config, key) && key !== 'PATH' && key !== 'TMPDIR' && dropInheritedVariable(key, value)) {
      Reflect.deleteProperty(env, key);
    }
  }
  assertFixtureScratch(scratch);
  assert(!isWithin(physicalPath(home), physicalPath(scratch)), 'Cursor fixture TMPDIR must be outside HOME.');
  return env;
}

/** @param {ReturnType<typeof fixtureEnvironment>} env */
export function installFixtureEnvironment(env) {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(env, key) && dropInheritedVariable(key, process.env[key])) delete process.env[key];
  }
  Object.assign(process.env, env);
}

export function assertFixtureEnvironment() {
  const home = process.env[marker];
  assert(home, 'Cursor fixture must carry its isolated HOME to the child.');
  assertOutsideAccountHome(home);
  assert.equal(homedir(), home, 'Cursor fixture must resolve its isolated home.');
  const expected = configEnvironment(home);
  for (const key of Object.keys(process.env)) {
    assert(!key.startsWith('XDG_') || Object.hasOwn(expected, key), `Cursor fixture must isolate ${key}.`);
    assert(!shellStartupVariables.has(key), `Cursor fixture must clear ${key}.`);
  }
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(process.env[key], value, `Cursor fixture must isolate ${key}.`);
    assertOutsideAccountHome(value);
  }
  assertOutsideAccountHome(join(home, '.cursor', 'sdk'));
  assertOutsideAccountHome(join(home, '.cursor', 'plugins'));
  const scratch = process.env.TMPDIR;
  assert(scratch, 'Cursor fixture must isolate TMPDIR.');
  assertFixtureScratch(scratch);
  assert(!isWithin(physicalPath(home), physicalPath(scratch)), 'Cursor fixture TMPDIR must be outside HOME.');
}

export const fixtureEnvironmentPreload = import.meta.url;
if (process.env[marker] || process.env.AGEN_AI_CHECK_CURSOR_FIXTURE_ENV === '1') {
  assertFixtureEnvironment();
  guardFixtureFiles(accountHome);
}

export function protectFixtureHome() { return guardFixtureFiles(accountHome); }
