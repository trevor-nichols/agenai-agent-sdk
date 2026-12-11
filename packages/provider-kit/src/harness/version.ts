// ------------------------------------------------------------------------------------------------
//                version.ts - Generalizes providerAdapters/{codex,grokBuild,opencode}/version.ts
// ------------------------------------------------------------------------------------------------

const number = '(?:0|[1-9]\\d*)';
const prereleaseIdentifier = `(?:${number}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const release = `${number}\\.${number}\\.${number}`
  + `(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?`
  + '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const versionInOutput = new RegExp(`(?:^|\\s|/|%2[Ff])v?(${release})(?=$|\\s|[(),\\[\\]])`, 'u');
const exactVersion = new RegExp(`^v?(${release})$`, 'u');

export function parseHarnessVersion(output: string | null | undefined): string | undefined {
  return output?.match(versionInOutput)?.[1];
}

type Comparison = -1 | 0 | 1;

function compare<T extends string | number>(left: T, right: T): Comparison {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareNumeric(left: string, right: string): Comparison {
  return compare(left.length, right.length) || compare(left, right);
}

function comparePrerelease(left: string, right: string): Comparison {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) return compareNumeric(left, right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return compare(left, right);
}

function versionParts(version: string): readonly [string[], string[] | undefined] | undefined {
  const match = version.trim().match(exactVersion)?.[1];
  if (match === undefined) return undefined;
  const build = match.indexOf('+');
  const withoutBuild = build === -1 ? match : match.slice(0, build);
  const separator = withoutBuild.indexOf('-');
  return separator === -1
    ? [withoutBuild.split('.'), undefined]
    : [withoutBuild.slice(0, separator).split('.'), withoutBuild.slice(separator + 1).split('.')];
}

function compareParts(
  left: readonly string[],
  right: readonly string[],
  comparePart: (left: string, right: string) => Comparison,
): Comparison {
  for (const [index, part] of left.entries()) {
    const other = right[index];
    if (other === undefined) return 1;
    const difference = comparePart(part, other);
    if (difference) return difference;
  }
  return compare(left.length, right.length);
}

export function compareHarnessVersions(left: string, right: string): Comparison | undefined {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  if (!leftParts || !rightParts) return undefined;
  const [leftRelease, leftPre] = leftParts;
  const [rightRelease, rightPre] = rightParts;
  const releaseDifference = compareParts(leftRelease, rightRelease, compareNumeric);
  if (releaseDifference) return releaseDifference;
  if (leftPre === undefined || rightPre === undefined) {
    return leftPre === rightPre ? 0 : leftPre === undefined ? 1 : -1;
  }
  return compareParts(leftPre, rightPre, comparePrerelease);
}

export interface HarnessCompatibilityAdvisory {
  readonly code: 'harness_version_unknown' | 'harness_version_newer_than_recorded';
  readonly message: string;
}

export function harnessCompatibilityAdvisory(
  reported: string | null | undefined,
  recorded: string,
): HarnessCompatibilityAdvisory | undefined {
  const comparison = reported == null ? undefined : compareHarnessVersions(reported, recorded);
  if (comparison === undefined) {
    return { code: 'harness_version_unknown', message: 'The harness version could not be compared with the recorded release.' };
  }
  if (comparison === 1) {
    return { code: 'harness_version_newer_than_recorded', message: 'The harness is newer than the recorded release.' };
  }
  return undefined;
}
