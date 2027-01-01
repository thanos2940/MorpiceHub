function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structural sharing for JSON payloads: returns `prev` when `next` is deeply
 * equal, otherwise a copy of `next` that reuses every unchanged branch of
 * `prev`. An unchanged poll therefore keeps its reference and React bails out.
 */
export function shareStructure<T>(prev: T | null | undefined, next: T): T {
  if (Object.is(prev, next)) return next;

  if (Array.isArray(prev) && Array.isArray(next)) {
    let same = prev.length === next.length;
    const merged = next.map((item, index) => {
      const shared = index < prev.length ? shareStructure(prev[index], item) : item;
      if (!Object.is(shared, prev[index])) same = false;
      return shared;
    });
    return (same ? prev : merged) as T;
  }

  if (isPlainObject(prev) && isPlainObject(next)) {
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(prev).length;
    const merged: Record<string, unknown> = {};
    for (const key of keys) {
      const known = Object.prototype.hasOwnProperty.call(prev, key);
      merged[key] = known ? shareStructure(prev[key], next[key]) : next[key];
      if (!known || !Object.is(merged[key], prev[key])) same = false;
    }
    return (same ? prev : merged) as T;
  }

  return next;
}
