import * as vscode from "vscode";
import { ApiError, AuthError, ConfigError, CubeClient } from "./api";
import {
  clearApiKey,
  getApiUrl,
  getDefaultBucket,
  setApiKey,
  setShowAllBuckets,
  syncToggleContextKeys,
} from "./state";
import { CubeNode, nodeKey, nodeUri } from "./tree";
import { CubeTreeProvider } from "./tree";
import { CubeFileSystemProvider } from "./fs/provider";
import { uploadFiles } from "./upload";
import {
  abortSignal,
  parentLocation,
  withFileProgress,
  withTransfer,
} from "./util";

// #region Helpers
type CommandFn = (...args: any[]) => unknown;

const runSafely =
  (fn: CommandFn): CommandFn =>
  async (...args: any[]) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (e instanceof AuthError) {
        const pick = await vscode.window.showErrorMessage(
          vscode.l10n.t("Cube: Invalid or missing API key."),
          vscode.l10n.t("Set API Key"),
        );
        if (pick) await vscode.commands.executeCommand("cube.setApiKey");
      } else if (e instanceof ConfigError) {
        const pick = await vscode.window.showErrorMessage(
          vscode.l10n.t("Cube: {0}", e.message),
          vscode.l10n.t("Set API URL"),
        );
        if (pick) await vscode.commands.executeCommand("cube.setApiUrl");
      } else if (e instanceof ApiError)
        await vscode.window.showErrorMessage(
          vscode.l10n.t("Cube: {0}", e.message),
        );
      else
        await vscode.window.showErrorMessage(
          vscode.l10n.t(
            "Cube: {0}",
            e instanceof Error ? e.message : String(e),
          ),
        );

      return undefined;
    }
  };

export interface CommandDeps {
  context: vscode.ExtensionContext;
  client: CubeClient;
  tree: CubeTreeProvider;
  treeView: vscode.TreeView<CubeNode>;
  fs: CubeFileSystemProvider;
}

// Context menus pass (clickedItem, allSelected); prefer the selection array.
function selectedFiles(
  node: CubeNode | undefined,
  nodes?: readonly CubeNode[],
): Extract<CubeNode, { kind: "file" }>[] {
  const raw = nodes && nodes.length ? nodes : node ? [node] : [];
  return raw.filter(
    (n): n is Extract<CubeNode, { kind: "file" }> => n.kind === "file",
  );
}

// #endregion

export function registerCommands(deps: CommandDeps): vscode.Disposable[] {
  const { context, client, tree, treeView, fs } = deps;

  // The view title mirrors the workspace default bucket, and menu `when`
  // clauses read the same state via a context key. Single-view containers
  // merge the pane header into the container title ("Cube OSS: <title>")
  // and render only `title` — `TreeView.description` is ignored there.
  const viewTitle = treeView.title;
  const syncDefaultBucket = () => {
    const bucket = getDefaultBucket();
    treeView.title = bucket || viewTitle;
    void vscode.commands.executeCommand(
      "setContext",
      "cube-oss.hasDefaultBucket",
      !!bucket,
    );
  };
  syncDefaultBucket();

  const reg = (name: string, fn: CommandFn) =>
    vscode.commands.registerCommand(name, runSafely(fn));

  // Keybindings/palette pass no args and `treeView.selection` can be empty at
  // key-press time, so track the last selection.
  let currentSelection: readonly CubeNode[] = [];
  context.subscriptions.push(
    treeView.onDidChangeSelection((e) => {
      currentSelection = e.selection;
    }),
  );

  const selectedFileNodes = (
    node: CubeNode | undefined,
    nodes?: readonly CubeNode[],
  ): Extract<CubeNode, { kind: "file" }>[] => {
    const fromArgs = selectedFiles(node, nodes);
    if (fromArgs.length) return fromArgs;
    return selectedFiles(
      undefined,
      currentSelection.length ? currentSelection : treeView.selection,
    );
  };

  const closeDeletedTabs = async (
    targets: readonly CubeNode[],
  ): Promise<void> => {
    for (const t of targets) {
      const tabs = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter(
          (tab) =>
            (tab.input as { uri?: vscode.Uri })?.uri?.toString() ===
            nodeUri(t).toString(),
        );
      if (tabs.length) await vscode.window.tabGroups.close(tabs);
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("cube-oss.webp.convert") ||
        e.affectsConfiguration("cube-oss.filename.uuid")
      )
        syncToggleContextKeys();
      if (e.affectsConfiguration("cube-oss.bucket.default")) {
        syncDefaultBucket();
        tree.refresh();
      }
    }),
  );

  const pickBucket = async (): Promise<string | undefined> => {
    const buckets = await client.listBuckets();
    return vscode.window.showQuickPick(buckets, {
      title: vscode.l10n.t("Cube: Select a bucket"),
    });
  };

  const resolveBucketLocation = async (
    node: CubeNode | undefined,
  ): Promise<{ bucket: string; location: string } | undefined> => {
    if (node && (node.kind === "bucket" || node.kind === "dir"))
      return {
        bucket: node.bucket,
        location: node.kind === "dir" ? node.path.replace(/\/$/, "") : "",
      };

    const bucket = getDefaultBucket() || (await pickBucket());
    if (!bucket) return undefined;
    return { bucket, location: "" };
  };

  const uploadFilesLocal = async (
    bucket: string,
    location: string,
    uris: vscode.Uri[],
  ): Promise<void> =>
    uploadFiles(client, tree, bucket, location, uris, (b, l) =>
      fs.invalidate(b, l),
    );

  const pickLocalFiles = (title: string) =>
    vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: vscode.l10n.t("Upload"),
      title,
    });

  const setBool = async (key: string, value: boolean): Promise<void> => {
    await vscode.workspace
      .getConfiguration("cube-oss")
      .update(key, value, vscode.ConfigurationTarget.Global);
    syncToggleContextKeys();
  };

  const updateDefaultBucket = async (bucket: string): Promise<void> => {
    await vscode.workspace
      .getConfiguration("cube-oss")
      .update(
        "bucket.default",
        bucket,
        vscode.workspace.workspaceFolders?.length
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global,
      );
  };

  const setShowAll = (show: boolean): void => {
    setShowAllBuckets(show);
    void vscode.commands.executeCommand(
      "setContext",
      "cube-oss.showAllBuckets",
      show,
    );
    tree.refresh();
  };

  // Clipboard first; on failure (web contexts can block the Clipboard API)
  // fall back to an input box so the user can copy manually.
  const writeTextToClipboard = async (
    text: string,
    fallbackTitle: string,
  ): Promise<boolean> => {
    try {
      await vscode.env.clipboard.writeText(text);
      return true;
    } catch {
      await vscode.window.showInputBox({
        title: fallbackTitle,
        value: text,
        prompt: vscode.l10n.t("Press Ctrl/Cmd+C to copy the text below"),
      });
      return false;
    }
  };

  const copyRelativePath =
    (withBucket: boolean): CommandFn =>
    async (node: CubeNode, nodes?: readonly CubeNode[]) => {
      const targets = selectedFileNodes(node, nodes);
      if (!targets.length) return;
      const ok = await writeTextToClipboard(
        targets
          .map((t) => (withBucket ? `${t.bucket}/${nodeKey(t)}` : nodeKey(t)))
          .join("\n"),
        vscode.l10n.t("Cube: Copy relative path (copy manually)"),
      );
      if (ok)
        await vscode.window.showInformationMessage(
          vscode.l10n.t("Cube: Copied {0} relative path(s).", targets.length),
        );
    };

  const renderInsertText = (
    t: Extract<CubeNode, { kind: "file" }>,
    format: "markdown" | "fullPath" | "relativePath" | "custom",
    template: string,
  ): string => {
    const key = nodeKey(t);
    const url = client.fileUrl(t.bucket, key);
    switch (format) {
      case "markdown": {
        const bang = t.meta.type === "image" ? "!" : "";
        const label = t.meta.name.replace(/[\[\]]/g, "\\$&");
        return `${bang}[${label}](<${url}>)`;
      }
      case "fullPath":
        return url;
      case "custom":
        return template.replace(
          /\{(bucket|key|name|url)\}/g,
          (_, p: "bucket" | "key" | "name" | "url") =>
            ({ bucket: t.bucket, key, name: t.meta.name, url })[p],
        );
      default:
        return key;
    }
  };

  return [
    // #region Config & settings
    reg("cube.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: Set API Key"),
        prompt: vscode.l10n.t("Enter your Cube OSS backend API key"),
        password: true,
        ignoreFocusOut: true,
      });
      if (key === undefined) return;
      await setApiKey(context, key.trim());
      tree.refresh();
      await vscode.window.showInformationMessage(
        vscode.l10n.t("Cube: API key saved."),
      );
    }),

    reg("cube.clearApiKey", async () => {
      await clearApiKey(context);
      tree.refresh();
      await vscode.window.showInformationMessage(
        vscode.l10n.t("Cube: API key cleared."),
      );
    }),

    reg("cube.setApiUrl", async () => {
      const url = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: Set API URL"),
        prompt: vscode.l10n.t(
          "Cube OSS backend URL, e.g. https://oss.example.com",
        ),
        value: getApiUrl(),
        ignoreFocusOut: true,
      });
      if (url === undefined) return;
      await vscode.workspace
        .getConfiguration("cube-oss")
        .update("api.url", url.trim(), vscode.ConfigurationTarget.Global);
      tree.refresh();
      await vscode.window.showInformationMessage(
        vscode.l10n.t("Cube: API URL saved."),
      );
    }),

    reg("cube.refresh", () => tree.refresh()),

    reg("cube.setDefaultBucket", async () => {
      const buckets = await client.listBuckets();
      const current = getDefaultBucket();
      const items: (vscode.QuickPickItem & { bucket?: string })[] = buckets.map(
        (b) => ({
          label: b,
          description:
            b === current ? vscode.l10n.t("Current default") : undefined,
        }),
      );
      if (current)
        items.push({
          label: vscode.l10n.t("Clear default bucket"),
          description: current,
        });
      const pick = await vscode.window.showQuickPick(items, {
        title: vscode.l10n.t("Cube: Set the default bucket for this workspace"),
      });
      if (!pick) return;
      await updateDefaultBucket(pick.bucket ?? "");
      await vscode.window.showInformationMessage(
        pick.bucket
          ? vscode.l10n.t(
              "Cube: {0} set as the default bucket for this workspace.",
              pick.bucket,
            )
          : vscode.l10n.t("Cube: Default bucket cleared for this workspace."),
      );
    }),

    reg("cube.clearDefaultBucket", async () => {
      await updateDefaultBucket("");
      await vscode.window.showInformationMessage(
        vscode.l10n.t("Cube: Default bucket cleared for this workspace."),
      );
    }),

    reg("cube.setBucketAsDefault", async (node?: CubeNode) => {
      if (node?.kind !== "bucket") return;
      await updateDefaultBucket(node.bucket);
      await vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Cube: {0} set as the default bucket for this workspace.",
          node.bucket,
        ),
      );
    }),

    // Session-only toggle: the flag resets on reload, and the menu swaps
    // entries the same way the filename/WebP toggles do.
    reg("cube.showAllBuckets", () => setShowAll(true)),
    reg("cube.showDefaultBucketOnly", () => setShowAll(false)),

    // Each toggle shows only while the opposite mode is active, so clicking
    // switches the mode and the menu re-renders.
    reg("cube.setFilenameKeep", () => setBool("filename.uuid", false)),
    reg("cube.setFilenameRandom", () => setBool("filename.uuid", true)),
    reg("cube.setFormatWebp", () => setBool("webp.convert", true)),
    reg("cube.setFormatKeep", () => setBool("webp.convert", false)),

    reg("cube.openSettings", async () => {
      await vscode.commands.executeCommand(
        "workbench.action.openSettings",
        `@ext:${context.extension.id}`,
      );
    }),

    // #endregion

    // #region Upload
    reg("cube.uploadFile", async (node?: CubeNode) => {
      const resolved = await resolveBucketLocation(node);
      if (!resolved) return;
      const { bucket, location } = resolved;
      const uris = await pickLocalFiles(
        vscode.l10n.t(
          "Upload to {0}",
          `${bucket}${location ? "/" + location : ""}`,
        ),
      );
      if (!uris?.length) return;
      await uploadFilesLocal(bucket, location, uris);
    }),

    // Backend has no mkdir; the folder is created by uploading into its path.
    reg("cube.newFolder", async (node?: CubeNode) => {
      const resolved = await resolveBucketLocation(node);
      if (!resolved) return;
      const { bucket, location: base } = resolved;
      const name = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: New Folder"),
        prompt: vscode.l10n.t(
          "Create a folder under {0} (folders are created with the uploaded files)",
          `${bucket}/${base ? base + "/" : ""}`,
        ),
        validateInput: (v) => {
          if (!v.trim()) return vscode.l10n.t("Folder name cannot be empty");
          if (/[/\\]/.test(v))
            return vscode.l10n.t("Folder name cannot contain / or \\");
          return undefined;
        },
      });
      if (name === undefined) return;
      const location = base ? `${base}/${name.trim()}` : name.trim();

      const uris = await pickLocalFiles(
        vscode.l10n.t("Upload to new folder {0}", `${bucket}/${location}`),
      );
      if (!uris?.length) return;
      await uploadFilesLocal(bucket, location, uris);
    }),

    // #endregion

    // #region File actions
    reg(
      "cube.downloadFile",
      async (node: CubeNode, nodes?: readonly CubeNode[]) => {
        const targets = selectedFileNodes(node, nodes);
        if (!targets.length) return;

        if (targets.length === 1) {
          const t = targets[0];
          const target = await vscode.window.showSaveDialog({
            defaultUri: defaultDownloadUri(t.meta.name),
            saveLabel: vscode.l10n.t("Download"),
          });
          if (!target) return;
          const done = await withTransfer(
            vscode.l10n.t("Cube: Downloading {0}", t.meta.name),
            async (progress, token) =>
              withFileProgress(
                progress,
                [t],
                (t) => t.meta.name,
                async (t, _name, onProgress) => {
                  await vscode.workspace.fs.writeFile(
                    target,
                    await client.download(
                      t.bucket,
                      nodeKey(t),
                      onProgress,
                      abortSignal(token),
                      t.meta.size ?? 0,
                    ),
                  );
                  return true;
                },
              ),
          );
          if (done)
            await vscode.window.showInformationMessage(
              vscode.l10n.t("Cube: Downloaded {0}.", t.meta.name),
            );
          return;
        }

        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          openLabel: vscode.l10n.t("Download"),
          title: vscode.l10n.t(
            "Cube: Download {0} files to a folder",
            targets.length,
          ),
        });
        if (!picked?.length) return;
        const folder = picked[0];
        const done = await withTransfer(
          vscode.l10n.t("Cube: Downloading {0} files", targets.length),
          async (progress, token) => {
            const signal = abortSignal(token);
            return withFileProgress(
              progress,
              targets,
              (t) => t.meta.name,
              async (t, name, onProgress) => {
                await vscode.workspace.fs.writeFile(
                  vscode.Uri.joinPath(folder, name),
                  await client.download(
                    t.bucket,
                    nodeKey(t),
                    onProgress,
                    signal,
                    t.meta.size ?? 0,
                  ),
                );
                return true;
              },
            );
          },
        );
        if (done)
          await vscode.window.showInformationMessage(
            vscode.l10n.t(
              "Cube: Downloaded {0} files to {1}.",
              targets.length,
              folder.path,
            ),
          );
      },
    ),

    reg(
      "cube.renameFile",
      async (node: CubeNode, nodes?: readonly CubeNode[]) => {
        const targets = selectedFileNodes(node, nodes);
        if (targets.length !== 1) {
          await vscode.window.showWarningMessage(
            vscode.l10n.t("Select a single file to rename."),
          );
          return;
        }
        const t = targets[0];
        const oldKey = nodeKey(t);
        const oldName = t.meta.name;
        const location = parentLocation(oldKey);

        const newName = await vscode.window.showInputBox({
          title: vscode.l10n.t("Cube: Rename"),
          value: oldName,
          prompt: vscode.l10n.t("Enter the new file name"),
          validateInput: (v) => {
            if (!v.trim()) return vscode.l10n.t("File name cannot be empty");
            if (/[/\\]/.test(v))
              return vscode.l10n.t("File name cannot contain / or \\");
            if (v.trim() === oldName)
              return vscode.l10n.t("File name unchanged");
            return undefined;
          },
        });

        if (!newName) return;

        const trimmedNewName = newName.trim();

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t(
              "Cube: Renaming {0} to {1}",
              oldName,
              trimmedNewName,
            ),
            cancellable: false,
          },
          async () => {
            await client.upload(
              t.bucket,
              location,
              trimmedNewName,
              await client.download(t.bucket, oldKey),
              { convertWebp: false, useUuid: false },
            );
            await client.delete(t.bucket, oldKey);
          },
        );

        tree.invalidate(t.bucket, location);
        fs.invalidate(t.bucket, location);
        await closeDeletedTabs([t]);
        await vscode.window.showInformationMessage(
          vscode.l10n.t("Cube: Renamed {0} to {1}.", oldName, trimmedNewName),
        );
      },
    ),

    reg(
      "cube.deleteFile",
      async (node: CubeNode, nodes?: readonly CubeNode[]) => {
        const targets = selectedFileNodes(node, nodes);
        if (!targets.length) return;
        const deleteLabel = vscode.l10n.t("Delete");
        const confirm = await vscode.window.showWarningMessage(
          vscode.l10n.t(
            "Delete {0} selected files? This cannot be undone.",
            targets.length,
          ),
          { modal: true },
          deleteLabel,
        );
        if (confirm !== deleteLabel) return;
        const invalids = new Set<string>();
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t("Cube: Deleting {0} files", targets.length),
            cancellable: false,
          },
          async (progress) => {
            const step = 100 / targets.length;
            for (const t of targets) {
              progress.report({ message: t.meta.name });
              const key = nodeKey(t);
              await client.delete(t.bucket, key);
              const location = parentLocation(key);
              invalids.add(`${t.bucket}::${location}`);
              progress.report({ increment: step });
            }
          },
        );
        for (const k of invalids) {
          const sep = k.indexOf("::");
          tree.invalidate(k.slice(0, sep), k.slice(sep + 2));
          fs.invalidate(k.slice(0, sep), k.slice(sep + 2));
        }
        await closeDeletedTabs(targets);
        await vscode.window.showInformationMessage(
          vscode.l10n.t("Cube: Deleted {0} files.", targets.length),
        );
      },
    ),

    reg(
      "cube.copyFileUrl",
      async (node: CubeNode, nodes?: readonly CubeNode[]) => {
        const targets = selectedFileNodes(node, nodes);
        if (!targets.length) return;
        const urls = targets
          .map((t) => client.fileUrl(t.bucket, nodeKey(t)))
          .join("\n");
        const ok = await writeTextToClipboard(
          urls,
          vscode.l10n.t(
            "Cube: Copy {0} file URLs (copy manually)",
            targets.length,
          ),
        );
        if (ok)
          await vscode.window.showInformationMessage(
            targets.length > 1
              ? vscode.l10n.t("Cube: Copied {0} file URLs.", targets.length)
              : vscode.l10n.t("Cube: File URL copied to clipboard."),
          );
      },
    ),

    reg("cube.copyRelativePathWithBucket", copyRelativePath(true)),
    reg("cube.copyRelativePathWithoutBucket", copyRelativePath(false)),

    reg(
      "cube.insertFile",
      async (node: CubeNode, nodes?: readonly CubeNode[]) => {
        const targets = selectedFileNodes(node, nodes);
        if (!targets.length) return;
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          await vscode.window.showWarningMessage(
            vscode.l10n.t("Cube: Open a text editor to insert at the cursor."),
          );
          return;
        }
        const cfg = vscode.workspace.getConfiguration("cube-oss");
        const format =
          editor.document.languageId === "markdown"
            ? "markdown"
            : cfg.get<"fullPath" | "relativePath" | "custom">("insert.format")!;
        const template = cfg.get<string>("insert.template")!;
        const text = targets
          .map((t) => renderInsertText(t, format, template))
          .join("\n");
        const ok = await editor.edit((b) =>
          editor.selections.forEach((s) => b.insert(s.active, text)),
        );
        if (!ok)
          await vscode.window.showWarningMessage(
            vscode.l10n.t("Cube: Could not insert at the cursor."),
          );
      },
    ),

    reg("cube.openFile", async (node: CubeNode) => {
      if (node?.kind !== "file") return;
      // Keep focus in the tree so a fast open doesn't break Ctrl/Shift multi-select.
      await vscode.commands.executeCommand("vscode.open", nodeUri(node), {
        preserveFocus: true,
      });
    }),

    // #endregion
  ];
}

// Web extensions can't resolve the OS home dir, so use the configured
// downloadDirectory first, then the first workspace folder.
function defaultDownloadUri(name: string): vscode.Uri {
  const dir = vscode.workspace
    .getConfiguration("cube-oss")
    .get<string>("download.directory", "")
    .trim();
  if (dir) return vscode.Uri.file(`${dir.replace(/[\\/]+$/, "")}/${name}`);
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) return vscode.Uri.joinPath(folder.uri, name);
  return vscode.Uri.file(name);
}
