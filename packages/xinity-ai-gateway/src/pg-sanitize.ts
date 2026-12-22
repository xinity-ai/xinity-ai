/** Postgres refuses U+0000 and unpaired surrogates, in jsonb keys as well as values. */
function isStorable(value: unknown): boolean {
  if (typeof value === "string") return !value.includes("\0") && value.isWellFormed();
  if (Array.isArray(value)) return value.every(isStorable);
  if (value !== null && typeof value === "object") {
    // Runs on every stored call: Object.entries would allocate a pair per field.
    for (const key of Object.keys(value)) {
      if (!isStorable(key) || !isStorable((value as Record<string, unknown>)[key])) return false;
    }
  }
  return true;
}

function sanitizeString(value: string): string {
  return value.replaceAll("\0", "").toWellFormed();
}

function sanitize(value: unknown): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [sanitizeString(key), sanitize(entry)]));
  }
  return value;
}

/** For JSON data only. Returns the value itself, not a copy, when nothing needs replacing. */
export function sanitizeForPg<T>(value: T): T {
  return isStorable(value) ? value : sanitize(value) as T;
}
