import { AgentHistoryError } from '../../lifecycle/errors.js';

export function assertOpenCodeClientInstalled(): void {
  try { import.meta.resolve('@opencode/client/promise'); }
  catch { throw new AgentHistoryError('unsupported_scope', 'OpenCode history requires the optional @opencode/client peer.'); }
}
