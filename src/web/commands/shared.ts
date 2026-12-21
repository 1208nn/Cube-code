import * as vscode from "vscode";
import { AuthError, ConfigError } from "../backends/errors";
import type { BackendRegistry } from "../backends/registry";
import type { CubeFileSystemProvider } from "../fs/provider";
import type { BackendConfig, StorageBackend } from "../types";
import type { CubeNode, CubeTreeProvider } from "../tree";

const { t } = vscode.l10n;

export type CommandFn = (...args: never[]) => unknown;

export type Dest = { backendId: string; bucket: string; location: string };

export const confirmModal = async (message: string, label: string) =>
  (await vscode.window.showWarningMessage(message, { modal: true }, label)) ===
  label;

export interface CommandDeps {
  context: vscode.ExtensionContext;
  registry: BackendRegistry;
  tree: CubeTreeProvider;
  treeView: vscode.TreeView<CubeNode>;
  fs: CubeFileSystemProvider;
  invalidate: (backendId: string, bucket: string, location: string) => void;
}

export interface CommandContext extends CommandDeps {
  reg: (name: string, fn: CommandFn) => vscode.Disposable;
  backendFor: (backendId: string) => StorageBackend;
  pickBackend: () => Promise<BackendConfig | undefined>;
}

export function createContext(deps: CommandDeps): CommandContext {
  const { registry } = deps;

  const reg = (name: string, fn: CommandFn) =>
    vscode.commands.registerCommand(name, async (...args: never[]) => {
      try {
        return await fn(...args);
      } catch (e) {
        if (e instanceof AuthError || e instanceof ConfigError) {
          const auth = e instanceof AuthError;
          // The default AuthError message renders unchanged; S3 carries its
          // own wording (access keys instead of API key).
          const pick = await vscode.window.showErrorMessage(
            t("Cube: {0}", e.message),
            auth ? t("Set API Key") : t("Set API URL"),
          );
          if (pick)
            await vscode.commands.executeCommand(
              auth ? "cube.setApiKey" : "cube.setApiUrl",
            );
        } else
          await vscode.window.showErrorMessage(
            t("Cube: {0}", e instanceof Error ? e.message : String(e)),
          );

        return undefined;
      }
    });

  const backendFor = (backendId: string): StorageBackend => {
    const backend = registry.get(backendId);
    if (!backend) throw new Error(t("Backend no longer exists"));
    return backend;
  };

  const pickBackend = async (): Promise<BackendConfig | undefined> => {
    const backends = registry.list();
    if (backends.length <= 1) return backends[0];
    const pick = await vscode.window.showQuickPick(
      backends.map((b) => ({ label: b.name, description: b.url, backend: b })),
      { title: t("Cube: Select a backend") },
    );
    return pick?.backend;
  };

  return { ...deps, reg, backendFor, pickBackend };
}
