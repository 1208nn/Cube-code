import * as vscode from "vscode";
import { registerAiTools } from "./ai/tools";
import { BackendRegistry } from "./backends/registry";
import { registerCommands } from "./commands";
import { CubeFileSystemProvider } from "./fs/provider";
import { registerLanguageFeatures } from "./language";
import { runMigrations } from "./migration";
import { setContext, syncToggleContextKeys } from "./state";
import { CubeDragDropController, CubeTreeProvider } from "./tree";

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  await runMigrations(context.secrets);

  const registry = new BackendRegistry(context.secrets);
  const syncContext = async () => {
    setContext("cube-oss.hasBackend", registry.list().length > 0);
    // "hasApiKey" reads "has any credentials at all": either kind unlocks
    // the same welcome step, so S3-only users must count too.
    await setContext(
      "cube-oss.hasApiKey",
      (await registry.hasApiKey()) || (await registry.hasS3Credentials()),
    );
  };
  await syncContext();

  const tree = new CubeTreeProvider(registry, () => registry.list().length > 0);
  const fsProvider = new CubeFileSystemProvider(
    registry,
    tree.invalidate.bind(tree),
  );
  const invalidate = (backendId: string, bucket: string, location: string) => {
    tree.invalidate(backendId, bucket, location);
    fsProvider.invalidate(backendId, bucket, location);
  };
  const dragDrop = new CubeDragDropController(registry, invalidate);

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
    ...registerCommands({
      context,
      registry,
      tree,
      treeView,
      invalidate,
    }),
    ...registerLanguageFeatures({ registry, secrets: context.secrets }),
    ...registerAiTools({ registry, invalidate }),
    context.secrets.onDidChange((e) => {
      // Only our own keys ("cube.apiKey" legacy and per-backend, plus
      // "backend.credentials.<id>" for S3); other extensions' secrets must
      // not refresh the tree.
      if (
        !e.key.startsWith("cube.apiKey") &&
        !e.key.startsWith("backend.credentials.")
      )
        return;
      void syncContext();
      tree.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("cube-oss.webp.convert") ||
        e.affectsConfiguration("cube-oss.filename.uuid")
      )
        syncToggleContextKeys();
      if (
        e.affectsConfiguration("cube-oss.backend.entries") ||
        e.affectsConfiguration("cube-oss.backend.types") ||
        e.affectsConfiguration("cube-oss.backend.regions")
      ) {
        fsProvider.invalidateAll();
        void syncContext();
        tree.refresh();
      }
    }),
  );

  syncToggleContextKeys();
}
