// ------------------------------------------------------------------------------------------------
//                launch.ts - Native `opencode serve` arguments
// ------------------------------------------------------------------------------------------------

/** OpenCode binds an ephemeral loopback port and prints the address it chose. */
export const OPENCODE_SERVE_ARGUMENTS = Object.freeze(['serve', '--hostname', '127.0.0.1', '--port', '0']);
