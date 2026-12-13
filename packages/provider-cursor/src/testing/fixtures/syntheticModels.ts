// ------------------------------------------------------------------------------------------------
//                syntheticModels.ts - Synthetic Cursor model catalog with each row shape the provider reads
// ------------------------------------------------------------------------------------------------

import type { SDKModel } from '@cursor/sdk';

type Value = readonly [value: string, displayName?: string];

const parameter = (id: string, displayName: string, ...values: readonly Value[]) => ({
  id, displayName, values: values.map(([value, label]) => label === undefined ? { value } : { value, displayName: label }),
});

const variant = (displayName: string, params: Readonly<Record<string, string>>, marks: { isDefault?: true; isMaxMode?: true } = {}) => ({
  params: Object.entries(params).map(([id, value]) => ({ id, value })), displayName, ...marks,
});

const low: Value = ['low', 'Low'];
const medium: Value = ['medium', 'Medium'];
const high: Value = ['high', 'High'];
const extraHigh: Value = ['xhigh', 'Extra high'];
const max: Value = ['max', 'Max'];
const unnamed: readonly Value[] = [['false'], ['true']];
const fast = () => parameter('fast', 'Fast', ['false'], ['true', 'Fast']);

// Some labels carry zero-width spaces, as Cursor's own labels can.
export const syntheticModels: SDKModel[] = [
  { id: 'default', displayName: 'Auto', aliases: ['auto'], variants: [variant('Auto', {}, { isDefault: true })] },
  { id: 'orbit-5', displayName: 'Orbit 5', parameters: [
    parameter('context', 'Context', ['256k', '256K'], ['500k', '500K']),
    parameter('reasoning_effort', 'Effort', low, medium, high, extraHigh),
    parameter('fast', 'Fast', ['false'], ['true', 'Fast\u200b\u200b']),
  ], variants: [
    variant('Orbit 5 low', { context: '256k', reasoning_effort: 'low', fast: 'false' }),
    variant('Orbit 5 high', { context: '256k', reasoning_effort: 'high', fast: 'false' }),
    variant('Orbit 5 high fast\u200b\u200b', { context: '256k', reasoning_effort: 'high', fast: 'true' }),
    variant('Orbit 5 500K extra high', { context: '500k', reasoning_effort: 'xhigh', fast: 'false' }, { isMaxMode: true }),
    variant('Orbit 5 500K high fast\u200b\u200b', { context: '500k', reasoning_effort: 'high', fast: 'true' },
      { isDefault: true, isMaxMode: true }),
  ] },
  // Its variants set `preview`, which the row does not declare.
  { id: 'lumen-3-2', displayName: 'Lumen 3.2', aliases: ['lumen-latest', 'lumen', 'lumen-3.2'], parameters: [
    parameter('context', 'Context', ['300k', '300K'], ['1m', '1M']),
    parameter('effort', 'Effort', low, medium, high, extraHigh, max),
    fast(),
  ], variants: [
    variant('Lumen 3.2', { preview: 'false', context: '300k', effort: 'medium', fast: 'false' }),
    variant('Lumen 3.2 1M', { preview: 'false', context: '1m', effort: 'medium', fast: 'false' }, { isDefault: true, isMaxMode: true }),
    variant('Lumen 3.2 1M max', { preview: 'false', context: '1m', effort: 'max', fast: 'false' }, { isMaxMode: true }),
    variant('Lumen 3.2 fast', { preview: 'false', context: '300k', effort: 'medium', fast: 'true' }),
  ] },
  { id: 'lumen-2-8', displayName: 'Lumen 2.8', aliases: ['lumen', 'lumen-2.8'], parameters: [
    parameter('thinking', 'Thinking', ...unnamed),
    parameter('context', 'Context', ['200k', '200K'], ['1m', '1M']),
    parameter('effort', 'Effort', low, medium, high, max),
  ], variants: [
    variant('Lumen 2.8', { thinking: 'false', context: '200k', effort: 'high' }),
    variant('Lumen 2.8 thinking', { thinking: 'true', context: '200k', effort: 'high' }),
    variant('Lumen 2.8 1M thinking', { thinking: 'true', context: '1m', effort: 'high' }, { isDefault: true, isMaxMode: true }),
  ] },
  { id: 'lumen-2-5', displayName: 'Lumen 2.5', aliases: ['lumen', 'lumen-2.5'], parameters: [parameter('thinking', 'Thinking', ...unnamed)],
    variants: [variant('Lumen 2.5', { thinking: 'false' }), variant('Lumen 2.5 thinking', { thinking: 'true' }, { isDefault: true })] },
  { id: 'quill-4.1', displayName: 'Quill 4.1', aliases: ['quill-4-1'], parameters: [
    parameter('context', 'Context', ['272k', '272K'], ['1m', '1M']),
    parameter('reasoning', 'Reasoning', ['none', 'None'], low, medium, high, ['extra-high', 'Extra high']),
    fast(),
  ], variants: [
    variant('Quill 4.1', { context: '272k', reasoning: 'medium', fast: 'false' }),
    variant('Quill 4.1 1M', { context: '1m', reasoning: 'medium', fast: 'false' }, { isDefault: true, isMaxMode: true }),
    variant('Quill 4.1 extra high fast', { context: '272k', reasoning: 'extra-high', fast: 'true' }),
  ] },
  { id: 'tern-2', displayName: 'Tern 2', aliases: ['tern-latest', 'tern'], parameters: [fast()],
    variants: [variant('Tern 2', { fast: 'false' }), variant('Tern 2 fast', { fast: 'true' }, { isDefault: true })] },
  { id: 'sable-1.3', displayName: 'Sable 1.3', aliases: ['sable'], parameters: [
    parameter('context', 'Context', ['300k', '300K'], ['1m', '1M']),
    parameter('effort', 'Effort', ['minimal', 'Minimal'], low, medium, high, extraHigh, max),
  ], variants: [
    variant('Sable 1.3 minimal', { context: '300k', effort: 'minimal' }),
    variant('Sable 1.3 1M high', { context: '1m', effort: 'high' }, { isDefault: true, isMaxMode: true }),
  ] },
  { id: 'cinder-v4-flash', displayName: 'Cinder V4 Flash', parameters: [
    parameter('reasoning_effort', 'Reasoning', ['none', 'None'], low, medium, high, max),
  ], variants: [
    variant('Cinder V4 Flash none', { reasoning_effort: 'none' }),
    variant('Cinder V4 Flash max', { reasoning_effort: 'max' }, { isDefault: true }),
  ] },
  { id: 'harbor-3', displayName: 'Harbor 3', aliases: ['harbor-latest', 'harbor'], variants: [variant('Harbor 3', {}, { isDefault: true })] },
  { id: 'harbor-2-flash', displayName: 'Harbor 2 Flash', variants: [variant('Harbor 2 Flash', {}, { isDefault: true })] },
];
