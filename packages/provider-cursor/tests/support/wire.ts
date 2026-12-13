// ------------------------------------------------------------------------------------------------
//                wire.ts - Traverse and mutate exact SDK recording positions
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import ts from 'typescript';
import { cursorSdkDeclarations } from '../../scripts/native-surface.js';

export type Path = readonly (number | string)[];

export function visit(value: unknown, test: (value: unknown, path: Path) => boolean, path: Path = []): Path[] {
  const found = test(value, path) ? [path] : [];
  if (Array.isArray(value)) return [...found, ...value.flatMap((entry, index) => visit(entry, test, [...path, index]))];
  if (value && typeof value === 'object') {
    return [...found, ...Object.entries(value).flatMap(([key, entry]) => visit(entry, test, [...path, key]))];
  }
  return found;
}

export function leaf(value: unknown, path: Path): unknown {
  return path.reduce((object, name) => object && typeof object === 'object' ? Reflect.get(object, name) : undefined, value);
}

export function replace<T>(input: T, path: Path, operation: (before: unknown) => unknown): T {
  const [key, ...rest] = path;
  if (key === undefined) return operation(input) as T;
  assert(input && typeof input === 'object');
  const cloned = Array.isArray(input) ? input.slice() : { ...input };
  assert(Reflect.set(cloned, key, replace(Reflect.get(input, key), rest, operation)));
  return cloned as T;
}

export function declaredClassifications() {
  const { checker, exported } = cursorSdkDeclarations();
  const branches = (type: ts.Type): readonly ts.Type[] => {
    const defined = checker.getNonNullableType(type);
    return defined.isUnion() ? defined.types : [defined];
  };
  function matching(type: ts.Type, value: unknown) {
    if (type.isStringLiteral()) return value === type.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
    return Object.entries(value).every(([key, entry]) => {
      const member = type.getProperty(key);
      if (!member?.valueDeclaration) return true;
      const candidate = branches(checker.getTypeOfSymbolAtLocation(member, member.valueDeclaration));
      return !candidate.length || !candidate.every((item) => item.isStringLiteral())
        || candidate.some((item) => item.isStringLiteral() && item.value === entry);
    });
  }

  return (name: string, value: unknown, path: Path) => {
    const symbol = exported.get(name);
    if (!symbol) throw new Error(`Missing Cursor declaration ${name}`);
    let candidates: readonly ts.Type[] = [checker.getDeclaredTypeOfSymbol(symbol)];
    let where = value;
    for (const key of path) {
      candidates = candidates.flatMap((type) => branches(type).filter((branch) => matching(branch, where)).flatMap((branch) => {
        if (typeof key === 'number') {
          const element = checker.getIndexTypeOfType(branch, ts.IndexKind.Number);
          return element ? [element] : [];
        }
        const member = branch.getProperty(key);
        const at = member?.valueDeclaration ?? member?.declarations?.[0];
        return member && at ? [checker.getTypeOfSymbolAtLocation(member, at)] : [];
      }));
      where = leaf(where, [key]);
    }
    return candidates.some((candidate) => {
      const kind = branches(candidate);
      return kind.length > 0 && kind.every((type) => type.isStringLiteral())
        && kind.some((type) => type.isStringLiteral() && type.value === where);
    });
  };
}
