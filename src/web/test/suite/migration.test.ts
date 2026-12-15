import * as assert from "assert";
import * as vscode from "vscode";
import {
  migrateLegacyBackend,
  migrateRenamedSettings,
  migrateSettingScope,
} from "../../state";

const cfg = vscode.workspace.getConfiguration("cube-oss");
const globalVal = (key: string): unknown =>
  cfg.inspect<unknown>(key)?.globalValue;

const fakeConfig = (values: Record<string, unknown>) => {
  const updates: Array<[string, unknown]> = [];
  const config = {
    // Migration reads the source scope, not the effective value.
    inspect: (key: string) => ({ globalValue: values[key] }),
    update: async (key: string, value: unknown) => {
      updates.push([key, value]);
      if (value === undefined) delete values[key];
      else values[key] = value;
    },
  } as unknown as vscode.WorkspaceConfiguration;
  return { cfg: config, updates };
};

suite("migrateSettingScope", () => {
  const scope = "globalValue" as const;
  const target = vscode.ConfigurationTarget.Global;

  test("copies the legacy value to the new key, then clears the legacy key", async () => {
    const { cfg, updates } = fakeConfig({ convertWebp: false });
    await migrateSettingScope(
      cfg,
      "convertWebp",
      "webp.convert",
      target,
      scope,
    );
    assert.deepStrictEqual(updates, [
      ["webp.convert", false],
      ["convertWebp", undefined],
    ]);
  });

  test("keeps an existing new-key value and only clears the legacy key", async () => {
    const { cfg, updates } = fakeConfig({
      convertWebp: false,
      "webp.convert": true,
    });
    await migrateSettingScope(
      cfg,
      "convertWebp",
      "webp.convert",
      target,
      scope,
    );
    assert.deepStrictEqual(updates, [["convertWebp", undefined]]);
  });

  test("does nothing when the legacy key is unset", async () => {
    const { cfg, updates } = fakeConfig({});
    await migrateSettingScope(
      cfg,
      "convertWebp",
      "webp.convert",
      target,
      scope,
    );
    assert.deepStrictEqual(updates, []);
  });
});

suite("migrateRenamedSettings", () => {
  teardown(async () => {
    await cfg.update(
      "webp.convert",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
  });

  test("leaves everything untouched when no legacy value was ever set", async () => {
    await migrateRenamedSettings();
    assert.strictEqual(globalVal("webp.convert"), undefined);
    assert.strictEqual(globalVal("convertWebp"), undefined);
  });

  test("keeps an existing value for the new key", async () => {
    await cfg.update("webp.convert", true, vscode.ConfigurationTarget.Global);
    await migrateRenamedSettings();
    assert.strictEqual(globalVal("webp.convert"), true);
  });
});

suite("migrateLegacyBackend", () => {
  teardown(async () => {
    for (const key of ["backends", "api.url", "bucket.default"])
      await cfg.update(key, undefined, vscode.ConfigurationTarget.Global);
  });

  const fakeSecrets = (values: Record<string, string | undefined>) => {
    const calls: string[] = [];
    return {
      calls,
      get: async (key: string) => values[key],
      store: async (key: string, value: string) => {
        values[key] = value;
        calls.push(`store:${key}`);
      },
      delete: async (key: string) => {
        delete values[key];
        calls.push(`delete:${key}`);
      },
    };
  };

  test("creates the first backend from legacy api.url and moves the key", async () => {
    const secrets = fakeSecrets({ "cube.apiKey": "k1" });
    const values: Record<string, unknown> = {
      "api.url": "https://oss.example.com",
    };
    await migrateLegacyBackend(fakeConfig(values).cfg, secrets);
    const backends = values["backends"] as {
      id: string;
      name: string;
      url: string;
    }[];
    assert.strictEqual(backends.length, 1);
    assert.strictEqual(backends[0].name, "oss.example.com");
    assert.strictEqual(backends[0].url, "https://oss.example.com");
    assert.ok(backends[0].id);
    assert.deepStrictEqual(secrets.calls, [
      `store:cube.apiKey.${backends[0].id}`,
      "delete:cube.apiKey",
    ]);
    assert.strictEqual(values["api.url"], undefined);
  });

  test("does nothing without legacy values", async () => {
    const secrets = fakeSecrets({});
    const values: Record<string, unknown> = {};
    await migrateLegacyBackend(fakeConfig(values).cfg, secrets);
    assert.deepStrictEqual(Object.keys(values), []);
    assert.deepStrictEqual(secrets.calls, []);
    assert.strictEqual(globalVal("backends"), undefined);
  });

  test("keeps configured backends untouched", async () => {
    await cfg.update(
      "backends",
      [{ id: "x", name: "n", url: "https://x.example.com" }],
      vscode.ConfigurationTarget.Global,
    );
    const secrets = fakeSecrets({ "cube.apiKey": "k1" });
    await migrateLegacyBackend(
      fakeConfig({ "api.url": "https://oss.example.com" }).cfg,
      secrets,
    );
    const backends = globalVal("backends") as { id: string }[];
    assert.strictEqual(backends.length, 1);
    assert.strictEqual(backends[0].id, "x");
    assert.deepStrictEqual(secrets.calls, []);
  });

  test("converts a legacy string default bucket to the object form", async () => {
    await cfg.update(
      "backends",
      [{ id: "x", name: "n", url: "https://x.example.com" }],
      vscode.ConfigurationTarget.Global,
    );
    await migrateLegacyBackend(
      fakeConfig({ "bucket.default": "photos" }).cfg,
      fakeSecrets({}),
    );
    assert.deepStrictEqual(globalVal("bucket.default"), {
      backend: "x",
      bucket: "photos",
    });
  });
});
