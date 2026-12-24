// ------------------------------------------------------------------------------------------------
//                probe-resources.mjs - Synchronous ownership of the disposable offline fixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

export function withProbeVolume({ docker, volume, label, owner }, run) {
  const filter = ['--filter', 'label=' + label];
  const list = () => docker('volume', 'ls', '-q', ...filter).split('\n').filter(Boolean);
  const containers = () => docker('ps', '-aq', '--no-trunc', ...filter).split('\n').filter(Boolean);
  const failures = [];
  try {
    assert.equal(docker('volume', 'create', '--label', label, volume), volume);
    run();
  } catch (error) {
    failures.push(error);
  }
  // Creation may have succeeded despite a lost response. Never rely on a generated name alone.
  try {
    for (const id of containers()) {
      assert.match(id, /^[a-f0-9]{64}$/u);
      docker('rm', '--force', id);
    }
    assert.deepEqual(containers(), []);
    if (list().includes(volume)) {
      assert.equal(docker('volume', 'inspect', '--format', '{{index .Labels "ai.agen.probe"}}', volume), owner);
      assert.equal(docker('volume', 'rm', volume), volume);
    }
    assert.deepEqual(list(), []);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length) throw new AggregateError(failures, 'Reconcile probe operation ' + owner);
}
