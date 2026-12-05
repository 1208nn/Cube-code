import * as vscode from "vscode";
import { ApiError, AuthError, ConfigError, CubeClient } from "./api";
import {
  clearApiKey,
  getApiUrl,
  setApiKey,
  syncToggleContextKeys,
} from "./state";
import { CubeNode, nodeKey, nodeUri } from "./tree";
import { CubeTreeProvider } from "./tree";
import { uploadFiles } from "./upload";

// #region Helpers
type CommandFn = (...args: any[]) => unknown;

function runSafely(fn: CommandFn): CommandFn {
  return async (...args: any[]) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (e instanceof AuthError) {
        const pick = await vscode.window.showErrorMessage(
          vscode.l10n.t("Cube: Invalid or missing API key."),
          vscode.l10n.t("Set API Key"),
        );
        if (pick) {
          await vscode.commands.executeCommand("cube.setApiKey");
        }
      } else if (e instanceof ConfigError) {
        const pick = await vscode.window.showErrorMessage(
          vscode.l10n.t("Cube: {0}", e.message),
          vscode.l10n.t("Set API URL"),
        );
        if (pick) {
          await vscode.commands.executeCommand("cube.setApiUrl");
        }
      } else if (e instanceof ApiError) {
        await vscode.window.showErrorMessage(
          vscode.l10n.t("Cube: {0}", e.message),
        );
      } else {
        await vscode.window.showErrorMessage(
          vscode.l10n.t(
            "Cube: {0}",
            e instanceof Error ? e.message : String(e),
          ),
        );
      }
      return undefined;
    }
  };
}

export interface CommandDeps {
  context: vscode.ExtensionContext;
  client: CubeClient;
  tree: CubeTreeProvider;
  treeView: vscode.TreeView<CubeNode>;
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
  const { context, client, tree, treeView } = deps;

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
    if (fromArgs.length) {
      return fromArgs;
    }
    const sel = currentSelection.length ? currentSelection : treeView.selection;
    return selectedFiles(undefined, sel);
  };

  const closeDeletedTabs = async (
    targets: readonly CubeNode[],
  ): Promise<void> => {
    for (const t of targets) {
      const uri = nodeUri(t).toString();
      const tabs = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter(
          (tab) => (tab.input as { uri?: vscode.Uri })?.uri?.toString() === uri,
        );
      if (tabs.length) {
        await vscode.window.tabGroups.close(tabs);
      }
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("cube-oss.convertWebp") ||
        e.affectsConfiguration("cube-oss.useUuid")
      ) {
        syncToggleContextKeys();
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
    if (node && (node.kind === "bucket" || node.kind === "dir")) {
      return {
        bucket: node.bucket,
        location: node.kind === "dir" ? node.path.replace(/\/$/, "") : "",
      };
    }
    const bucket = await pickBucket();
    if (!bucket) {
      return undefined;
    }
    return { bucket, location: "" };
  };

  const uploadFilesLocal = async (
    bucket: string,
    location: string,
    uris: vscode.Uri[],
  ): Promise<void> => uploadFiles(client, tree, bucket, location, uris);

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

  return [
    // #region Config & settings
    reg("cube.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: Set API Key"),
        prompt: vscode.l10n.t("Enter your Cube OSS backend API key"),
        password: true,
        ignoreFocusOut: true,
      });
      if (key === undefined) {
        return;
      }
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
      if (url === undefined) {
        return;
      }
      await vscode.workspace
        .getConfiguration("cube-oss")
        .update("apiUrl", url.trim(), vscode.ConfigurationTarget.Global);
      tree.refresh();
      await vscode.window.showInformationMessage(
        vscode.l10n.t("Cube: API URL saved."),
      );
    }),

    reg("cube.refresh", () => tree.refresh()),

    // Each toggle shows only while the opposite mode is active, so clicking
    // switches the mode and the menu re-renders.
    reg("cube.setFilenameKeep", () => setBool("useUuid", false)),
    reg("cube.setFilenameRandom", () => setBool("useUuid", true)),
    reg("cube.setFormatWebp", () => setBool("convertWebp", true)),
    reg("cube.setFormatKeep", () => setBool("convertWebp", false)),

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
      if (!resolved) {
        return;
      }
      const { bucket, location } = resolved;
      const uris = await pickLocalFiles(
        vscode.l10n.t(
          "Upload to {0}",
          `${bucket}${location ? "/" + location : ""}`,
        ),
      );
      if (!uris?.length) {
        return;
      }
      await uploadFilesLocal(bucket, location, uris);
    }),

    // Backend has no mkdir; the folder is created by uploading into its path.
    reg("cube.newFolder", async (node?: CubeNode) => {
      const resolved = await resolveBucketLocation(node);
      if (!resolved) {
        return;
      }
      const { bucket, location: base } = resolved;
      const name = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: New Folder"),
        prompt: vscode.l10n.t(
          "Create a folder under {0} (folders are created with the uploaded files)",
          `${bucket}/${base ? base + "/" : ""}`,
        ),
        validateInput: (v) => {
          if (!v.trim()) {
            return vscode.l10n.t("Folder name cannot be empty");
          }
          if (/[/\\]/.test(v)) {
            return vscode.l10n.t("Folder name cannot contain / or \\");
          }
          return undefined;
        },
      });
      if (name === undefined) {
        return;
      }
      const location = base ? `${base}/${name.trim()}` : name.trim();

      const uris = await pickLocalFiles(
        vscode.l10n.t("Upload to new folder {0}", `${bucket}/${location}`),
      );
      if (!uris?.length) {
        return;
      }
      await uploadFilesLocal(bucket, location, uris);
    }),

    // #endregion

    // #region File actions
    reg(
      "cube.downloadFile",
      async (node: CubeNode, nodes?: readonly CubeNode[]) => {
        const targets = selectedFileNodes(node, nodes);
        if (!targets.length) {
          return;
        }

        if (targets.length === 1) {
          const t = targets[0];
          const target = await vscode.window.showSaveDialog({
            defaultUri: defaultDownloadUri(t.meta.name),
            saveLabel: vscode.l10n.t("Download"),
          });
          if (!target) {
            return;
          }
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: vscode.l10n.t("Cube: Downloading {0}", t.meta.name),
              cancellable: false,
            },
            async () => {
              const data = await client.download(t.bucket, nodeKey(t));
              await vscode.workspace.fs.writeFile(target, data);
            },
          );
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
        if (!picked?.length) {
          return;
        }
        const folder = picked[0];
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t("Cube: Downloading {0} files", targets.length),
            cancellable: false,
          },
          async (progress) => {
            const step = 100 / targets.length;
            for (const t of targets) {
              progress.report({ message: t.meta.name });
              const data = await client.download(t.bucket, nodeKey(t));
              await vscode.workspace.fs.writeFile(
                vscode.Uri.joinPath(folder, t.meta.name),
                data,
              );
              progress.report({ increment: step });
            }
          },
        );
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
        const location = oldKey.includes("/")
          ? oldKey.slice(0, oldKey.lastIndexOf("/"))
          : "";

        const newName = await vscode.window.showInputBox({
          title: vscode.l10n.t("Cube: Rename"),
          value: oldName,
          prompt: vscode.l10n.t("Enter the new file name"),
          validateInput: (v) => {
            if (!v.trim()) {
              return vscode.l10n.t("File name cannot be empty");
            }
            if (/[/\\]/.test(v)) {
              return vscode.l10n.t("File name cannot contain / or \\");
            }
            if (v.trim() === oldName) {
              return vscode.l10n.t("File name unchanged");
            }
            return undefined;
          },
        });

        if (!newName) {
          return;
        }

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
            const data = await client.download(t.bucket, oldKey);
            await client.upload(t.bucket, location, trimmedNewName, data, {
              convertWebp: false,
              useUuid: false,
            });
            await client.delete(t.bucket, oldKey);
          },
        );

        tree.invalidate(t.bucket, location);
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
        if (!targets.length) {
          return;
        }
        const deleteLabel = vscode.l10n.t("Delete");
        const confirm = await vscode.window.showWarningMessage(
          vscode.l10n.t(
            "Delete {0} selected files? This cannot be undone.",
            targets.length,
          ),
          { modal: true },
          deleteLabel,
        );
        if (confirm !== deleteLabel) {
          return;
        }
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
              tree.invalidate(
                t.bucket,
                key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "",
              );
              progress.report({ increment: step });
            }
          },
        );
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
        if (!targets.length) {
          return;
        }
        const urls = targets
          .map((t) => client.fileUrl(t.bucket, nodeKey(t)))
          .join("\n");
        try {
          await vscode.env.clipboard.writeText(urls);
        } catch {
          // Clipboard API can be blocked in web contexts; let the user copy manually.
          await vscode.window.showInputBox({
            title: vscode.l10n.t(
              "Cube: Copy {0} file URLs (copy manually)",
              targets.length,
            ),
            value: urls,
            prompt: vscode.l10n.t("Press Ctrl/Cmd+C to copy the URLs below"),
          });
          return;
        }
        await vscode.window.showInformationMessage(
          targets.length > 1
            ? vscode.l10n.t("Cube: Copied {0} file URLs.", targets.length)
            : vscode.l10n.t("Cube: File URL copied to clipboard."),
        );
      },
    ),

    reg("cube.openFile", async (node: CubeNode) => {
      if (node?.kind !== "file") {
        return;
      }
      // Keep focus in the tree so a fast open doesn't break Ctrl/Shift multi-select.
      await vscode.commands.executeCommand("vscode.open", nodeUri(node), {
        preserveFocus: true,
      });
    }),

    reg("cube.previewImage", async (node: CubeNode) => {
      if (node?.kind !== "file") {
        return;
      }
      const panel = vscode.window.createWebviewPanel(
        "cubeImagePreview",
        node.meta.name,
        vscode.ViewColumn.Beside,
        { enableScripts: false },
      );
      const src = client.thumbnailUrl(node.bucket, nodeKey(node));
      const escapedName = node.meta.name
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      panel.webview.html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src http: https:; style-src 'unsafe-inline';">
<style>body{margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#1e1e1e}img{max-width:100%;max-height:100vh}</style>
</head>
<body><img src="${src}" alt="${escapedName}"></body>
</html>`;
    }),
    // #endregion
  ];
}

// Web extensions can't resolve the OS home dir, so use the configured
// downloadDirectory first, then the first workspace folder.
function defaultDownloadUri(name: string): vscode.Uri {
  const dir = vscode.workspace
    .getConfiguration("cube-oss")
    .get<string>("downloadDirectory", "")
    .trim();
  if (dir) {
    return vscode.Uri.file(`${dir.replace(/[\\/]+$/, "")}/${name}`);
  }
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) {
    return vscode.Uri.joinPath(folder.uri, name);
  }
  return vscode.Uri.file(name);
}
