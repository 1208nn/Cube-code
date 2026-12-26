import * as vscode from "vscode";
import { registerConfigCommands } from "../../commands/config";
import type { CommandContext, CommandFn } from "../../commands/shared";
import type { S3Credentials } from "../../backends/sigv4";
import type { BackendConfig } from "../../types";
import { deq, eq } from "./backendStub";

suite("cube.setApiKey S3 session token prompt", () => {
  const backend: BackendConfig = {
    id: "s3-id",
    name: "s3-backend",
    url: "https://s3.example.com",
    type: "s3",
  };
  const saved: S3Credentials[] = [];
  const infos: string[] = [];
  const errors: string[] = [];
  const handlers: Record<string, CommandFn> = {};
  const subscriptions: vscode.Disposable[] = [];

  const originalInputBox = vscode.window.showInputBox;
  const originalInfo = vscode.window.showInformationMessage;
  const originalError = vscode.window.showErrorMessage;

  setup(() => {
    saved.length = 0;
    infos.length = 0;
    errors.length = 0;

    vscode.window.showInformationMessage = async (message: string) => {
      infos.push(message);
      return undefined;
    };
    vscode.window.showErrorMessage = async (message: string) => {
      errors.push(message);
      return undefined;
    };

    const ctx = {
      context: { subscriptions },
      registry: {
        list: () => [backend],
        resolveBucketRef: () => undefined,
        setS3Credentials: async (_id: string, creds: S3Credentials) => {
          saved.push(creds);
        },
      },
      tree: { refresh: () => {} },
      treeView: { title: "Cube" },
      reg: (name: string, fn: CommandFn) => {
        handlers[name] = fn;
        return new vscode.Disposable(() => {});
      },
      pickBackend: async () => backend,
    } as unknown as CommandContext;
    registerConfigCommands(ctx);
  });

  teardown(() => {
    for (const d of subscriptions.splice(0)) d.dispose();
    vscode.window.showInputBox = originalInputBox;
    vscode.window.showInformationMessage = originalInfo;
    vscode.window.showErrorMessage = originalError;
  });

  const runSetApiKey = (answers: Array<string | undefined>) => {
    vscode.window.showInputBox = async () => answers.shift();
    return handlers["cube.setApiKey"]();
  };

  test("cancelling the session token prompt saves nothing and shows no error", async () => {
    const answers: Array<string | undefined> = ["AK", "SK", undefined];
    await runSetApiKey(answers);

    deq(saved, []);
    deq(errors, []);
    deq(infos, []);
    eq(answers.length, 0);
  });

  test("leaving the session token empty saves credentials without sessionToken", async () => {
    const answers: Array<string | undefined> = ["AK", "SK", ""];
    await runSetApiKey(answers);

    deq(saved, [{ accessKeyId: "AK", secretAccessKey: "SK" }]);
    deq(errors, []);
    eq(infos.length, 1);
    eq(answers.length, 0);
  });
});
