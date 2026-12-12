import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { AgentHistoryError } from '../../lifecycle/errors.js';

export async function codexExecutablePath(path: string): Promise<string> {
  try {
    const physical = await realpath(path);
    const metadata = await stat(physical);
    await access(physical, constants.X_OK);
    if (!metadata.isFile()) throw new Error('Executable required');
    return physical;
  } catch { throw new AgentHistoryError('invalid_input', 'Codex history requires explicit executable tool paths.'); }
}

export async function codexDirectory(path: string): Promise<string> {
  try {
    const physical = await realpath(path);
    if (!(await stat(physical)).isDirectory()) throw new Error('Directory required');
    return physical;
  } catch { throw new AgentHistoryError('invalid_input', 'Codex history requires existing explicit configuration, project and temporary directories.'); }
}
