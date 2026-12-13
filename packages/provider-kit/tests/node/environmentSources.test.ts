// ------------------------------------------------------------------------------------------------
//                environmentSources.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  parseAgentInstanceId,
  type AgentInstanceId,
} from '@agen-ai/agent-protocol';

import {
  createProviderEnvironmentSources,
  type ProviderEnvironmentSourceLease,
} from '../../src/node/index.js';
import {
  createProviderEnvironmentSource,
  type ProviderEnvironmentSource,
} from '../../src/node/index.js';

function instanceId(value: string): AgentInstanceId {
  return parseAgentInstanceId(`codex-source-${value}`);
}

function currentLease(
  source: ProviderEnvironmentSource,
): ProviderEnvironmentSourceLease {
  const lease = source.current();
  if (!lease) throw new Error('Expected an active provider environment source.');
  return lease;
}

function setup(
  value: string | null = null,
  id = instanceId('default'),
): {
  readonly sources: ReturnType<typeof createProviderEnvironmentSources>;
  readonly source: ProviderEnvironmentSource;
  readonly setAuthority: (next: string | null) => void;
} {
  let authority = value;
  const sources = createProviderEnvironmentSources();
  const source = createProviderEnvironmentSource({
    environmentSources: sources,
    instanceId: id,
    readAuthority: () => authority,
  });
  return {
    sources,
    source,
    setAuthority: (next) => { authority = next; },
  };
}

test('captures a null authority baseline and keeps the same opaque generation while unchanged', () => {
  const fixture = setup(null);
  try {
    const first = currentLease(fixture.source);
    assert.equal(first.isCurrent(), true);
    assert.equal(currentLease(fixture.source), first);
    assert.equal(fixture.sources.current(instanceId('default')).kind, 'available');
    assert.equal('authority' in fixture.source, false);
  } finally {
    fixture.source.dispose();
    fixture.sources.dispose();
  }
});

test('refresh replaces the one instance slot after null-to-present or changed authority', () => {
  const fixture = setup(null);
  try {
    const first = currentLease(fixture.source);
    fixture.setAuthority('credential-generation-a');
    const second = fixture.source.refresh();
    assert.notEqual(second.generation, first.generation);
    assert.equal(first.signal.aborted, true);
    assert.equal(second.isCurrent(), true);

    fixture.setAuthority('credential-generation-b');
    const third = fixture.source.refresh();
    assert.notEqual(third.generation, second.generation);
    assert.equal(second.signal.aborted, true);
    assert.equal(currentLease(fixture.source).generation, third.generation);
  } finally {
    fixture.source.dispose();
    fixture.sources.dispose();
  }
});

test('refresh keeps the same ledger generation when authority is unchanged', () => {
  const fixture = setup('credential-generation-a');
  try {
    const first = currentLease(fixture.source);
    const refreshed = fixture.source.refresh();
    assert.equal(refreshed, first);
    assert.equal(refreshed.generation, first.generation);
    assert.equal(refreshed.signal.aborted, false);
    assert.equal(fixture.source.current(), first);
  } finally {
    fixture.source.dispose();
    fixture.sources.dispose();
  }
});

test('a source lease invalidates synchronously when authority changes or throws', () => {
  let authority: string | null = 'credential-generation-a';
  let fail = false;
  const sources = createProviderEnvironmentSources();
  const source = createProviderEnvironmentSource({
    environmentSources: sources,
    instanceId: instanceId('authority-loss'),
    readAuthority: () => {
      if (fail) throw new Error('private read failure');
      return authority;
    },
  });
  try {
    const first = currentLease(source);
    authority = 'credential-generation-b';
    assert.equal(first.isCurrent(), false);
    assert.equal(first.signal.aborted, true);
    assert.equal(source.current(), null);

    const replacement = source.refresh();
    assert.equal(replacement.isCurrent(), true);
    fail = true;
    assert.equal(replacement.isCurrent(), false);
    assert.equal(replacement.signal.aborted, true);
    assert.equal(source.current(), null);
    assert.deepEqual(sources.current(instanceId('authority-loss')), { kind: 'unsupported' });
    fail = false;
    const recovered = source.refresh();
    assert.equal(recovered.isCurrent(), true);
  } finally {
    source.dispose();
    sources.dispose();
  }
});

test('explicit invalidation and disposal are synchronous and do not retire another instance', () => {
  const first = setup('credential-generation-a', instanceId('first'));
  const second = setup('credential-generation-a', instanceId('second'));
  try {
    const firstLease = currentLease(first.source);
    const secondLease = currentLease(second.source);
    first.source.invalidate();
    assert.equal(firstLease.signal.aborted, true);
    assert.equal(first.source.current(), null);
    assert.equal(secondLease.isCurrent(), true);

    first.source.dispose();
    first.source.dispose();
    assert.equal(second.source.current(), secondLease);
    assert.throws(() => first.source.refresh(), /environment_source_disposed/u);
  } finally {
    first.source.dispose();
    first.sources.dispose();
    second.source.dispose();
    second.sources.dispose();
  }
});

test('reentrant invalidation during replacement cannot resurrect a retired source', () => {
  const fixture = setup('credential-generation-a', instanceId('reentrant-invalidate'));
  try {
    const first = currentLease(fixture.source);
    first.signal.addEventListener('abort', () => fixture.source.invalidate(), { once: true });
    fixture.setAuthority('credential-generation-b');
    assert.throws(() => fixture.source.refresh(), /environment_source_refresh_superseded/u);
    assert.equal(fixture.source.current(), null);
    assert.deepEqual(fixture.sources.current(instanceId('reentrant-invalidate')), { kind: 'unsupported' });
  } finally {
    fixture.source.dispose();
    fixture.sources.dispose();
  }
});

test('reentrant disposal during replacement leaves the source retired', () => {
  const fixture = setup('credential-generation-a', instanceId('reentrant-dispose'));
  try {
    const first = currentLease(fixture.source);
    first.signal.addEventListener('abort', () => fixture.source.dispose(), { once: true });
    fixture.setAuthority('credential-generation-b');
    assert.throws(() => fixture.source.refresh(), /environment_source_disposed/u);
    assert.equal(fixture.source.current(), null);
    assert.deepEqual(fixture.sources.current(instanceId('reentrant-dispose')), { kind: 'unsupported' });
  } finally {
    fixture.source.dispose();
    fixture.sources.dispose();
  }
});

test('construction fails closed when the trusted authority reader fails or returns a non-string', () => {
  const sources = createProviderEnvironmentSources();
  assert.throws(
    () => createProviderEnvironmentSource({
      environmentSources: sources,
      instanceId: instanceId('constructor-failure'),
      readAuthority: () => { throw new Error('private read failure'); },
    }),
    /environment_source_authority_unavailable/u,
  );
  assert.throws(
    () => createProviderEnvironmentSource({
      environmentSources: sources,
      instanceId: instanceId('constructor-invalid'),
      readAuthority: () => 42 as unknown as string,
    }),
    /environment_source_authority_invalid/u,
  );
  sources.dispose();
});
