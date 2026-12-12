// ------------------------------------------------------------------------------------------------
//                version.ts - Native Codex version detection and compatibility advisories
// ------------------------------------------------------------------------------------------------

import { CODEX_RECORDED_APP_SERVER_RELEASE } from '../recordedRelease.js';
import { codexWithoutComposedCredentials } from './displayText.js';
import { codexRecord, codexString, type CodexJsonValue } from './protocol.js';

export interface CodexCompatibilityAdvisory {
  readonly code: 'codex_version_unreported' | 'codex_version_unrecognized' | 'codex_version_newer_than_recorded';
  readonly message: string;
}

export function codexVersionFromInitializeResult(value: CodexJsonValue): string | undefined {
  return codexVersionFromUserAgent(codexString(codexRecord(value).userAgent));
}

function codexVersionFromUserAgent(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;

  return userAgent.trim().match(
    /^.+?(?:\/|%2F)v?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/i,
  )?.[1];
}

function releaseParts(version: string): readonly [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/u.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Any reported version runs; an advisory only tells operators where mapping evidence ends. */
export function codexCompatibilityAdvisory(version: string | undefined): CodexCompatibilityAdvisory | undefined {
  if (version === undefined) {
    return { code: 'codex_version_unreported', message: 'Codex did not report its version during initialize.' };
  }
  const reported = releaseParts(version);
  const recorded = releaseParts(CODEX_RECORDED_APP_SERVER_RELEASE)!;
  if (!reported) {
    return { code: 'codex_version_unrecognized', message: codexWithoutComposedCredentials([
      { literal: 'Codex reported an unrecognized version (' }, version, { literal: ').' },
    ]) };
  }
  const newer = reported.findIndex((part, index) => part !== recorded[index]);
  if (newer >= 0 && reported[newer]! > recorded[newer]!) {
    return {
      code: 'codex_version_newer_than_recorded',
      message: codexWithoutComposedCredentials([{ literal: 'Codex ' }, version, {
        literal: ` is newer than ${CODEX_RECORDED_APP_SERVER_RELEASE}, the newest release whose `
          + 'app-server schema this adapter recorded; unrecognized items map to unknown.',
      }]),
    };
  }
  return undefined;
}
