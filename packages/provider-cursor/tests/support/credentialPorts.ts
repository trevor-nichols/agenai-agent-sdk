// ------------------------------------------------------------------------------------------------
//                credentialPorts.ts - The recorded fixture and ordinary twin the port tests share
// ------------------------------------------------------------------------------------------------

import { loadCursorFixture } from '../../src/testing/index.js';
import { fakeKey } from '../support.js';

export const fixture = await loadCursorFixture();
export const twin = 'Q'.repeat(fakeKey.length);
export const mask = (text: string | undefined) => text?.replaceAll(twin, '[REDACTED]');
