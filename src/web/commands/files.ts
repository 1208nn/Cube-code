import * as vscode from "vscode";
import type { StorageBackend } from "../types";
import { nodeKey, nodeUri, type CubeNode } from "../tree";
import {
  abortSignal,
  dirCacheKey,
  parentLocation,
  withFileProgress,
  withTransfer,
} from "../util";
import {
  confirmModal,
  type CommandFn,
  type CommandContext,
  type Dest,
} from "./shared";

export function registerFileCommands(ctx: CommandContext): vscode.Disposable[] {
  const { reg, registry, backendFor, tree, treeView, fs } = ctx;

  // Keybindings/palette pass no args and `treeView.selection` can be empty at
  // key-press time, so track the last selection.
  let currentSelection: readonly CubeNode[] = [];
  ctx.context.subscriptions.push(
    treeView.onDidChangeSelection((e) => {
      currentSelection = e.selection;
    }),
  );

  // Context menus pass (clickedItem, allSelected); fall back to the tracked
  // selection for keybindings/palette, which pass no args.
  const selectedFileNodes = (node?: CubeNode, nodes?: readonly CubeNode[]) => {
    const picked = nodes?.length
      ? nodes
      : node
        ? [node]
        : currentSelection.length
          ? currentSelection
          : treeView.selection;
    return picked.filter(
      (n): n is Extract<CubeNode, { kind: "file" }> => n.kind === "file",
    );
  };

  const closeDeletedTabs = async (targets: readonly CubeNode[]) => {
    const uris = new Set(targets.map((t) => nodeUri(t).toString()));
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((tab) =>
        uris.has((tab.input as { uri?: vscode.Uri }).uri?.toString() ?? ""),
      );
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
  };

  // Clipboard first; on failure (web contexts can block the Clipboard API)
  // fall back to an input box so the user can copy manually.
  const copyText = async (
    text: string,
    fallbackTitle: string,
    okTitle: string,
  ): Promise<void> => {
    try {
      await vscode.env.clipboard.writeText(text);
    } catch {
      await vscode.window.showInputBox({
        title: fallbackTitle,
        value: text,
        prompt: vscode.l10n.t("Press Ctrl/Cmd+C to copy the text below"),
      });
      return;
    }
    await vscode.window.showInformationMessage(okTitle);
  };

  const copyRelativePath =
    (withBucket: boolean): CommandFn =>
    async (node: CubeNode, nodes?: readonly CubeNode[]) => {
      const targets = selectedFileNodes(node, nodes);
      if (!targets.length) return;
      await copyText(
        targets
          .map((t) => (withBucket ? `${t.bucket}/${nodeKey(t)}` : nodeKey(t)))
          .join("\n"),
        vscode.l10n.t("Cube: Copy relative path (copy manually)"),
        vscode.l10n.t("Cube: Copied {0} relative path(s).", targets.length),
      );
    };

  const downloadToFile = async (
    t: Extract<CubeNode, { kind: "file" }>,
    target: vscode.Uri,
    onProgress: (loaded: number, total: number) => void,
    signal: AbortSignal,
  ): Promise<boolean> => {
    // Relative sub-paths (multi-select) need the parent folder to exist first.
    const idx = target.path.lastIndexOf("/");
    if (idx > 0)
      await vscode.workspace.fs.createDirectory(
        target.with({ path: target.path.slice(0, idx) }),
      );
    const { bytes } = await backendFor(t.backendId).download(
      t.bucket,
      nodeKey(t),
      onProgress,
      signal,
      t.meta.size,
    );
    await vscode.workspace.fs.writeFile(target, bytes);
    return true;
  };

  const renderInsertText = (
    t: Extract<CubeNode, { kind: "file" }>,
    backend: StorageBackend,
    format: "markdown" | "fullPath" | "relativePath" | "custom",
    template: string,
  ): string => {
    const key = nodeKey(t);
    const url = backend.fileUrl(t.bucket, key);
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
      case "relativePath":
        return key;
    }
  };

  return [
    reg(
      "cube.downloadFile",
      async (node: CubeNode, nodes?: readonly CubeNode[]) => {
        const targets = selectedFileNodes(node, nodes);
        if (!targets.length) return;
        const multi = targets.length > 1;

        // One file → save dialog gives the file itself; many → a folder.
        let folder: vscode.Uri | undefined;
        let target: vscode.Uri | undefined;
        if (multi) {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            openLabel: vscode.l10n.t("Download"),
            title: vscode.l10n.t(
              "Cube: Download {0} files to a folder",
              targets.length,
            ),
          });
          folder = picked?.[0];
        } else
          target = await vscode.window.showSaveDialog({
            defaultUri: defaultDownloadUri(targets[0].meta.name),
            saveLabel: vscode.l10n.t("Download"),
          });
        if (!folder && !target) return;
        const dest = (name: string) =>
          target ??
          vscode.Uri.joinPath(
            folder!,
            // Object keys may contain ".."; joinPath would escape the folder.
            ...name.split("/").map((s) => (s === ".." ? "_" : s)),
          );

        // Multi-select keeps relative paths so same-named files don't clash.
        const scopes = new Set(
          targets.map((t) => `${t.backendId}::${t.bucket}`),
        );
        const crossBackend = new Set(targets.map((t) => t.backendId)).size > 1;
        const backendLabel = (id: string) =>
          registry.list().find((b) => b.id === id)?.name ?? id;
        const prefix = commonDir(targets.map((t) => t.key));
        const destName = (t: (typeof targets)[number]) => {
          const base = t.key.startsWith(prefix)
            ? t.key.slice(prefix.length)
            : t.key;
          if (scopes.size === 1) return base;
          // Cross-bucket downloads nest under the bucket; crossing backends
          // nests under the backend name too, so same-named buckets can't
          // overwrite each other.
          return `${crossBackend ? `${backendLabel(t.backendId)}/` : ""}${t.bucket}/${base}`;
        };

        const done = await withTransfer(
          multi
            ? vscode.l10n.t("Cube: Downloading {0} files", targets.length)
            : vscode.l10n.t("Cube: Downloading {0}", targets[0].meta.name),
          (progress, token) =>
            withFileProgress(
              progress,
              targets,
              destName,
              (t, name, onProgress) =>
                downloadToFile(t, dest(name), onProgress, abortSignal(token)),
            ),
        );
        if (done)
          await vscode.window.showInformationMessage(
            multi
              ? vscode.l10n.t(
                  "Cube: Downloaded {0} files to {1}.",
                  targets.length,
                  folder!.fsPath,
                )
              : vscode.l10n.t("Cube: Downloaded {0}.", targets[0].meta.name),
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
        const backend = backendFor(t.backendId);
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

        // The server rejects overwrites; confirm before the destructive delete.
        const targetKey = location
          ? `${location}/${trimmedNewName}`
          : trimmedNewName;
        const siblings = await backend
          .listFiles(t.bucket, location)
          .catch(() => []);
        const conflict = siblings.find(
          (m) =>
            m.object_key === targetKey ||
            (m.type !== "dir" && m.name === trimmedNewName),
        );
        if (conflict) {
          const confirm = await confirmModal(
            vscode.l10n.t(
              "A file named {0} already exists. Replace it?",
              trimmedNewName,
            ),
            vscode.l10n.t("Replace"),
          );
          if (!confirm) return;
        }

        try {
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
              const { bytes: data } = await backend.download(t.bucket, oldKey);
              if (conflict) await backend.delete(t.bucket, conflict.object_key);
              await backend.upload(t.bucket, location, trimmedNewName, data, {
                convertWebp: false,
                useUuid: false,
              });
              await backend.delete(t.bucket, oldKey);
            },
          );
        } finally {
          // The new file may be on the server even if the old delete failed.
          tree.invalidate(t.backendId, t.bucket, location);
          fs.invalidate(t.backendId, t.bucket, location);
        }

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
        const confirm = await confirmModal(
          vscode.l10n.t(
            "Delete {0} selected files? This cannot be undone.",
            targets.length,
          ),
          vscode.l10n.t("Delete"),
        );
        if (!confirm) return;
        // Parts ride as the value: re-decoding the key would truncate a bucket name containing "::".
        const invalids = new Map<string, Dest>();
        const deleted: typeof targets = [];
        try {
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
                await backendFor(t.backendId).delete(t.bucket, key);
                deleted.push(t);
                const location = parentLocation(key);
                invalids.set(dirCacheKey(t.backendId, t.bucket, location), {
                  backendId: t.backendId,
                  bucket: t.bucket,
                  location,
                });
                progress.report({ increment: step });
              }
            },
          );
        } finally {
          // A mid-batch failure must not leave already-deleted files in the
          // tree or their editors open.
          for (const { backendId, bucket, location } of invalids.values()) {
            tree.invalidate(backendId, bucket, location);
            fs.invalidate(backendId, bucket, location);
          }
          await closeDeletedTabs(deleted);
        }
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
          .map((t) => backendFor(t.backendId).fileUrl(t.bucket, nodeKey(t)))
          .join("\n");
        await copyText(
          urls,
          vscode.l10n.t(
            "Cube: Copy {0} file URLs (copy manually)",
            targets.length,
          ),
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
          .map((t) =>
            renderInsertText(t, backendFor(t.backendId), format, template),
          )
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

    reg("cube.openFile", async (node?: CubeNode) => {
      if (node?.kind !== "file") return;
      // Keep focus in the tree so a fast open doesn't break Ctrl/Shift multi-select.
      await vscode.commands.executeCommand("vscode.open", nodeUri(node), {
        preserveFocus: true,
      });
    }),
  ];
}

// Longest common directory prefix, segment-boundary aware; "" = bucket root.
function commonDir(paths: readonly string[]): string {
  const dirs = (p: string) => p.split("/").slice(0, -1);
  let common = dirs(paths[0]);
  for (const p of paths.slice(1)) {
    const d = dirs(p);
    let i = 0;
    while (i < common.length && common[i] === d[i]) i++;
    common = common.slice(0, i);
  }
  return common.length ? `${common.join("/")}/` : "";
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
