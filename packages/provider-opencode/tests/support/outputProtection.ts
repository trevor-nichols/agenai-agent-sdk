export const BACKGROUND_SERVICE_UNTRACED = 'opencode_background_service_untraced';

/** Foreground reasons are reported alongside the background-service limitation. */
export function expectedOutputProtection(...reasons: string[]) {
  return { status: 'incomplete', reasonCode: BACKGROUND_SERVICE_UNTRACED, ...(reasons.length === 0 ? {} : { reasons }) };
}
