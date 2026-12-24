// ------------------------------------------------------------------------------------------------
//                contracts.ts - Trusted local account authority and non-secret lifecycle outcomes
// ------------------------------------------------------------------------------------------------

import type { Sandbox, SandboxRequestInput } from '@agen-ai/sandbox';
import type { DockerSandboxBackendOptions } from '../../policy/options.js';

export interface DockerAccountStoreOptions {
  readonly backend: DockerSandboxBackendOptions;
  /** Existing private directory on a local Linux filesystem, owned by this user. */
  readonly directory: string;
  readonly owner: string;
  readonly trustBoundary: string;
}

export interface DockerAccountScope {
  readonly provider: 'codex';
  readonly method: 'chatgptDeviceCode';
}

export type DockerAccountPurpose = 'login' | 'work' | 'verify' | 'logout';
export type DockerAccountState = 'pending' | 'busy' | 'needs_reconciliation' | 'needs_verification' | 'ready' | 'signed_out' | 'removed';
export interface DockerAccountStatus { readonly state: DockerAccountState }

export interface DockerAccountLease {
  readonly sandbox: Sandbox;
  /** Supply the trusted supervisor's opaque native identity, never a token. Check before dispatching work. */
  verifyIdentity(identity: string): void;
}

export interface DockerAccountStore {
  create(scope: DockerAccountScope): Promise<string>;
  inspect(reference: string): Promise<DockerAccountStatus>;
  withLease<T>(reference: string, purpose: DockerAccountPurpose, request: SandboxRequestInput,
    operation: (lease: DockerAccountLease) => Promise<T>): Promise<T>;
  reconcile(reference: string): Promise<DockerAccountStatus>;
  /** Deletes local storage only. Native logout, when possible, is a separate lease. */
  remove(reference: string): Promise<DockerAccountStatus>;
}

export const accountFailures = ['busy', 'unavailable', 'identity_mismatch', 'sign_in_required',
  'needs_reconciliation', 'needs_verification'] as const;

export type DockerAccountFailure = typeof accountFailures[number];

export class DockerAccountError extends Error {
  constructor(readonly code: DockerAccountFailure) {
    super(`Docker account operation failed (${code}).`);
    this.name = 'DockerAccountError';
  }
}
