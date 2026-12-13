// ------------------------------------------------------------------------------------------------
//                constants.ts - Grok Build native adapter bounds
// ------------------------------------------------------------------------------------------------

export const GROK_BUILD_PROCESS_START_TIMEOUT_MS = 30_000;
export const GROK_BUILD_REQUEST_TIMEOUT_MS = 30_000;
export const GROK_BUILD_TURN_PROMPT_MAX_BYTES = 1 * 1_024 * 1_024;
export const GROK_BUILD_TURN_REQUEST_DEADLINE_MS = 30 * 60 * 1_000;
export const GROK_BUILD_CANCEL_GRACE_MS = 2_000;
/** A failure report waits this long for Grok's exit status after the failed session's bounded stop. */
export const GROK_BUILD_FAILURE_EXIT_WAIT_MS = 2_000;

/** Requests Grok opens while another is open, or between turns, wait here; beyond it they get Grok's cancel. */
export const GROK_BUILD_QUEUED_REQUEST_LIMIT = 64;
export const GROK_BUILD_QUEUED_REQUEST_BYTES = 16 * 1_024 * 1_024;
/** A pipe chunk can carry many streamed updates, and `session/load` replays a whole history in one burst. */
export const GROK_BUILD_ACP_LIMITS = Object.freeze({
  maxNotificationHandlerConcurrency: 1_024,
  maxNotificationsPerWindow: 100_000,
});
/** Session notifications kept between turns (subagent status, usage of turns Grok starts itself). */
export const GROK_BUILD_IDLE_NOTIFICATION_LIMIT = 256;
export const GROK_BUILD_IDLE_NOTIFICATION_BYTES = 8 * 1_024 * 1_024;
/** Grok messages a turn has not mapped yet; one ACP frame is at most 8 MiB. */
export const GROK_BUILD_TURN_QUEUE_LIMITS = Object.freeze({ maximumItems: 4_096, maximumBytes: 32 * 1_024 * 1_024 });
/** Compaction notifications waiting for the operation's output callback. */
export const GROK_BUILD_COMPACTION_BACKLOG_LIMITS = Object.freeze({ maximumItems: 256, maximumBytes: 8 * 1_024 * 1_024 });
