// ------------------------------------------------------------------------------------------------
//                compactionNotices.test.ts - A provider notice that arrives while compaction reads (deferred to MS012, review 21)
// ------------------------------------------------------------------------------------------------

import test from 'node:test';

test('a provider notice addressed to the compaction reading (a late credential read\'s opencode_credential_read_late) is published in the '
  + 'compaction\'s output, as a turn publishes it', { skip: 'MS012: compaction.ts skips every item but an event, so the notice is dropped' }, () => {});
