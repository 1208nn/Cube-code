import { eq, fakeSecrets } from "./backendStub";
import * as vscode from "vscode";
import { BackendRegistry } from "../../backends/registry";
import { backendIdFromUrl } from "../../state";

const cfg = vscode.workspace.getConfiguration("cube-oss");
const URL = "https://registry.example.com";
const ID = backendIdFromUrl(URL);

suite("BackendRegistry credential queries", () => {
  const secrets = fakeSecrets();
  const registry = new BackendRegistry(
    secrets as unknown as vscode.SecretStorage,
  );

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
    eq(await registry.hasS3Credentials(), true);
    eq(await registry.hasApiKey(), false);

    await registry.setApiKey(ID, "k");
    eq(await registry.hasApiKey(), true);
  });

  test("clearing removes the matching kind only", async () => {
    await registry.setApiKey(ID, "k");
    await registry.setS3Credentials(ID, {
      accessKeyId: "ak",
      secretAccessKey: "sk",
    });
    await registry.clearApiKey(ID);
    eq(await registry.hasApiKey(), false);
    eq(await registry.hasS3Credentials(), true);
    await registry.clearS3Credentials(ID);
    eq(await registry.hasS3Credentials(), false);
  });
});
