import * as assert from "assert";
import * as vscode from "vscode";
import {
  migrateCdnKeys,
  migrateLegacyBackend,
  migrateRenamedSettings,
  migrateSettingScope,
} from "../../migration";
import { backendIdFromUrl } from "../../state";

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

  const migrate = async (values: Record<string, unknown>) => {
    const { cfg, updates } = fakeConfig(values);
    await migrateSettingScope(
      cfg,
      "convertWebp",
      "webp.convert",
      target,
      scope,
    );
    return updates;
  };

  test("copies the legacy value and clears the legacy key", async () => {
    assert.deepStrictEqual(await migrate({ convertWebp: false }), [
      ["webp.convert", false],
      ["convertWebp", undefined],
    ]);
  });

  test("keeps the new-key value and only clears the legacy key", async () => {
    assert.deepStrictEqual(
      await migrate({ convertWebp: false, "webp.convert": true }),
      [["convertWebp", undefined]],
    );
  });

  test("does nothing when the legacy key is unset", async () => {
    assert.deepStrictEqual(await migrate({}), []);
  });
});

suite("migrateCdnKeys", () => {
  test("re-keys name-keyed CDN entries by URL; idempotent", async () => {
    const values = {
      "backend.entries": { app: "https://a.example.com" },
      "backend.cdn": { app: "https://cdn.example.com" },
    };
    const { cfg, updates } = fakeConfig(values);
    await migrateCdnKeys(cfg, vscode.ConfigurationTarget.Global, "globalValue");
    assert.deepStrictEqual(updates, [
      ["backend.cdn", { "https://a.example.com": "https://cdn.example.com" }],
    ]);
    updates.length = 0;
    await migrateCdnKeys(cfg, vscode.ConfigurationTarget.Global, "globalValue");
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

  test("untouched when no legacy value was set", async () => {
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

suite("backendIdFromUrl", () => {
  test("is stable across trailing slashes and whitespace", () => {
    assert.strictEqual(
      backendIdFromUrl("https://oss.example.com/"),
      backendIdFromUrl("  https://oss.example.com  "),
    );
  });

  test("differs for different URLs and is 8 hex chars", () => {
    const a = backendIdFromUrl("https://a.example.com");
    const b = backendIdFromUrl("https://b.example.com");
    assert.notStrictEqual(a, b);
    assert.match(a, /^[0-9a-f]{8}$/);
  });
});

suite("migrateLegacyBackend", () => {
  teardown(async () => {
    for (const key of ["backend.entries", "api.url"])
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

  test("creates the first backend from api.url and moves the key", async () => {
    const secrets = fakeSecrets({ "cube.apiKey": "k1" });
    const { cfg, updates } = fakeConfig({
      "api.url": "https://oss.example.com",
    });
    await migrateLegacyBackend(cfg, secrets);
    assert.deepStrictEqual(updates, [
      ["backend.entries", { "oss.example.com": "https://oss.example.com" }],
      ["api.url", undefined],
    ]);
    assert.deepStrictEqual(secrets.calls, [
      `store:cube.apiKey.${backendIdFromUrl("https://oss.example.com")}`,
      "delete:cube.apiKey",
    ]);
  });

  test("does nothing without legacy values", async () => {
    const secrets = fakeSecrets({});
    const { cfg, updates } = fakeConfig({});
    await migrateLegacyBackend(cfg, secrets);
    assert.deepStrictEqual(updates, []);
    assert.deepStrictEqual(secrets.calls, []);
  });

  test("keeps configured backends untouched", async () => {
    await cfg.update(
      "backend.entries",
      { n: "https://x.example.com" },
      vscode.ConfigurationTarget.Global,
    );
    const secrets = fakeSecrets({ "cube.apiKey": "k1" });
    await migrateLegacyBackend(
      fakeConfig({ "api.url": "https://oss.example.com" }).cfg,
      secrets,
    );
    assert.deepStrictEqual(secrets.calls, []);
    assert.deepStrictEqual(globalVal("backend.entries"), {
      n: "https://x.example.com",
    });
  });
});
