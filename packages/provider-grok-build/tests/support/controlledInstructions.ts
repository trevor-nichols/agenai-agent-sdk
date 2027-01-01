// ------------------------------------------------------------------------------------------------
//                controlledInstructions.ts - Owned Grok session snapshots and private instruction files
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { GrokBuildControlSelection } from '../../src/index.js';
import type { Discover, Dispatch, Prepare, UpdateTrial } from './controlledUpdatePolicy.js';

const field = 'instructionFiles';
const contents = 'Use this workspace only.';
const changed = 'Unapproved instruction';
const sha256 = createHash('sha256').update(contents).digest('hex');
const sent = { kind: 'sent', field, destination: 'paths.extra_rule_dirs', value: 'registered', timing: 'before_input' };
const reported = { kind: 'reported', field, source: 'prompt_context.json', value: 'registered', timing: 'before_input' };

type Fault = 'missing context' | 'missing entry' | 'extra entry' | 'changed entry' | 'drift';
function fixture(t: TestContext, fault?: Fault, failProbe = false, withWeb = false) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-private-rules-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'rules.md');
  writeFileSync(file, contents, { mode: 0o600, flag: 'wx' });
  const contexts: string[] = [];
  const trial: UpdateTrial = {
    profileText: '[paths]\nextra_rule_dirs = ' + JSON.stringify([dir]) + '\n' + (withWeb ? '[features]\nweb_fetch = false\n' : ''),
    approvedSettings: { profile: { instructionFiles: { file, sha256 }, ...(withWeb && { webSettings: { webFetch: false } }) } },
    preferences: { instructionFiles: 'registered', ...(withWeb && { webSettings: 'registered' }) },
    onNewSession({ homePath, cwd, id, probe }) {
      const local = failProbe === probe ? fault : undefined;
      if (local === 'missing context') return;
      const directory = join(homePath, 'sessions', encodeURIComponent(cwd), id);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, 'prompt_context.json');
      const files = [{ file_path: file, content: contents, source: 'configured' }];
      if (local === 'extra entry') files.push({ ...files[0]!, file_path: join(dir, 'extra.md') });
      if (local === 'missing entry') files.length = 0;
      if (local === 'changed entry') files[0]!.content = changed;
      writeFileSync(path, JSON.stringify({
        version: 1, audience: 'primary', working_directory: cwd, memory_v2_enabled: false, agents_md_files: files,
      }), { mode: 0o600, flag: 'wx' });
      contexts.push(path);
    },
    ...(fault === 'drift' && { beforeInput() { appendFileSync(contexts[1]!, '\n'); } }),
  };
  function assertPrivate(value: unknown) {
    const output = JSON.stringify(value);
    for (const secret of [dir, contents, changed, sha256, 'rules.md', 'extra.md', ...contexts]) assert.equal(output.includes(secret), false);
  }
  return { trial, contexts, assertPrivate };
}

export function testControlledInstructions(
  discover: Discover, prepare: Prepare, dispatch: Dispatch, selection: GrokBuildControlSelection,
) {
  for (const apiKey of [true, false]) {
    const route = apiKey ? 'api-key' : 'harness-login';
    test(route + ' verifies separate primary contexts on the discovery and approved Grok sessions', async t => {
      const { trial, contexts, assertPrivate } = fixture(t, undefined, false, apiKey);
      const { peer, result } = await dispatch(t, { ...trial, apiKey, reserved: apiKey }, true);
      assert.equal(result.runtime?.route, route);
      assert.equal(result.schemaRevision, 6);
      assert.equal(contexts.length, 2);
      assert.notEqual(contexts[0], contexts[1]);
      assert.equal(result.fields.find(row => row.field === field)?.outcome, 'matched');
      assert.deepEqual(result.observations.filter(fact => 'field' in fact && fact.field === field), [sent, reported]);
      if (apiKey) assert.deepEqual(result.observations.filter(fact => fact.kind === 'sent').slice(0, 2).map(fact => fact.field),
        ['webSettings', field]);
      assert.deepEqual(peer.launches.map(run => run.args), [['agent', '--no-leader', 'stdio'], ['agent', '--no-leader', 'stdio']]);
      assertPrivate([result, peer.received]);
    });

    test(route + ' Grok instruction registration must match discovery and cannot be replaced by a raw path', async t => {
      for (const registered of [true, false]) {
        const { trial, assertPrivate } = fixture(t);
        const { discovery, provider, sessionId, instance, peer } = await discover(t, { apiKey, ...(registered && trial) });
        assert.equal(discovery.kind, 'available');
        assert.equal(discovery.menu.instructionFiles, registered ? 'registered' : undefined);
        assertPrivate(discovery);
        const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
        for (const extra of [registered ? {} : { instructionFiles: 'registered' }, { instructionFiles: 'rules.md' }]) {
          const denied = provider.prepare({ ...input, selection: JSON.parse(JSON.stringify({ ...selection, ...extra })) });
          assert.equal(denied.kind, 'rejected');
          assert.equal(denied.receipt.send, 'refused');
          assertPrivate(denied.receipt);
        }
        assert.equal(await instance.dispose(), undefined);
        assert.equal(peer.launches.length, 1);
      }
    });

    test(route + ' Grok missing, extra or changed primary instructions block discovery and opening before input', async t => {
      for (const fault of ['missing context', 'missing entry', 'extra entry', 'changed entry'] as const) {
        const probe = fixture(t, fault, true);
        const failed = await discover(t, { ...probe.trial, apiKey });
        assert.equal(failed.discovery.kind, 'unavailable', fault);
        probe.assertPrivate(failed.discovery);
        assert.equal(await failed.instance.dispose(), undefined);
        assert.equal(failed.peer.received.some(frame => frame.method === 'session/prompt'), false);
        const { trial, assertPrivate } = fixture(t, fault);
        const prepared = await prepare(t, { ...trial, apiKey });
        assertPrivate(prepared.launch.proposal);
        await assert.rejects(prepared.open);
        assert.equal(await prepared.instance.dispose(), undefined);
        const result = prepared.receipt();
        assertPrivate(result);
        assert.equal(result.runtime?.route, route);
        assert.equal(result.send, 'refused');
        assert.equal(result.cleanup, 'confirmed');
        assert.equal(result.refusal?.field, field);
        assert.equal(prepared.peer.received.some(frame => frame.method === 'session/prompt'), false);
      }
    });

    test(route + ' Grok rechecks the original instruction context during final admission', async t => {
      const { trial, assertPrivate } = fixture(t, 'drift');
      const { result } = await dispatch(t, { ...trial, apiKey }, false);
      assertPrivate(result);
      assert.equal(result.runtime?.route, route);
      assert.ok(result.observations.some(fact => fact.kind === 'reported' && fact.field === field));
    });

    test(route + ' Grok refuses a caller-reserved UUID already present on disk before launching the Trial', async t => {
      const { trial, contexts, assertPrivate } = fixture(t);
      const prepared = await prepare(t, { ...trial, apiKey, reserved: true });
      const id = prepared.launch.proposal.selection.reservationId;
      assert.ok(id);
      const occupied = join(dirname(dirname(contexts[0]!)), id);
      mkdirSync(occupied, { mode: 0o700 });
      await assert.rejects(prepared.open);
      assert.equal(await prepared.instance.dispose(), undefined);
      const result = prepared.receipt();
      assertPrivate(result);
      assert.equal(result.runtime?.route, route);
      assert.equal(result.send, 'refused');
      assert.equal(result.cleanup, 'confirmed');
      assert.equal(result.refusal?.field, field);
      assert.equal(result.observations.some(fact => fact.kind === 'sent'), false);
      assert.equal(prepared.peer.launches.length, 1);
      assert.equal(prepared.peer.received.filter(frame => frame.method === 'session/new').length, 1);
      assert.equal(prepared.peer.received.some(frame => frame.method === 'session/prompt'), false);
      assert.deepEqual(readdirSync(occupied), []);
    });
  }
}
