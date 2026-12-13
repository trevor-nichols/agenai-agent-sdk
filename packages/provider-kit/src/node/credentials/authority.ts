// ------------------------------------------------------------------------------------------------
//                authority.ts - Provider credential authority evidence
// ------------------------------------------------------------------------------------------------

export interface ProviderCredentialAuthority {
  readonly device: number;
  readonly inode: number;
  readonly contentDigest: string;
}
