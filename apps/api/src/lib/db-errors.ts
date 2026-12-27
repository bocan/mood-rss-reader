/**
 * True when err is Postgres' unique-violation (SQLSTATE 23505). Drizzle
 * wraps driver errors, so walk the cause chain for the code.
 */
export function isUniqueViolation(err: unknown): boolean {
  for (let e = err; typeof e === 'object' && e !== null; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: string }).code === '23505') return true;
  }
  return false;
}
