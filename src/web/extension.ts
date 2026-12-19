import * as vscode from "vscode";
import { registerAiTools } from "./ai/tools";
import { BackendRegistry } from "./backends/registry";
import { registerCommands } from "./commands";
import { CubeFileSystemProvider } from "./fs/provider";
import { registerLanguageFeatures } from "./language";
import { migrateLegacyBackend, migrateRenamedSettings } from "./migration";
import { syncToggleContextKeys } from "./state";
import { CubeDragDropController, CubeTreeProvider } from "./tree";

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  await migrateRenamedSettings();
  try {
    await migrateLegacyBackend(
      vscode.workspace.getConfiguration("cube-oss"),
      context.secrets,
    );
  } catch {
    // Retry on next activation; migration is idempotent.
  }

  const registry = new BackendRegistry(context.secrets);
  const syncContext = async () => {
    void vscode.commands.executeCommand(
      "setContext",
      "cube-oss.hasBackend",
      registry.list().length > 0,
    );
    await vscode.commands.executeCommand(
      "setContext",
      "cube-oss.hasApiKey",
      await registry.hasApiKey(),
    );
  };
  await syncContext();

  const tree = new CubeTreeProvider(registry, () => registry.list().length > 0);
  const fsProvider = new CubeFileSystemProvider(
    registry,
    (backendId, bucket, location) =>
      tree.invalidate(backendId, bucket, location),
  );
  const dragDrop = new CubeDragDropController(registry, tree, fsProvider);

  const treeView = vscode.window.createTreeView("cubeExplorer", {
    treeDataProvider: tree,
    showCollapseAll: true,
    canSelectMany: true,
    dragAndDropController: dragDrop,
  });
  context.subscriptions.push(
    treeView,
    fsProvider.register(),
    vscode.workspace.registerFileSystemProvider("cube", fsProvider, {
      isCaseSensitive: true,
    }),
    ...registerCommands({ context, registry, tree, treeView, fs: fsProvider }),
    ...registerLanguageFeatures({ registry, secrets: context.secrets }),
    ...registerAiTools({
      registry,
      invalidate: (backendId, bucket, location) => {
        tree.invalidate(backendId, bucket, location);
        fsProvider.invalidate(backendId, bucket, location);
      },
    }),
    context.secrets.onDidChange((e) => {
      // Only our own keys ("cube.apiKey" legacy and "cube.apiKey.<id>");
      // other extensions' secrets must not refresh the tree.
      if (!e.key.startsWith("cube.apiKey")) return;
      void syncContext();
      tree.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("cube-oss.backend.entries")) {
        fsProvider.invalidateAll();
        void syncContext();
        tree.refresh();
      }
    }),
  );

  syncToggleContextKeys();
}
