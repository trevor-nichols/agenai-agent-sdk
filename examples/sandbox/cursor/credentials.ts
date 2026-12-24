// ------------------------------------------------------------------------------------------------
//                credentials.ts - Capture only an explicitly supplied Cursor CLI user API key
// ------------------------------------------------------------------------------------------------

import { captureSandboxApiKey, captureSandboxRecipeFields } from '../credentials/index.js';

export function captureCursorRequest(input: unknown) {
  try {
    const fields = captureSandboxRecipeFields(input, ['credential', 'guestExecutable', 'model', 'task'], ['signal']);
    return {
      apiKey: captureSandboxApiKey(fields.credential),
      executable: fields.guestExecutable,
      model: fields.model,
      task: fields.task,
      signal: fields.signal,
    };
  } catch {
    throw new TypeError('Supply an explicit Cursor user API key. Saved logins cannot be imported.');
  }
}
