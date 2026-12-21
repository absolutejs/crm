import type { PostgresQueryRunner } from "./postgresTokenStore";

/* Two processes creating the same table at once: Postgres reports a
 * duplicate in its catalog (23505) or an existing relation (42P07). */
const RACE_CODES = new Set(["23505", "42P07"]);

const codeOf = (error: unknown) => {
  if (!(error instanceof Object)) return undefined;
  const errno: unknown = Reflect.get(error, "errno");
  const code: unknown = Reflect.get(error, "code");
  return typeof errno === "string"
    ? errno
    : typeof code === "string"
      ? code
      : undefined;
};

/**
 * Run schema setup so processes starting at once against a fresh database
 * don't crash each other: a statement that loses the race to create a table
 * runs again, which waits for the winner and then finds the table there.
 */
export const tolerateConcurrentSetup =
  (query: PostgresQueryRunner): PostgresQueryRunner =>
  async <T>(sql: string, params?: unknown[]) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await query<T>(sql, params);
      } catch (error) {
        if (attempt >= 3 || !RACE_CODES.has(codeOf(error) ?? "")) throw error;
      }
    }
  };
