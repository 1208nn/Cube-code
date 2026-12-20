import * as vscode from "vscode";
import { AuthError, ConfigError } from "../backends/errors";
import type { BackendRegistry } from "../backends/registry";
import type { CubeFileSystemProvider } from "../fs/provider";
import type { BackendConfig, StorageBackend } from "../types";
import type { CubeNode, CubeTreeProvider } from "../tree";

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
            vscode.l10n.t("Cube: {0}", e.message),
            auth ? vscode.l10n.t("Set API Key") : vscode.l10n.t("Set API URL"),
          );
          if (pick)
            await vscode.commands.executeCommand(
              auth ? "cube.setApiKey" : "cube.setApiUrl",
            );
        } else
          await vscode.window.showErrorMessage(
            vscode.l10n.t(
              "Cube: {0}",
              e instanceof Error ? e.message : String(e),
            ),
          );

        return undefined;
      }
    });

  const backendFor = (backendId: string): StorageBackend => {
    const backend = registry.get(backendId);
    if (!backend) throw new Error(vscode.l10n.t("Backend no longer exists"));
    return backend;
  };

  const pickBackend = async (): Promise<BackendConfig | undefined> => {
    const backends = registry.list();
    if (backends.length <= 1) return backends[0];
    const pick = await vscode.window.showQuickPick(
      backends.map((b) => ({ label: b.name, description: b.url, backend: b })),
      { title: vscode.l10n.t("Cube: Select a backend") },
    );
    return pick?.backend;
  };

  return { ...deps, reg, backendFor, pickBackend };
}
