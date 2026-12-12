// ------------------------------------------------------------------------------------------------
//                version.ts - Grok Build version detection and compatibility advisories
// ------------------------------------------------------------------------------------------------

import { GROK_BUILD_RECORDED_ACP_RELEASE } from '../recordedRelease.js';

export interface GrokBuildCompatibilityAdvisory {
  readonly code: 'grok_build_version_unreported' | 'grok_build_version_unrecognized' | 'grok_build_version_newer_than_recorded';
  readonly message: string;
}

/** `grok --version` prints `grok 1.0.88 (2fe3608f7398) [stable]`. */
export function grokBuildVersionFromVersionOutput(output: string | null): string | undefined {
  return output?.trim().match(/^grok\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/u)?.[1];
}

function releaseParts(version: string): readonly [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/u.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Any reported version runs; an advisory only tells operators where recorded mapping evidence ends. */
export function grokBuildCompatibilityAdvisory(version: string | undefined): GrokBuildCompatibilityAdvisory | undefined {
  if (version === undefined) {
    return { code: 'grok_build_version_unreported', message: 'Grok Build did not report its version.' };
  }
  const reported = releaseParts(version);
  const recorded = releaseParts(GROK_BUILD_RECORDED_ACP_RELEASE)!;
  if (!reported) {
    return { code: 'grok_build_version_unrecognized', message: `Grok Build reported an unrecognized version (${version}).` };
  }
  const differing = reported.findIndex((part, index) => part !== recorded[index]);
  if (differing >= 0 && reported[differing]! > recorded[differing]!) {
    return {
      code: 'grok_build_version_newer_than_recorded',
      message: `Grok Build ${version} is newer than ${GROK_BUILD_RECORDED_ACP_RELEASE}, the newest release whose `
        + 'ACP traffic this adapter recorded; unrecognized updates are ignored or mapped to unknown items.',
    };
  }
  return undefined;
}
