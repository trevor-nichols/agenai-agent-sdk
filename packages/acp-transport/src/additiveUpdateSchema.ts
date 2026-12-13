// ------------------------------------------------------------------------------------------------
//                additiveUpdateSchema.ts - Forward-compatible inbound ACP schema projection
// ------------------------------------------------------------------------------------------------

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function newString(values: readonly unknown[]) {
  return values.length && values.every((value) => typeof value === 'string')
    ? { type: 'string', minLength: 1, not: { enum: values } } : undefined;
}

/** Strict variants still validate in full. Only distinct new strings or discriminator tags take this branch. */
export function additiveInboundDefinitions(definitions: Readonly<Record<string, unknown>>) {
  function extend(value: unknown, allowUnknownTag = true): unknown {
    if (Array.isArray(value)) return value.map((child) => extend(child));
    if (value === null || typeof value !== 'object') return value;
    const schema = record(value);
    const mapped = Object.fromEntries(Object.entries(schema).map(([key, child]) => [key, extend(child)]));
    if (schema.additionalProperties === false && schema.properties !== undefined) delete mapped.additionalProperties;
    if (Array.isArray(schema.enum)) {
      const extra = newString(schema.enum);
      if (extra) {
        delete mapped.enum;
        mapped.allOf = [...(Array.isArray(mapped.allOf) ? mapped.allOf : []), { anyOf: [{ enum: schema.enum }, extra] }];
      }
    }
    if (!allowUnknownTag || !Array.isArray(schema.oneOf)) return mapped;
    const field = record(schema.discriminator).propertyName;
    const variants = schema.oneOf.map(record);
    if (typeof field === 'string') {
      const extra = newString(variants.map((variant) => record(record(variant.properties)[field]).const));
      if (extra) mapped.oneOf = [...mapped.oneOf as unknown[], {
        type: 'object', required: [field], properties: { [field]: extra },
      }];
    } else {
      const extra = newString(variants.map((variant) => variant.const));
      if (extra) mapped.oneOf = [...mapped.oneOf as unknown[], extra];
    }
    return mapped;
  }
  return Object.fromEntries(Object.entries(definitions).map(([name, schema]) =>
    [name, extend(schema, name !== 'SessionUpdate')]));
}
