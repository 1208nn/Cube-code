import * as assert from "assert";
import * as vscode from "vscode";
import { migrateRenamedSettings, migrateSettingScope } from "../../state";

suite("migrateSettingScope", () => {
  const scope = "globalValue" as const;
  const target = vscode.ConfigurationTarget.Global;

  const fakeConfig = (values: Record<string, unknown>) => {
    const updates: Array<[string, unknown]> = [];
    const cfg = {
      inspect: (key: string) => ({ [scope]: values[key] }),
      update: async (key: string, value: unknown) => {
        updates.push([key, value]);
        if (value === undefined) delete values[key];
        else values[key] = value;
      },
    } as unknown as vscode.WorkspaceConfiguration;
    return { cfg, updates };
  };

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
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  const globalVal = (key: string): unknown =>
    cfg.inspect<unknown>(key)?.globalValue;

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

  test("clears legacy keys without throwing although they are unregistered", async () => {
    // Writing a *value* to an unregistered key is rejected by VS Code ("not a
    // registered configuration"), so a leftover value from the previous
    // version cannot be seeded here. Clearing with `undefined` is the path
    // the migration relies on and must stay allowed.
    await cfg.update(
      "convertWebp",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
    assert.strictEqual(globalVal("convertWebp"), undefined);
  });

  test("keeps an existing value for the new key", async () => {
    await cfg.update("webp.convert", true, vscode.ConfigurationTarget.Global);
    await migrateRenamedSettings();
    assert.strictEqual(globalVal("webp.convert"), true);
  });
});
