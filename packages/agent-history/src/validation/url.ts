// Not URL.canParse: once Node 22 optimizes it, it rejects a valid one-byte string with a
// non-ASCII character, such as https://tëst.example.invalid/x. URL.parse needs Node 22.1.
export function parseUrl(value: string): URL | undefined {
  try { return new URL(value); }
  catch { return undefined; }
}
