// ------------------------------------------------------------------------------------------------
//                keyWorkerChild.ts - A process whose only work left is a run of passphrase attempts, which says at its exit whether they were still pending - Dependencies: credentials, scryptKey
// ------------------------------------------------------------------------------------------------

import { createCodexCredentialSet } from '../../src/node/credentials.js';
import { storedFixtureValues } from './credentialStoredValues.js';
import { scryptEncryptedKey } from './scryptKey.js';

const PASSPHRASE = 'test-value-0000-pass';
/** Far more attempts than fit in the timer below, each an scrypt derivation; the passphrase, shortest, is tried last. */
const VALUES = Array.from({ length: 600 }, (_, index) => `test-value-0000-stored-child-${String(index).padStart(4, '0')}`);

const set = createCodexCredentialSet({ keyDecryptionTimeoutMs: 600_000, extraSecretValues: [scryptEncryptedKey(PASSPHRASE).encrypted] });
set.learnStored(storedFixtureValues([...VALUES, PASSPHRASE]));
process.on('exit', () => { process.stdout.write(`pending at exit: ${set.decryptionPending()}\n`); });
// Long enough for the worker to start and load whatever it would load; after it, only the run is left.
setTimeout(() => undefined, 2_000);
