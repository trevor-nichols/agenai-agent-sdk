// ------------------------------------------------------------------------------------------------
//                canonicalPath.ts - Platform-neutral canonical absolute path check - Dependencies: none
// ------------------------------------------------------------------------------------------------

/** Equivalent to POSIX `path.isAbsolute(value) && path.normalize(value) === value`. */
export function isCanonicalAbsolutePath(value: string): boolean {
  if (!value.startsWith("/")) return false;
  const segments = value.slice(1).split("/");
  return segments.every((segment, index) =>
    segment !== "." && segment !== ".." && (segment !== "" || index === segments.length - 1));
}
