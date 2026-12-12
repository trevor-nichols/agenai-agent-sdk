// ------------------------------------------------------------------------------------------------
//                configurationDifferential.test.ts - The installed OpenCode's own resolution, against the provider's (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeLoadedDocuments } from '../src/node/configurationLearning.js';
import { openCodeConfigurationScene, openCodeGuardAfter, type OpenCodeConfigurationScene } from './support/configurationScene.js';
import { launchLoopbackOnly } from './support/loopbackLaunch.js';
import { installedOpenCode } from './support/signInVariables.js';

const binary = installedOpenCode();
const PASSWORD = 'differential-password';

/** What the installed OpenCode reports (`GET /api/config`) for the scene, launched as the provider launches it, loopback its only network. */
async function reported(scene: OpenCodeConfigurationScene): Promise<unknown> {
  const { child, reach } = launchLoopbackOnly(binary!, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: scene.project, detached: true,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...scene.env, OPENCODE_PASSWORD: PASSWORD }, stdio: ['ignore', 'pipe', 'pipe'] }, [scene.root]);
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error('OpenCode did not listen')), 30_000);
      for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        const found = /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(text);
        if (found) { clearTimeout(timer); resolve(found[1]!); }
      });
    });
    const url = new URL('/api/config', await reach(origin));
    url.searchParams.set('location[directory]', scene.project);
    const answer = await fetch(url, { headers: { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}` } });
    return await answer.json();
  } finally {
    try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* already gone */ }
  }
}

/** Every string a value holds, map keys included. */
function strings(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) for (const entry of value) strings(entry, found);
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      found.push(key);
      strings(entry, found);
    }
  }
  return found;
}

test('the installed OpenCode reports the recorded shapes, resolves every reference to the value the provider evaluates, and an '
  + 'attached reading never claims complete protection while a launched one protects more', {
  skip: binary === undefined && 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY (a copy outside the real home)', timeout: 60_000 }, async () => {
  const scene = openCodeConfigurationScene();
  try {
    const live = await reported(scene);
    assert.deepEqual(live, scene.report, 'OpenCode\'s report shapes changed since the recording: update the fixture and the attach reading');
    const texts = strings(live);
    const documents = await openCodeLoadedDocuments(live, { directory: scene.project, launched: { env: scene.env, cwd: scene.project } });
    const evaluated = documents.flatMap((document) => document.evaluated?.references ?? []);
    assert.ok(evaluated.length > 20, `${evaluated.length} references`);
    // A reference has one form or two (as the environment holds it, and as OpenCode's parser decodes it): OpenCode used one.
    const forms = new Map<string, string[]>();
    documents.forEach((document, index) => {
      for (const { position, substitution } of document.evaluated?.references ?? []) {
        const key = `${index} ${position.path.join('/')} ${substitution.kind}:${substitution.name}`;
        forms.set(key, [...forms.get(key) ?? [], substitution.value]);
      }
    });
    for (const [key, values] of forms) {
      if (values.some(Boolean)) assert.ok(values.some((value) => value && texts.some((text) => text.includes(value))), key);
    }
    const [spawned, attached] = [await openCodeGuardAfter({ ...scene, report: live }, 'spawn'), await openCodeGuardAfter({ ...scene, report: live }, 'attach')];
    // Escapes: decoded where the document's verbatim substitution parses, raw in the inline document, where it does not.
    for (const value of ['pa\tss-value-0000', 'uniAcode-value-01', 'back\\slash/value-01', 'quo"ted-value-0001', 'pa\\tss-value-0000']) {
      assert.ok(texts.includes(value), `OpenCode reported ${JSON.stringify(value)}`);
      assert.equal(spawned.redact(`<${value}>`), '<[REDACTED]>', JSON.stringify(value));
    }
    const missed = evaluated.map(({ substitution }) => substitution.value)
      .filter((value) => value.trim().length >= 8 && spawned.redact(value) !== value && attached.redact(value) === value);
    if (missed.length > 0) assert.equal(attached.protection().status, 'incomplete');
  } finally {
    scene.dispose();
  }
});
