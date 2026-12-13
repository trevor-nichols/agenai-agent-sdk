// ------------------------------------------------------------------------------------------------
//                capture-sanitization.ts - Reproducible substitutions for Cursor SDK recordings
// ------------------------------------------------------------------------------------------------

export function createCursorCaptureSanitizer({ apiKey, workspace, home }: {
  apiKey?: string; workspace?: string; home?: string;
}) {
  const ids = new Map<string, string>();
  function text(value: string) {
    if (apiKey) value = value.replaceAll(apiKey, '[credential]');
    if (workspace) value = value.replaceAll(workspace, '/workspace');
    if (home && home !== '/') value = value.replaceAll(home, '/home/fixture');
    return value
      .replace(/(^|[a-z][\w+.-]*:\/\/[^/?#\s"'<>]*|[^\w./-]|[ab]\/)(?:\/Users\/|\/home\/|\/System\/Volumes\/Data\/Users\/)[^/?&#=\s"'<>]+/giu,
        '$1/home/fixture')
      .replace(/<timestamp>[^<]*<\/timestamp>/gu, '<timestamp>[omitted]</timestamp>')
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu, '[email]')
      .replace(/\b(?:composer_call_[\w-]+|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\b/giu, (id) => {
        const ordinal = String(ids.size + 1);
        const alias = ids.get(id) ?? (id.startsWith('composer_call_')
          ? `composer_call_fixture${ordinal.padStart(4, '0')}`
          : `00000000-0000-4000-8000-${ordinal.padStart(12, '0')}`);
        ids.set(id, alias);
        return alias;
      });
  }
  return function sanitize(key: string, value: unknown): unknown {
    if (/^(apiKey|apiKeyName|email|userId|teamId|userFirstName|userLastName)$/iu.test(key)) return undefined;
    if (value instanceof Error) return { name: value.name, message: value.message, code: Reflect.get(value, 'code'),
      status: Reflect.get(value, 'status'), statusCode: Reflect.get(value, 'statusCode') };
    return typeof value === 'string' ? text(value) : value;
  };
}
