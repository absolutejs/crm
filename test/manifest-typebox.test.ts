import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings is a typebox 1.x object schema", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every tool input is a typebox 1.x object or union schema", () => {
    for (const [name, tool] of Object.entries(manifest.tools)) {
      const recognised = Type.IsObject(tool.input) || Type.IsUnion(tool.input);
      expect({ name, recognised }).toEqual({ name, recognised: true });
    }
  });

  test("implementation settings defaults are applied by Value.Default", () => {
    const postgresTokenStore = manifest.implements.find(
      (implementation) =>
        implementation.factory === "createPostgresCRMTokenStore",
    );
    expect(postgresTokenStore?.settings).toBeDefined();
    const settings = postgresTokenStore?.settings;
    if (settings === undefined) return;
    expect(Type.IsObject(settings)).toBe(true);
    expect(Value.Default(settings, {})).toEqual({
      autoMigrate: true,
      tableName: "crm_tokens",
    });
  });
});
