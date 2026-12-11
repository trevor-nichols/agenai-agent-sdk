// ------------------------------------------------------------------------------------------------
//                version.ts - OpenCode version detection and compatibility advisories
// ------------------------------------------------------------------------------------------------

import { OPENCODE_RECORDED_EVENT_RELEASE } from '../recordedRelease.js';

export interface OpenCodeCompatibilityAdvisory {
  readonly code: 'opencode_version_unreported' | 'opencode_version_unrecognized' | 'opencode_version_newer_than_recorded';
  readonly message: string;
}

/** `opencode --version` prints `opencode v2.2.5`; `GET /api/info` reports `2.2.5`. */
export function openCodeVersionFromOutput(output: string | null): string | undefined {
  return output?.trim().match(/^(?:opencode\s+)?v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/u)?.[1];
}

function releaseParts(version: string): readonly [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/u.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Any reported version runs; an advisory only tells operators where recorded mapping evidence ends. */
export function openCodeCompatibilityAdvisory(version: string | undefined): OpenCodeCompatibilityAdvisory | undefined {
  if (version === undefined) {
    return { code: 'opencode_version_unreported', message: 'OpenCode did not report its version.' };
  }
  const reported = releaseParts(version);
  const recorded = releaseParts(OPENCODE_RECORDED_EVENT_RELEASE)!;
  if (!reported) {
    return { code: 'opencode_version_unrecognized', message: `OpenCode reported an unrecognized version (${version}).` };
  }
  const differing = reported.findIndex((part, index) => part !== recorded[index]);
  if (differing >= 0 && reported[differing]! > recorded[differing]!) {
    return {
      code: 'opencode_version_newer_than_recorded',
      message: `OpenCode ${version} is newer than ${OPENCODE_RECORDED_EVENT_RELEASE}, the newest release whose `
        + 'server events this adapter recorded; unrecognized events are ignored or mapped to unknown items.',
    };
  }
  return undefined;
}
