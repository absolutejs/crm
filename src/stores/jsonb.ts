/**
 * Read a JSONB column whatever the driver hands back. Bun's SQL and
 * postgres.js encode a string bound to `$n::jsonb` as a JSON string, so rows
 * written that way hold a string that holds the object; node-postgres parses
 * it. Writes now cast through text (`$n::text::jsonb`) so every driver stores
 * the object, and reads unwrap rows saved before that.
 */
export const fromJsonb = <Value>(value: unknown): Value => {
  let current = value;
  for (let depth = 0; depth < 2 && typeof current === "string"; depth += 1)
    current = JSON.parse(current);
  return current as Value;
};
