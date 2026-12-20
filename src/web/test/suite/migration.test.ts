import * as assert from "assert";
import { deq, eq } from "./backendStub";
import * as vscode from "vscode";
import {
  migrateCdnKeys,
  migrateLegacyBackend,
  migrateRenamedSettings,
  migrateSettingScope,
} from "../../migration";
import { backendIdFromUrl } from "../../state";
const GLOBAL = vscode.ConfigurationTarget.Global;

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
  const target = GLOBAL;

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
    deq(await migrate({ convertWebp: false }), [
      ["webp.convert", false],
      ["convertWebp", undefined],
    ]);
  });

  test("keeps the new-key value and only clears the legacy key", async () => {
    deq(await migrate({ convertWebp: false, "webp.convert": true }), [
      ["convertWebp", undefined],
    ]);
  });

  test("does nothing when the legacy key is unset", async () => {
    deq(await migrate({}), []);
  });
});

suite("migrateCdnKeys", () => {
  test("re-keys name-keyed CDN entries by URL; idempotent", async () => {
    const values = {
      "backend.entries": { app: "https://a.example.com" },
      "backend.cdn": { app: "https://cdn.example.com" },
    };
    const { cfg, updates } = fakeConfig(values);
    await migrateCdnKeys(cfg, GLOBAL, "globalValue");
    deq(updates, [
      ["backend.cdn", { "https://a.example.com": "https://cdn.example.com" }],
    ]);
    updates.length = 0;
    await migrateCdnKeys(cfg, GLOBAL, "globalValue");
    deq(updates, []);
  });
});

suite("migrateRenamedSettings", () => {
  teardown(async () => {
    await cfg.update("webp.convert", undefined, GLOBAL);
  });

  test("untouched when no legacy value was set", async () => {
    await migrateRenamedSettings();
    eq(globalVal("webp.convert"), undefined);
    eq(globalVal("convertWebp"), undefined);
  });

  test("keeps an existing value for the new key", async () => {
    await cfg.update("webp.convert", true, GLOBAL);
    await migrateRenamedSettings();
    eq(globalVal("webp.convert"), true);
  });
});

suite("backendIdFromUrl", () => {
  test("is stable across trailing slashes and whitespace", () => {
    eq(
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
      await cfg.update(key, undefined, GLOBAL);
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
    deq(updates, [
      ["backend.entries", { "oss.example.com": "https://oss.example.com" }],
      ["api.url", undefined],
    ]);
    deq(secrets.calls, [
      `store:cube.apiKey.${backendIdFromUrl("https://oss.example.com")}`,
      "delete:cube.apiKey",
    ]);
  });

  test("does nothing without legacy values", async () => {
    const secrets = fakeSecrets({});
    const { cfg, updates } = fakeConfig({});
    await migrateLegacyBackend(cfg, secrets);
    deq(updates, []);
    deq(secrets.calls, []);
  });

  test("keeps configured backends untouched", async () => {
    await cfg.update("backend.entries", { n: "https://x.example.com" }, GLOBAL);
    const secrets = fakeSecrets({ "cube.apiKey": "k1" });
    await migrateLegacyBackend(
      fakeConfig({ "api.url": "https://oss.example.com" }).cfg,
      secrets,
    );
    deq(secrets.calls, []);
    deq(globalVal("backend.entries"), {
      n: "https://x.example.com",
    });
  });
});
