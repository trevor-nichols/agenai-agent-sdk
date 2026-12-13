export type Account = Readonly<Record<string, unknown>>;
export type NativeAccount = Readonly<{
  constructor: { name: string };
  credentials: { refresh_token?: string };
  key?: string;
  refreshToken?: unknown;
  credentialSourceType?: string;
  retrieveSubjectToken?: () => Promise<string>;
  sourceClient?: NativeAccount;
  handler?: { retrieveCachedResponse(): Promise<{ subjectToken: string } | undefined> };
}>;

/** The optional offline proof loads the frozen OpenCode extract and installed Google consumer after the package guard. */
export type Consumers = Readonly<{
  rawOtlp(text: string): Record<string, string>;
  parseOtlp(text: string): Record<string, string>;
  parseClaudeHeaders(text: string): Record<string, string>;
  parseClaudeHostDocument(text: string): Readonly<Record<string, string>> | undefined;
  readGoogleAccount(account: Account): NativeAccount;
  readGoogleDocument(text: string): Promise<NativeAccount>;
  googleRefreshForm(account: Account): Promise<string>;
  googleTokenRequests(account: Account): Promise<readonly Readonly<{ form?: string; authorization?: string;
    headers: Readonly<Record<string, string>> }>[]>;
}>;
export const consumers: Consumers | undefined = Reflect.get(globalThis, Symbol.for('agenai.opencode.credential-consumers'));
