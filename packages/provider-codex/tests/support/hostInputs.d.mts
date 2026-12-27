export const CODEX_HOST_INPUTS: readonly string[];
export function codexFixtureHostPath(path: string): string | undefined;
export function withCodexHostInputs<T>(use: () => Promise<T>): Promise<T>;
export function codexHostReads(): { requested: string[]; reached: string[] };
export function observeCodexReads<T>(observer: (api: string, path: string) => void, use: () => T): T;
