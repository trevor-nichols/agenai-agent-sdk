import { codexRecord, type CodexJsonObject, type CodexJsonValue } from './protocol.js';

/** The raw choices that the Codex form mapper can offer for this property. */
export function codexMcpChoices(schema: CodexJsonObject): readonly Readonly<{ value: string; title: CodexJsonValue | undefined; index: number }>[] {
  const items = codexRecord(schema.items);
  const titled = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(items.anyOf) ? items.anyOf : undefined;
  const options = titled
    ? titled.map((option) => ({ value: codexRecord(option).const, title: codexRecord(option).title }))
    : (Array.isArray(schema.enum) ? schema.enum : Array.isArray(items.enum) ? items.enum : [])
      .map((value, index) => ({ value, title: Array.isArray(schema.enumNames) ? schema.enumNames[index] : undefined }));
  return options.flatMap(({ value, title }, index) => typeof value === 'string' ? [{ value, title, index }] : []);
}
