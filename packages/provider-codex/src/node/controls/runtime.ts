// ------------------------------------------------------------------------------------------------
//                runtime.ts - Private verified binding for one approved launch
// ------------------------------------------------------------------------------------------------

import type { ControlExecution } from '@agen-ai/provider-kit/node';

import type { CodexControlAccess, CodexControlField, CodexControlMenu, CodexControlSelection } from '../../controlTypes.js';
import type { CodexControlSnapshot } from './discovery.js';

export type CodexControlExecution = ControlExecution<CodexControlSelection, CodexControlField, 'codex'>;

export interface CodexOpeningApproval {
  approvalPolicy: NonNullable<CodexControlSelection['approvalPolicy']>;
  approvalsReviewer: NonNullable<CodexControlSelection['approvalsReviewer']>;
}

export interface CodexControlRuntime extends CodexControlExecution {
  readonly workingDirectory: string;
  readonly menu: CodexControlMenu;
  readonly inheritedAccess?: CodexControlAccess;
  readonly inheritedApprovalPolicy?: CodexOpeningApproval['approvalPolicy'];
  readonly inheritedApprovalsReviewer?: CodexOpeningApproval['approvalsReviewer'];
  /** Native defaults can be absent from config/read. Pin the pair at thread/start intake. */
  openingApproval?: Readonly<CodexOpeningApproval>;
}

export interface CodexControlBinding {
  readonly readModelCatalog?: (scope: Readonly<{
    workingDirectory: string; route: 'chatgpt' | 'api_key'; version: string;
  }>) => string | undefined;
  readonly guard: (check: () => void) => void;
  readonly current: () => CodexControlRuntime;
  readonly observed: (snapshot: CodexControlSnapshot, checkGeneration: () => void) => void;
}
