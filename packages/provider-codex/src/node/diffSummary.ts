// ------------------------------------------------------------------------------------------------
//                diffSummary.ts - Bounded non-authoritative Codex live diff summaries
// ------------------------------------------------------------------------------------------------

import { Buffer } from 'node:buffer';

import { AGENT_ARTIFACT_CANDIDATE_MAX_BYTES } from '@agen-ai/agent-runtime';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CodexDiffSummary {
  readonly summary: string;
  readonly fileCount: number;
  readonly byteSize: number;
  readonly additions: number;
  readonly deletions: number;
  readonly binary?: true;
  readonly malformed?: true;
  readonly truncated?: boolean;
}

export interface CodexDiffAnalysis extends Omit<CodexDiffSummary, 'binary' | 'malformed'> {
  readonly binary: boolean;
  readonly malformed: boolean;
}

interface InspectedCodexDiff {
  readonly diff: string | null;
  readonly fileCount: number;
  readonly byteSize: number;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly malformed: boolean;
}

// ------------------------------------------------------------------------------------------------
//                Unified Diff Inspection
// ------------------------------------------------------------------------------------------------

const GIT_DIFF_TOKENIZED_HEADER_PATTERN =
  /^diff --git (?:(?:"(?:[^"\\]|\\.)*")|\S+) (?:(?:"(?:[^"\\]|\\.)*")|\S+)$/u;
const GIT_DIFF_STANDARD_HEADER_PATTERN = /^diff --git a\/.+ b\/.+$/u;
const UNIFIED_DIFF_HUNK_HEADER_PATTERN = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(?: .*)?$/u;

function isGitDiffHeader(line: string): boolean {
  return GIT_DIFF_TOKENIZED_HEADER_PATTERN.test(line) || GIT_DIFF_STANDARD_HEADER_PATTERN.test(line);
}

function* iterateCodexDiffLines(value: string): Generator<string> {
  let lineStart = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charCodeAt(index);
    if (character !== 10 && character !== 13) continue;

    yield value.slice(lineStart, index);
    if (character === 13 && value.charCodeAt(index + 1) === 10) index += 1;
    lineStart = index + 1;
  }
  yield value.slice(lineStart);
}

function inspectCodexDiff(value: unknown): InspectedCodexDiff {
  if (typeof value !== 'string') {
    return {
      diff: null,
      fileCount: 0,
      byteSize: 0,
      additions: 0,
      deletions: 0,
      binary: false,
      malformed: true,
    };
  }

  const byteSize = Buffer.byteLength(value, 'utf8');
  let fileCount = 0;
  let additions = 0;
  let deletions = 0;
  let binary = false;
  let malformed = false;
  let withinFile = false;
  let withinHunk = false;

  for (const line of iterateCodexDiffLines(value)) {
    if (line.startsWith('diff --git ')) {
      fileCount += 1;
      withinFile = true;
      withinHunk = false;
      if (!isGitDiffHeader(line)) malformed = true;
      continue;
    }

    const isBinaryMarker =
      line === 'GIT binary patch' || (line.startsWith('Binary files ') && line.endsWith(' differ'));
    if (isBinaryMarker) {
      binary = true;
      if (!withinFile) malformed = true;
      continue;
    }

    if (line.startsWith('@@')) {
      if (!withinFile) malformed = true;
      if (!UNIFIED_DIFF_HUNK_HEADER_PATTERN.test(line)) malformed = true;
      withinHunk = withinFile;
      continue;
    }
    if (!withinHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      if (!withinFile) malformed = true;
      continue;
    }
    if (line.startsWith('+')) {
      if (!withinHunk) {
        malformed = true;
        continue;
      }
      additions += 1;
      continue;
    }
    if (line.startsWith('-')) {
      if (!withinHunk) {
        malformed = true;
        continue;
      }
      deletions += 1;
    }
  }

  if (byteSize > 0 && fileCount === 0) malformed = true;

  return {
    diff: value,
    fileCount,
    byteSize,
    additions,
    deletions,
    binary,
    malformed,
  };
}

function summaryText(input: {
  readonly fileCount: number;
  readonly byteSize: number;
  readonly binary: boolean;
  readonly malformed: boolean;
  readonly truncated: boolean;
}): string {
  if (input.byteSize === 0 && !input.malformed) {
    return 'Codex reported no file changes.';
  }

  const fileSummary =
    input.fileCount === 1 ? 'Codex updated 1 file.' : `Codex updated ${input.fileCount} files.`;
  const details = [
    input.binary ? 'Binary changes are included.' : null,
    input.malformed ? 'The provider diff format was incomplete.' : null,
    input.truncated ? 'The complete diff is unavailable.' : null,
  ].filter((detail): detail is string => detail !== null);

  return [fileSummary, ...details].join(' ');
}

function summaryFromInspection(
  inspected: InspectedCodexDiff,
  truncated = inspected.byteSize > AGENT_ARTIFACT_CANDIDATE_MAX_BYTES,
): CodexDiffAnalysis {
  return {
    summary: summaryText({ ...inspected, truncated }),
    fileCount: inspected.fileCount,
    byteSize: inspected.byteSize,
    additions: inspected.additions,
    deletions: inspected.deletions,
    binary: inspected.binary,
    malformed: inspected.malformed,
    ...(truncated ? { truncated: true } : {}),
  };
}

// ------------------------------------------------------------------------------------------------
//                Public Live Summary Analysis
// ------------------------------------------------------------------------------------------------

export function analyzeCodexDiff(value: unknown): CodexDiffAnalysis {
  return summaryFromInspection(inspectCodexDiff(value));
}

export function summarizeCodexDiff(value: unknown): CodexDiffSummary {
  const { binary, malformed, ...summary } = analyzeCodexDiff(value);
  return {
    ...summary,
    ...(binary ? { binary: true as const } : {}),
    ...(malformed ? { malformed: true as const } : {}),
  };
}
