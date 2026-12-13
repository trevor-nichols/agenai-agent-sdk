// ------------------------------------------------------------------------------------------------
//                constants.ts - OpenCode provider bounds and default time limits
// ------------------------------------------------------------------------------------------------

export const OPENCODE_SERVER_START_TIMEOUT_MS = 30_000;
export const OPENCODE_REQUEST_TIMEOUT_MS = 30_000;
/** A warning's fixed, content-free form, with its code, when the display policy fails on what it would say. */
export const OPENCODE_WARNING_WITHHELD_MESSAGE = 'OpenCode\'s provider could not publish this warning as written.';
export const OPENCODE_TURN_DEADLINE_MS = 30 * 60 * 1_000;
/** OpenCode sends a heartbeat comment every 10 to 15 seconds; longer silence means the stream is stuck. */
export const OPENCODE_EVENT_SILENCE_MS = 45_000;
/** A failure report waits this long for OpenCode's exit status after the failed session's bounded stop. */
export const OPENCODE_FAILURE_EXIT_WAIT_MS = 2_000;
export const OPENCODE_LOGIN_TIMEOUT_MS = 300_000;
export const OPENCODE_LOGIN_POLL_INTERVAL_MS = 1_000;

/** Safety ceiling for one SSE frame. OpenCode publishes full snapshots with configurable output limits. */
export const OPENCODE_EVENT_FRAME_MAX_BYTES = 256 * 1_024 * 1_024;
/** Native ingress accepted by one connection before its reader makes room. */
export const OPENCODE_INGRESS_LIMITS = Object.freeze({ maximumItems: 4_096 });
/** Output one connection holds while the credential set is refreshed, apart from ingress; reaching it ends the wait. */
export const OPENCODE_HELD_OUTPUT_ITEMS = 4_096;
/** The same bound in bytes, as OpenCode's frames arrived: whichever is reached first ends the wait. */
export const OPENCODE_HELD_OUTPUT_BYTES = 64 * 1_024 * 1_024;
/** Subagent sessions one provider session follows; a session beyond it is not mapped. */
export const OPENCODE_SESSION_TREE_LIMIT = 256;
