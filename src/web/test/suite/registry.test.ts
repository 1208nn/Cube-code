import * as assert from "assert";
import * as vscode from "vscode";
import { BackendRegistry } from "../../backends/registry";
import { backendIdFromUrl } from "../../state";

const cfg = vscode.workspace.getConfiguration("cube-oss");
const URL = "https://registry.example.com";
const ID = backendIdFromUrl(URL);

const fakeSecrets = (values: Map<string, string>): vscode.SecretStorage => ({
  get: async (key: string) => values.get(key),
  store: async (key: string, value: string) => void values.set(key, value),
  delete: async (key: string) => void values.delete(key),
  // BackendRegistry only reads; the event surface is unused in tests.
  onDidChange: () => new vscode.Disposable(() => {}),
});

suite("BackendRegistry credential queries", () => {
  const secrets = new Map<string, string>();
  const registry = new BackendRegistry(fakeSecrets(secrets));

  setup(async () => {
    secrets.clear();
    await cfg.update(
      "backend.entries",
      { app: URL },
      vscode.ConfigurationTarget.Global,
    );
  });

  teardown(async () => {
    await cfg.update(
      "backend.entries",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
  });

  test("S3 credentials count for the credential check, API keys for the key check", async () => {
    await registry.setS3Credentials(ID, {
      accessKeyId: "ak",
      secretAccessKey: "sk",
    });
    assert.strictEqual(await registry.hasS3Credentials(), true);
    assert.strictEqual(await registry.hasApiKey(), false);

    await registry.setApiKey(ID, "k");
    assert.strictEqual(await registry.hasApiKey(), true);
  });

  test("clearing removes the matching kind only", async () => {
    await registry.setApiKey(ID, "k");
    await registry.setS3Credentials(ID, {
      accessKeyId: "ak",
      secretAccessKey: "sk",
    });
    await registry.clearApiKey(ID);
    assert.strictEqual(await registry.hasApiKey(), false);
    assert.strictEqual(await registry.hasS3Credentials(), true);
    await registry.clearS3Credentials(ID);
    assert.strictEqual(await registry.hasS3Credentials(), false);
  });
});
