// ------------------------------------------------------------------------------------------------
//                variantOmissionSlots.test.ts - How often each public operation reports a variant left out (EP-20261205-001 D2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeOmissionSlots, type OpenCodeVariantOmission } from '../src/node/variantOmissions.js';

test('a choice is reported once a session, a restore by every operation, and a re-assertion once per interval of following OpenCode '
  + 'default, unless that interval\'s restore already reported it', () => {
  const slots = createOpenCodeOmissionSlots();
  const reported = (origin: OpenCodeVariantOmission['origin'], interval = 0) => {
    const slot = slots();
    const omission = { model: 'openai/terra', variant: 'none', origin, ...(origin === 'choice' ? {} : { interval }) } as OpenCodeVariantOmission;
    slot.sink(omission);
    slot.sink(omission);
    return slot.take().map((entry) => entry.origin);
  };
  assert.deepEqual([reported('choice'), reported('choice'), reported('reassert'), reported('reassert'), reported('restore'), reported('restore'),
    reported('reassert', 1), reported('restore', 2), reported('reassert', 2), reported('choice')],
  [['choice'], [], ['reassert'], [], ['restore'], ['restore'], ['reassert'], ['restore'], [], []]);
});

test('an omission is told only as it is delivered, one decision each: a choice built twice is delivered once, a restore every time, and '
  + 'one never delivered is still to tell', () => {
  const slots = createOpenCodeOmissionSlots();
  const choice: OpenCodeVariantOmission = { model: 'openai/sol', variant: 'none', origin: 'choice' };
  const restore: OpenCodeVariantOmission = { model: 'openai/terra', variant: 'none', origin: 'restore', interval: 0 };
  const undelivered = slots();
  undelivered.sink(choice);
  const built = undelivered.pending();
  const [entry, cleanup] = [slots(), slots()];
  for (const slot of [entry, cleanup]) {
    slot.sink(choice);
    slot.sink(restore);
  }
  assert.deepEqual([built, entry.deliver(choice), cleanup.deliver(choice), entry.deliver(restore), cleanup.deliver(restore)],
    [[choice], true, false, true, true]);
});
