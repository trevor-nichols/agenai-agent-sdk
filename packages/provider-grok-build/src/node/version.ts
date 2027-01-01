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

/** Preserve the complete native build claim. Only the executable version is compared to ACP. */
export function grokBuildControlVersion(output: string) {
  const version = grokBuildVersionFromVersionOutput(output);
  if (!version || version.length > 64) return undefined;
  const prefix = output.startsWith('grok v') ? 'grok v' : 'grok ';
  if (!output.startsWith(prefix + version)) return undefined;
  const details = /^ \(([a-fA-F0-9]{7,64})(?:, public (\d+\.\d+\.\d+))?\) \[([a-zA-Z0-9._-]{1,32})\]$/u
    .exec(output.slice(prefix.length + version.length));
  if (!details || (details[2]?.length ?? 0) > 64) return undefined;
  return Object.freeze({
    version, build: details[1]!, ...(details[2] ? { publicVersion: details[2] } : {}),
    channel: details[3]!, platform: `${process.platform}-${process.arch}`,
  });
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
