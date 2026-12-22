// Postgres takes at most 65,535 parameters per statement, and none of these rows binds more than a dozen.
const ROWS_PER_STATEMENT = 1000;

/** Splits rows into groups small enough for one statement each, however many a call brings. */
export function statementChunks<T>(rows: T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < rows.length; start += ROWS_PER_STATEMENT) {
    chunks.push(rows.slice(start, start + ROWS_PER_STATEMENT));
  }
  return chunks;
}
