// ------------------------------------------------------------------------------------------------
//                contract.test.mjs - Exercise the public controls contract against built packages
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';

import { createAgentHost } from '@agen-ai/agent-host';
import { tsImport } from 'tsx/esm/api';

const { hostExample, registryExample, parseFakeReceipt } = await tsImport('./example.ts', import.meta.url);

test('both call sites and the negative type fixture compile against public declarations', () => {
  execFileSync(process.execPath, [
    createRequire(import.meta.url).resolve('typescript/bin/tsc'),
    '--target', 'ES2022', '--lib', 'ES2024,DOM', '--module', 'NodeNext', '--types', 'node',
    '--strict', '--exactOptionalPropertyTypes', '--noUncheckedIndexedAccess', '--noEmit',
    'example.ts', 'invalid.typecheck.ts',
  ], { cwd: import.meta.dirname, stdio: 'inherit' });
});

function noWrite(example) {
  assert.equal(example.counts.writes, 0);
  assert.equal(example.counts.readers, 0);
  assert.deepEqual(example.fake.snapshot().turnIds, []);
}

for (const [path, setup] of [['host', hostExample], ['registry', registryExample]]) {
  test(`${path} admits one concurrent opener and settles one reader through a request`, async (t) => {
    const example = await setup();
    const { fake, counts, open, run, launch, input } = example;
    t.after(example.dispose);
    noWrite(example);
    const before = launch.receipt();
    assert.equal(before.send, 'prepared');
    assert.equal(Object.isFrozen(launch.proposal.selection), true);
    example.approve();
    const attempts = await Promise.allSettled([open(), open()]);
    const accepted = attempts.filter((result) => result.status === 'fulfilled');
    assert.equal(accepted.length, 1);
    const session = accepted[0].value;
    const selected = fake.snapshot().sessionConfigurations[input.sessionId];
    assert.deepEqual(selected.selections, launch.sessionConfiguration.selections);
    if (path === 'host') assert.notEqual(selected.revision, launch.sessionConfiguration.revision);
    else assert.equal(selected.revision, launch.sessionConfiguration.revision);
    assert.deepEqual(fake.snapshot().createdSessionIds, [input.sessionId]);
    noWrite(example);
    const turnId = await run(session);
    const settled = launch.receipt();
    await assert.rejects(run(session));
    assert.deepEqual(counts, { discoveries: 1, writes: 1, readers: 1 });
    assert.deepEqual(fake.snapshot().turnIds, [turnId]);
    assert.equal(fake.snapshot().resolutions.length, 1);
    await example.close(session);
    await example.dispose();
    const saved = launch.receipt();
    assert.equal(before.send, 'prepared');
    assert.equal(settled.send, 'settled');
    assert.equal(saved.terminal, 'completed');
    assert.equal(saved.cleanup, 'confirmed');
    assert.equal(saved.fields[0].outcome, 'matched');
    assert.equal(saved.ids.turnId, turnId);
    assert.match(saved.ids.sessionId, /^fake-conversation:/u);
    assert.equal(saved.proposalRevision, launch.proposal.revision);
    assert.ok(saved.revision > before.revision);
    assert.ok(Object.isFrozen(saved.fields[0]));
    assert.equal(fake.snapshot().closeCounts[input.sessionId], 1);
    assert.deepEqual(parseFakeReceipt(JSON.parse(JSON.stringify(saved))), saved);
    assert.throws(() => parseFakeReceipt({ ...saved, terminal: 'failed' }));
  });

  for (const refusal of ['denied', 'stale']) {
    test(`${path} refuses ${refusal === 'denied' ? 'missing consent' : 'a changed account'} before native open`, async (t) => {
      const example = await setup();
      t.after(example.dispose);
      if (refusal === 'stale') {
        example.approve();
        example.changeAccount();
      }
      await assert.rejects(example.open);
      const receipt = example.launch.receipt();
      assert.equal(receipt.send, 'refused');
      assert.equal(receipt.refusal.code, refusal);
      assert.equal(receipt.refusal.phase, 'open');
      example.approve();
      await assert.rejects(example.open);
      assert.deepEqual(example.fake.snapshot().createdSessionIds, []);
      noWrite(example);
    });
  }

  test(`${path} honors revocation at the native write boundary`, async (t) => {
    const example = await setup();
    t.after(example.dispose);
    example.approve();
    const session = await example.open();
    example.hooks.beforeWrite = example.launch.revoke;
    await assert.rejects(example.run(session));
    const receipt = example.launch.receipt();
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.refusal.phase, 'send');
    assert.equal(receipt.refusal.code, 'canceled');
    noWrite(example);
    await example.close(session);
  });
}

// ------------------------------------------------------------------------------------------------
//                Failures at different boundaries must remain distinguishable
// ------------------------------------------------------------------------------------------------

test('a host preflight error leaves the provider receipt untouched', async (t) => {
  const example = await hostExample();
  t.after(example.dispose);
  example.approve();
  const before = example.launch.receipt();
  await assert.rejects(example.host.openSession({ ...example.input, configuration: { model: 'unknown' } }),
    { code: 'agent_host_configuration_invalid' });
  assert.deepEqual(example.launch.receipt(), before);
  example.launch.revoke();
  assert.deepEqual(example.fake.snapshot().createdSessionIds, []);
  noWrite(example);
});

test('a different offered model passes host preflight but fails the approved projection', async (t) => {
  const example = await hostExample();
  t.after(example.dispose);
  example.approve();
  await assert.rejects(example.host.openSession({ ...example.input, configuration: { model: 'fake-model' } }));
  assert.equal(example.launch.receipt().refusal.code, 'mismatch');
  assert.deepEqual(example.fake.snapshot().createdSessionIds, []);
  noWrite(example);
});

test('a lost result after handoff fences both retry and reopen', async (t) => {
  const example = await registryExample();
  t.after(example.dispose);
  example.approve();
  const session = await example.open();
  example.hooks.afterWrite = () => { throw new Error('Delivery unknown'); };
  await assert.rejects(example.run(session));
  assert.equal(example.launch.receipt().send, 'uncertain');
  await assert.rejects(example.run(session));
  await assert.rejects(example.open);
  await example.close(session);
  assert.equal(example.counts.writes, 1);
  assert.equal(example.launch.receipt().send, 'uncertain');
});

test('an ordinary host using the same fake still opens without proposal or approval', async (t) => {
  const example = await hostExample();
  t.after(example.dispose);
  const { fake } = example;
  const host = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition] });
  t.after(() => host.dispose());
  const session = await host.openSession({ ...example.input, sessionId: 'ordinary', configuration: { model: 'fake-model' } });
  const result = await session.run('Ordinary text.', { onRequest: async () => null });
  assert.equal(result.outcome, 'completed');
  await session.close();
  assert.equal(example.launch.receipt().send, 'prepared');
  assert.equal(example.counts.writes, 0);
  example.launch.revoke();
});

test('a sent model selection alone cannot satisfy a required native report', async (t) => {
  const example = await registryExample();
  t.after(example.dispose);
  example.approve();
  example.hooks.omitReport = true;
  await assert.rejects(async () => {
    const session = await example.open();
    try { await example.run(session); } finally { await example.close(session); }
  });
  const receipt = example.launch.receipt();
  assert.equal(receipt.send, 'refused');
  assert.ok(receipt.observations.some((event) => event.kind === 'sent'));
  assert.ok(!receipt.observations.some((event) => event.kind === 'dispatch'));
  noWrite(example);
});

test('cancellation while the native binding is created closes the new session before any task', async (t) => {
  const example = await registryExample();
  t.after(example.dispose);
  example.approve();
  const caller = new AbortController();
  await assert.rejects(async () => example.instance.adapter.createSession({
    ...example.input, signal: caller.signal, onBindingCreated: () => caller.abort(),
  }));
  await example.dispose();
  assert.equal(example.fake.snapshot().closeCounts[example.input.sessionId], 1);
  assert.equal(example.launch.receipt().send, 'refused');
  assert.equal(example.launch.receipt().cleanup, 'confirmed');
  noWrite(example);
});

test('a second host cannot inherit approval across identical instance and session IDs', async (t) => {
  const example = await hostExample();
  t.after(example.dispose);
  example.approve();
  const registration = { drivers: [example.controlled.driver], instances: [example.fake.definition] };
  await assert.rejects(createAgentHost(registration));
  await example.dispose();
  const replacement = await createAgentHost(registration);
  t.after(() => replacement.dispose());
  const next = await example.prepare();
  assert.notEqual(next.launch.proposal.revision, example.launch.proposal.revision);
  await assert.rejects(replacement.openSession({ ...example.input, configuration: next.launch.configuration }));
  assert.equal(next.launch.receipt().refusal.code, 'denied');
  assert.deepEqual(example.fake.snapshot().createdSessionIds, []);
  noWrite(example);
});
