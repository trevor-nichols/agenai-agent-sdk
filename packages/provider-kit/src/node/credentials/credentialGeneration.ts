// ------------------------------------------------------------------------------------------------
//                credentialGeneration.ts - In-memory protected credential generations - Node crypto
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import type { ProviderCredentialAuthority } from './authority.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type CredentialGenerationAuthority = ProviderCredentialAuthority;

export interface CredentialGenerationTracker {
  readonly observe: (authority: CredentialGenerationAuthority) => string;
  readonly invalidate: () => void;
}

// ------------------------------------------------------------------------------------------------
//                Tracker
// ------------------------------------------------------------------------------------------------

const SHA256 = /^[0-9a-f]{64}$/u;
const AUTHORITY_KEYS = Object.freeze(['contentDigest', 'device', 'inode']);

interface CredentialGeneration {
  readonly authority: CredentialGenerationAuthority;
  readonly sourceId: string;
}

function normalizeAuthority(
  authority: CredentialGenerationAuthority,
): CredentialGenerationAuthority {
  if (
    authority === null
    || typeof authority !== 'object'
    || Object.keys(authority).length !== AUTHORITY_KEYS.length
    || !AUTHORITY_KEYS.every((key) => Object.hasOwn(authority, key))
  ) {
    throw new TypeError('credential_generation_authority_invalid');
  }

  const { device, inode, contentDigest } = authority;
  if (
    !Number.isSafeInteger(device)
    || device < 0
    || !Number.isSafeInteger(inode)
    || inode < 0
    || typeof contentDigest !== 'string'
    || !SHA256.test(contentDigest)
  ) {
    throw new TypeError('credential_generation_authority_invalid');
  }

  return Object.freeze({ device, inode, contentDigest });
}

function sameAuthority(
  left: CredentialGenerationAuthority,
  right: CredentialGenerationAuthority,
): boolean {
  return left.device === right.device
    && left.inode === right.inode
    && left.contentDigest === right.contentDigest;
}

export function createCredentialGenerationTracker(): CredentialGenerationTracker {
  let current: CredentialGeneration | undefined;

  const observe = (authority: CredentialGenerationAuthority): string => {
    let normalized: CredentialGenerationAuthority;
    try {
      normalized = normalizeAuthority(authority);
    } catch (error) {
      current = undefined;
      throw error;
    }

    if (current && sameAuthority(current.authority, normalized)) {
      return current.sourceId;
    }

    current = undefined;
    const next = Object.freeze({
      authority: normalized,
      sourceId: randomUUID(),
    });
    current = next;
    return next.sourceId;
  };

  const invalidate = (): void => {
    current = undefined;
  };

  return Object.freeze({ observe, invalidate });
}
