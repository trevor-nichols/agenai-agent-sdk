// ------------------------------------------------------------------------------------------------
//                dependentOptions.test.ts - Dependent option catalog invariants and schema contract
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import Ajv2020 from 'ajv/dist/2020.js';
import type { z } from 'zod/v4';

import { AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA } from '../src/jsonSchema/index.js';
import {
  AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH,
  safeParseAgentConfigurationCatalog,
} from '../src/public/index.js';
import { AgentConfigurationCatalogPortableSchema } from '../src/zod/configuration.js';
import { AgentCanonicalIdValueSchema } from '../src/zod/foundation.js';
import {
  AgentConfigurationCatalogSchema,
  AgentConfigurationDependentOptionsSchema,
} from '../src/zod/index.js';
import { dependentCatalog } from './dependentOptions.fixture.js';

interface LooseEntry {
  fieldKey: string;
  options: { optionId: string; label: string }[];
  defaultOptionId?: string;
}
interface LooseOption { optionId: string; label: string; dependentOptions?: LooseEntry[] }
interface LooseCatalog { revision: number; fields: { key: string; options?: LooseOption[] }[] }

const MODEL = 2;
const EFFORT = 3;
const SANDBOX = 4;
const LUNA = 1;
const lunaEntry = ['fields', MODEL, 'options', LUNA, 'dependentOptions', 0] as const;

function variant(change: (catalog: LooseCatalog) => void): LooseCatalog {
  const catalog = structuredClone(dependentCatalog()) as unknown as LooseCatalog;
  change(catalog);
  return catalog;
}
const optionOf = (catalog: LooseCatalog, field: number, option: number) =>
  catalog.fields[field]!.options![option]!;

function issuesOf(catalog: unknown) {
  const parsed = safeParseAgentConfigurationCatalog(catalog);
  assert.equal(parsed.success, false);
  return parsed.success
    ? []
    : parsed.issues.map(({ code, path, message }) => ({ code, path, message }));
}
const custom = (path: readonly (string | number)[], message: string) =>
  ({ code: 'custom', path, message });

// ------------------------------------------------------------------------------------------------
//                Accepted Catalogs
// ------------------------------------------------------------------------------------------------

test('a catalog with dependent options survives parsing and satisfies the generated JSON Schema', () => {
  const validate = new Ajv2020({ allErrors: true, strict: true, validateFormats: false })
    .compile(AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA.schema);
  for (const catalog of [dependentCatalog(), dependentCatalog({ effortKey: 'effort' })]) {
    const parsed = safeParseAgentConfigurationCatalog(catalog);
    assert.equal(parsed.success, true);
    if (parsed.success) assert.deepEqual(parsed.data, catalog);
    assert.equal(validate(catalog), true, JSON.stringify(validate.errors));
  }

  const nestedExtra = variant((catalog) => {
    Object.assign(optionOf(catalog, MODEL, LUNA).dependentOptions![0]!.options[1]!, { extra: true });
  });
  assert.equal(validate(nestedExtra), false);
  assert.deepEqual(issuesOf(nestedExtra).map(({ path }) => path), [[...lunaEntry, 'options', 1]]);
});

// ------------------------------------------------------------------------------------------------
//                Field References
// ------------------------------------------------------------------------------------------------

test('dependent options target another single-select field of the catalog', () => {
  const cases = [
    ['verbosity', 'Dependent options must target a field of the catalog.'],
    ['model', 'Dependent options cannot target their own field.'],
    ['context_turns', 'Dependent options must target a single-select field.'],
  ] as const;
  for (const [fieldKey, message] of cases) {
    const catalog = variant((draft) => {
      optionOf(draft, MODEL, LUNA).dependentOptions![0]!.fieldKey = fieldKey;
    });
    assert.deepEqual(issuesOf(catalog), [custom([...lunaEntry, 'fieldKey'], message)], fieldKey);
  }
});

test('a dependent field declares no dependent options of its own', () => {
  const catalog = variant((draft) => {
    optionOf(draft, EFFORT, 1).dependentOptions = [
      { fieldKey: 'sandbox', options: [{ optionId: 'read-only', label: 'Read only' }] },
    ];
  });
  const message = 'Dependent options cannot target a field that declares dependent options.';
  assert.deepEqual(issuesOf(catalog), [
    custom([...lunaEntry, 'fieldKey'], message),
    custom(['fields', MODEL, 'options', 2, 'dependentOptions', 0, 'fieldKey'], message),
  ]);
});

test('a dependent field has one controlling field', () => {
  const catalog = variant((draft) => {
    optionOf(draft, SANDBOX, 0).dependentOptions = [
      { fieldKey: 'reasoning_effort', options: [{ optionId: 'low', label: 'low' }] },
    ];
  });
  assert.deepEqual(issuesOf(catalog), [custom(
    ['fields', SANDBOX, 'options', 0, 'dependentOptions', 0, 'fieldKey'],
    'A dependent field must have one controlling field.',
  )]);
});

// ------------------------------------------------------------------------------------------------
//                Entry Order, Options and Defaults
// ------------------------------------------------------------------------------------------------

test('entries within one option are unique and ordered by fieldKey', () => {
  const sandboxEntry = { fieldKey: 'sandbox', options: [{ optionId: 'read-only', label: 'Read only' }] };
  const repeated = variant((draft) => {
    const luna = optionOf(draft, MODEL, LUNA);
    luna.dependentOptions = [luna.dependentOptions![0]!, structuredClone(luna.dependentOptions![0]!)];
  });
  const second = ['fields', MODEL, 'options', LUNA, 'dependentOptions', 1, 'fieldKey'];
  assert.deepEqual(issuesOf(repeated), [
    custom(second, 'Dependent option field keys must be unique within an option.'),
    custom(second, 'Dependent options must be ordered by fieldKey.'),
  ]);

  const unordered = variant((draft) => {
    const luna = optionOf(draft, MODEL, LUNA);
    luna.dependentOptions = [sandboxEntry, luna.dependentOptions![0]!];
  });
  assert.deepEqual(issuesOf(unordered), [
    custom(second, 'Dependent options must be ordered by fieldKey.'),
  ]);
});

test('entry options are unique, canonically ordered and present', () => {
  const entryOf = (draft: LooseCatalog) => optionOf(draft, MODEL, LUNA).dependentOptions![0]!;
  const repeated = variant((draft) => {
    const entry = entryOf(draft);
    entry.options = [entry.options[0]!, entry.options[1]!, entry.options[1]!, entry.options[3]!];
  });
  const third = [...lunaEntry, 'options', 2, 'optionId'];
  assert.deepEqual(issuesOf(repeated), [
    custom(third, 'Dependent option IDs must be unique within an entry.'),
    custom(third, 'Dependent options must use canonical optionId order.'),
  ]);

  const unordered = variant((draft) => {
    const entry = entryOf(draft);
    entry.options = [entry.options[0]!, entry.options[2]!, entry.options[1]!, entry.options[3]!];
  });
  assert.deepEqual(issuesOf(unordered), [
    custom(third, 'Dependent options must use canonical optionId order.'),
  ]);

  const empty = variant((draft) => {
    const entry = entryOf(draft);
    entry.options = [];
    delete entry.defaultOptionId;
  });
  assert.deepEqual(
    issuesOf(empty).map(({ code, path }) => ({ code, path })),
    [{ code: 'too_small', path: [...lunaEntry, 'options'] }],
  );

  const noEntries = variant((draft) => {
    optionOf(draft, MODEL, LUNA).dependentOptions = [];
  });
  assert.deepEqual(
    issuesOf(noEntries).map(({ code, path }) => ({ code, path })),
    [{ code: 'too_small', path: ['fields', MODEL, 'options', LUNA, 'dependentOptions'] }],
  );
});

test('a default option is one of its entry options', () => {
  const catalog = variant((draft) => {
    optionOf(draft, MODEL, LUNA).dependentOptions![0]!.defaultOptionId = 'ultra';
  });
  assert.deepEqual(issuesOf(catalog), [custom(
    [...lunaEntry, 'defaultOptionId'],
    'Dependent default option must be one of the entry options.',
  )]);
});

test('an option carries at most 100 entries, and an entry at most 100 options', () => {
  const validate = new Ajv2020({ allErrors: true, strict: true, validateFormats: false })
    .compile(AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA.schema);
  const tooManyOptions = variant((draft) => {
    const entry = optionOf(draft, MODEL, LUNA).dependentOptions![0]!;
    entry.options = Array.from({ length: 101 }, (_, index) => {
      const optionId = `e${String(index).padStart(3, '0')}`;
      return { optionId, label: optionId };
    });
    delete entry.defaultOptionId;
  });
  const tooManyEntries = variant((draft) => {
    const option = optionOf(draft, MODEL, LUNA);
    option.dependentOptions = Array.from({ length: 101 }, () => structuredClone(option.dependentOptions![0]!));
  });
  const cases = [
    [tooManyOptions, [...lunaEntry, 'options']],
    [tooManyEntries, ['fields', MODEL, 'options', LUNA, 'dependentOptions']],
  ] as const;
  for (const [catalog, path] of cases) {
    const tooBig = issuesOf(catalog).filter(({ code }) => code === 'too_big').map((issue) => issue.path);
    assert.deepEqual(tooBig, [path]);
    assert.equal(validate(catalog), false);
    assert.ok(validate.errors?.some(({ keyword, instancePath }) =>
      keyword === 'maxItems' && instancePath === `/${path.join('/')}`), JSON.stringify(validate.errors));
  }
});

// ------------------------------------------------------------------------------------------------
//                Catalog Budget
// ------------------------------------------------------------------------------------------------

test(`a catalog carries at most ${AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH} dependent options`, () => {
  const efforts = Array.from({ length: 100 }, (_, index) => {
    const optionId = `e${String(index).padStart(3, '0')}`;
    return { optionId, label: optionId };
  });
  const catalogWith = (models: number) => ({
    revision: 1,
    fields: [
      {
        key: 'effort', revision: 1, label: 'Effort', scope: 'session',
        applicationTiming: 'next_session', mutable: true, fieldKind: 'single_select',
        currentValue: 'e000', options: efforts,
      },
      {
        key: 'model', revision: 1, label: 'Model', scope: 'session',
        applicationTiming: 'next_session', mutable: true, fieldKind: 'single_select',
        currentValue: 'm00',
        options: Array.from({ length: models }, (_, index) => ({
          optionId: `m${String(index).padStart(2, '0')}`,
          label: `Model ${index}`,
          dependentOptions: [{ fieldKey: 'effort', options: efforts }],
        })),
      },
    ],
  });
  assert.equal(safeParseAgentConfigurationCatalog(catalogWith(50)).success, true);
  assert.deepEqual(issuesOf(catalogWith(51)), [custom(
    ['fields', 1, 'options', 50, 'dependentOptions', 0, 'options'],
    `Configuration catalogs cannot carry more than ${AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH} dependent options.`,
  )]);
});

// ------------------------------------------------------------------------------------------------
//                Schema Contract
// ------------------------------------------------------------------------------------------------

type Schema = z.core.$ZodType;
const definitionOf = (schema: Schema) => (schema as z.core.$ZodTypes)._zod.def;

function unwrapped(schema: Schema): Readonly<{ schema: Schema; wrappers: readonly string[] }> {
  const wrappers: string[] = [];
  let current = schema;
  for (let definition = definitionOf(current); 'innerType' in definition; definition = definitionOf(current)) {
    wrappers.push(definition.type);
    current = definition.innerType;
  }
  return { schema: current, wrappers };
}
function objectShape(schema: Schema) {
  const definition = definitionOf(unwrapped(schema).schema);
  assert.equal(definition.type, 'object');
  const { shape, catchall } = definition as z.core.$ZodObjectDef;
  assert.equal(catchall && definitionOf(catchall).type, 'never', 'strict object');
  return shape;
}
function arrayElement(schema: Schema): Schema {
  const definition = definitionOf(unwrapped(schema).schema);
  assert.equal(definition.type, 'array');
  return (definition as z.core.$ZodArrayDef).element;
}

test('dependent options follow the shared identity, text and wrapper schemas', () => {
  for (const catalogSchema of [AgentConfigurationCatalogPortableSchema, AgentConfigurationCatalogSchema]) {
    const fieldUnion = definitionOf(arrayElement(objectShape(catalogSchema).fields)) as z.core.$ZodUnionDef;
    const singleSelect = fieldUnion.options.find(
      (branch) => branch._zod.propValues?.fieldKind?.has('single_select'),
    );
    assert.ok(singleSelect);
    const option = objectShape(arrayElement(objectShape(singleSelect).options!));

    const dependentOptions = unwrapped(option.dependentOptions!);
    assert.deepEqual(dependentOptions.wrappers, ['optional', 'readonly']);
    const entrySchema = arrayElement(dependentOptions.schema);
    assert.equal(entrySchema, AgentConfigurationDependentOptionsSchema);
    assert.deepEqual(unwrapped(entrySchema).wrappers, ['readonly']);

    const entry = objectShape(entrySchema);
    assert.equal(entry.fieldKey, AgentCanonicalIdValueSchema);
    assert.deepEqual(unwrapped(entry.defaultOptionId!), {
      schema: AgentCanonicalIdValueSchema,
      wrappers: ['optional'],
    });
    assert.deepEqual(unwrapped(entry.options!).wrappers, ['readonly']);
    const descriptorSchema = arrayElement(entry.options!);
    assert.deepEqual(unwrapped(descriptorSchema).wrappers, ['readonly']);

    const descriptor = objectShape(descriptorSchema);
    assert.deepEqual(Object.keys(descriptor), ['optionId', 'label', 'description']);
    assert.equal(descriptor.optionId, AgentCanonicalIdValueSchema);
    assert.equal(descriptor.optionId, option.optionId);
    assert.equal(descriptor.label, option.label);
    assert.equal(descriptor.description, option.description);
  }
});
