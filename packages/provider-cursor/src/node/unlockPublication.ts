// ------------------------------------------------------------------------------------------------
//                unlockPublication.ts - Hold a turn's publication while passphrase attempts run
// ------------------------------------------------------------------------------------------------

import type { CursorIngress, CursorObservation } from './ingress.js';
import { cursorCredentialDiscoveryCode, type CursorCredentialWarning } from './credentials.js';

const publicationBytes = 1024 * 1024;

// A declared encrypted key's decrypted forms may still be unknown when a turn starts, so its
// observations wait, from the first, until the attempts in flight settle. Native work never
// waits. The hold ends once and never retains again, so it cannot reorder what the store
// re-read and marketplace holds keep later.
export function createUnlockPublication(
  opening: Promise<readonly CursorCredentialWarning[]>,
  ingress: CursorIngress,
  report: (warnings: readonly CursorCredentialWarning[]) => void,
) {
  const held: { observation: CursorObservation; bytes: number }[] = [];
  const released = Promise.withResolvers<void>();
  let bytes = 0;
  let ended = false;

  function release(warnings: readonly CursorCredentialWarning[]) {
    if (ended) return;
    ended = true;
    void ingress.restorePublication(held.splice(0), () => report(warnings));
    released.resolve();
  }
  void opening.catch(() => [cursorCredentialDiscoveryCode] as const).then(release);

  return {
    // Settles when the hold ends, so a cancelled turn never waits for the attempts themselves.
    pending: released.promise,
    get holding() { return !ended; },
    cancel() { release([cursorCredentialDiscoveryCode]); },
    retain(observation: CursorObservation, size: number) {
      if (ended || observation.kind === 'cancel') return undefined;
      if (bytes + size >= publicationBytes) {
        release([cursorCredentialDiscoveryCode]);
        return 'released' as const;
      }
      held.push({ observation, bytes: size });
      bytes += size;
      return 'retained' as const;
    },
  };
}
