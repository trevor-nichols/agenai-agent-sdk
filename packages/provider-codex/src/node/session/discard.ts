// ------------------------------------------------------------------------------------------------
//                discard.ts - The errors after which a session's Codex process is stopped - Dependencies: processTransport, turn
// ------------------------------------------------------------------------------------------------

import { CodexAppServerProcessTransportError } from '../processTransport.js';
import { CodexTurnMappingError } from '../turn/mappingError.js';

export function shouldDiscardSessionAfterError(error: unknown): boolean {
  if (error instanceof CodexTurnMappingError) {
    return error.reasonCode !== 'codex_structured_output_unsupported';
  }
  if (error instanceof CodexAppServerProcessTransportError) {
    return error.reasonCode !== "codex_app_server_receive_aborted";
  }

  return (
    error instanceof Error &&
    (error.message === "Codex app-server client is closed."
      || error.message === 'codex_environment_source_changed')
  );
}
