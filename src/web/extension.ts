import * as vscode from "vscode";
import { registerAiTools } from "./ai/tools";
import { CubeClient } from "./api";
import { registerCommands } from "./commands";
import { CubeFileSystemProvider } from "./fs/provider";
import { registerLanguageFeatures } from "./language";
import {
  getApiKey,
  getApiUrl,
  migrateRenamedSettings,
  syncToggleContextKeys,
  updateContextKeys,
} from "./state";
import { CubeDragDropController, CubeTreeProvider } from "./tree";

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  // Finish any setting-key migration before anything reads configuration.
  await migrateRenamedSettings();

  const client = new CubeClient(getApiUrl, () => getApiKey(context));

  const tree = new CubeTreeProvider(
    client,
    async () => !!(await getApiKey(context)),
  );
  const fsProvider = new CubeFileSystemProvider(client, (bucket, location) =>
    tree.invalidate(bucket, location),
  );
  const dragDrop = new CubeDragDropController(client, tree, fsProvider);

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
    ...registerCommands({ context, client, tree, treeView, fs: fsProvider }),
    ...registerLanguageFeatures({ client }),
    ...registerAiTools({ client }),
    context.secrets.onDidChange(() => {
      void updateContextKeys(context).then(() => tree.refresh());
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("cube-oss.api.url")) {
        fsProvider.invalidateAll();
        tree.refresh();
      }
    }),
  );

  await updateContextKeys(context);
  // Set toggle context keys so title-bar menus reflect saved settings.
  syncToggleContextKeys();
}

export function deactivate() {}
