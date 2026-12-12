import { codexQuotedText } from '../../src/node/credentialSpellings.js';
import { codexStoredValue } from '../../src/node/credentialValues.js';

/** Synthetic store fields with the same decoded and written text. */
export const storedFixtureValues = (values: readonly string[]) => values.map((text) => codexStoredValue(codexQuotedText('authStore', text, [])));
