import * as vscode from "vscode";
import { nodeKey, nodeUri, type CubeNode } from "../tree";
import {
  abortSignal,
  dirCacheKey,
  joinKey,
  parentLocation,
  withFileProgress,
  withTransfer,
} from "../util";
import { confirmModal, type CommandFn, type CommandContext } from "./shared";

const { t: l10n } = vscode.l10n;

export function registerFileCommands(ctx: CommandContext): vscode.Disposable[] {
  const { reg, registry, backendFor, treeView, invalidate } = ctx;

  // Context menus pass (clickedItem, allSelected); keybindings/palette fall back to selection.
  const selectedFileNodes = (node?: CubeNode, nodes?: readonly CubeNode[]) =>
    (nodes?.length ? nodes : node ? [node] : treeView.selection).filter(
      (n): n is Extract<CubeNode, { kind: "file" }> => n.kind === "file",
    );

  const onFiles = (
    name: string,
    fn: (targets: Extract<CubeNode, { kind: "file" }>[]) => Promise<void>,
  ) =>
    reg(name, (node: CubeNode, nodes?: readonly CubeNode[]) =>
      fn(selectedFileNodes(node, nodes)),
    );

  const closeDeletedTabs = async (targets: readonly CubeNode[]) => {
    const uris = new Set(targets.map((t) => nodeUri(t).toString()));
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((tab) =>
        uris.has((tab.input as { uri?: vscode.Uri }).uri?.toString() ?? ""),
      );
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
  };

  // Fall back to an input box when the Clipboard API is blocked (e.g. web contexts).
  const copyText = (text: string, fallbackTitle: string, okTitle: string) =>
    // Two-arg then: only a clipboard failure falls back, not a failed notice.
    vscode.env.clipboard.writeText(text).then(
      () => vscode.window.showInformationMessage(okTitle),
      () =>
        vscode.window.showInputBox({
          title: fallbackTitle,
          value: text,
          prompt: l10n("Press Ctrl/Cmd+C to copy the text below"),
        }),
    );

  const copyRelativePath =
    (withBucket: boolean): CommandFn =>
    async (node: CubeNode, nodes?: readonly CubeNode[]) => {
      const targets = selectedFileNodes(node, nodes);
      if (!targets.length) return;
      await copyText(
        targets
          .map((t) => joinKey(withBucket ? t.bucket : "", nodeKey(t)))
          .join("\n"),
        l10n("Cube: Copy relative path (copy manually)"),
        l10n("Cube: Copied {0} relative path(s).", targets.length),
      );
    };

  // #endregion

  // #region Commands
  return [
    onFiles("cube.downloadFile", async (targets) => {
      if (!targets.length) return;
      const multi = targets.length > 1;

      let folder: vscode.Uri | undefined;
      let target: vscode.Uri | undefined;
      if (multi) {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          openLabel: l10n("Download"),
          title: l10n("Cube: Download {0} files to a folder", targets.length),
        });
        folder = picked?.[0];
      } else
        target = await vscode.window.showSaveDialog({
          defaultUri: defaultDownloadUri(targets[0].meta.name),
          saveLabel: l10n("Download"),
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
      const scopes = new Set(targets.map((t) => `${t.backendId}::${t.bucket}`));
      const crossBackend = new Set(targets.map((t) => t.backendId)).size > 1;
      const backendLabel = (id: string) =>
        registry.list().find((b) => b.id === id)?.name ?? id;
      const prefix = commonDir(targets.map((t) => t.key));
      const destName = (t: (typeof targets)[number]) => {
        const base = t.key.slice(prefix.length);
        if (scopes.size === 1) return base;
        // Cross-backend nesting also includes the backend name so same-named buckets can't collide.
        return `${crossBackend ? `${backendLabel(t.backendId)}/` : ""}${t.bucket}/${base}`;
      };

      const done = await withTransfer(
        multi
          ? l10n("Cube: Downloading {0} files", targets.length)
          : l10n("Cube: Downloading {0}", targets[0].meta.name),
        (progress, token) =>
          withFileProgress(
            progress,
            targets,
            destName,
            async (t, name, onProgress) => {
              const targetUri = dest(name);
              const dir = targetUri.with({
                path: targetUri.path.slice(0, targetUri.path.lastIndexOf("/")),
              });
              if (dir.path) await vscode.workspace.fs.createDirectory(dir);
              const { bytes } = await backendFor(t.backendId).download(
                t.bucket,
                nodeKey(t),
                onProgress,
                abortSignal(token),
                t.meta.size,
              );
              await vscode.workspace.fs.writeFile(targetUri, bytes);
              return true;
            },
          ),
      );
      if (done)
        await vscode.window.showInformationMessage(
          multi
            ? l10n(
                "Cube: Downloaded {0} files to {1}.",
                targets.length,
                folder!.fsPath,
              )
            : l10n("Cube: Downloaded {0}.", targets[0].meta.name),
        );
    }),

    onFiles("cube.renameFile", async (targets) => {
      if (targets.length !== 1) {
        await vscode.window.showWarningMessage(
          l10n("Select a single file to rename."),
        );
        return;
      }
      const t = targets[0];
      const backend = backendFor(t.backendId);
      const oldKey = nodeKey(t);
      const oldName = t.meta.name;
      const location = parentLocation(oldKey);

      const newName = await vscode.window.showInputBox({
        title: l10n("Cube: Rename"),
        value: oldName,
        prompt: l10n("Enter the new file name"),
        validateInput: (v) => {
          if (!v.trim()) return l10n("File name cannot be empty");
          if (/[/\\]/.test(v)) return l10n("File name cannot contain / or \\");
          if (v.trim() === oldName) return l10n("File name unchanged");
          return undefined;
        },
      });

      if (!newName) return;

      const trimmedNewName = newName.trim();

      const targetKey = joinKey(location, trimmedNewName);
      const siblings = await backend.listFiles(t.bucket, location);
      const conflict = siblings.find(
        (m) =>
          m.object_key === targetKey ||
          (m.type !== "dir" && m.name === trimmedNewName),
      );
      if (
        conflict &&
        !(await confirmModal(
          l10n("A file named {0} already exists. Replace it?", trimmedNewName),
          l10n("Replace"),
        ))
      )
        return;

      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: l10n("Cube: Renaming {0} to {1}", oldName, trimmedNewName),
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
        invalidate(t.backendId, t.bucket, location);
      }

      await closeDeletedTabs([t]);
      await vscode.window.showInformationMessage(
        l10n("Cube: Renamed {0} to {1}.", oldName, trimmedNewName),
      );
    }),

    onFiles("cube.deleteFile", async (targets) => {
      if (!targets.length) return;
      const confirm = await confirmModal(
        l10n(
          "Delete {0} selected files? This cannot be undone.",
          targets.length,
        ),
        l10n("Delete"),
      );
      if (!confirm) return;
      const deleted: typeof targets = [];
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: l10n("Cube: Deleting {0} files", targets.length),
          },
          async (progress) => {
            const step = 100 / targets.length;
            for (const t of targets) {
              progress.report({ message: t.meta.name });
              await backendFor(t.backendId).delete(t.bucket, nodeKey(t));
              deleted.push(t);
              progress.report({ increment: step });
            }
          },
        );
      } finally {
        const seen = new Set<string>();
        for (const t of deleted) {
          const location = parentLocation(nodeKey(t));
          const key = dirCacheKey(t.backendId, t.bucket, location);
          if (seen.has(key)) continue;
          seen.add(key);
          invalidate(t.backendId, t.bucket, location);
        }
        await closeDeletedTabs(deleted);
      }
      await vscode.window.showInformationMessage(
        l10n("Cube: Deleted {0} files.", targets.length),
      );
    }),

    onFiles("cube.copyFileUrl", async (targets) => {
      if (!targets.length) return;
      const urls = targets
        .map((t) => backendFor(t.backendId).fileUrl(t.bucket, nodeKey(t)))
        .join("\n");
      await copyText(
        urls,
        l10n("Cube: Copy {0} file URLs (copy manually)", targets.length),
        targets.length > 1
          ? l10n("Cube: Copied {0} file URLs.", targets.length)
          : l10n("Cube: File URL copied to clipboard."),
      );
    }),

    reg("cube.copyRelativePathWithBucket", copyRelativePath(true)),
    reg("cube.copyRelativePathWithoutBucket", copyRelativePath(false)),

    onFiles("cube.insertFile", async (targets) => {
      if (!targets.length) return;
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        await vscode.window.showWarningMessage(
          l10n("Cube: Open a text editor to insert at the cursor."),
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
        .map((t) => {
          const key = nodeKey(t);
          const url = backendFor(t.backendId).fileUrl(t.bucket, key);
          if (format === "fullPath") return url;
          if (format === "relativePath") return key;
          if (format === "custom")
            return template.replace(
              /\{(bucket|key|name|url)\}/g,
              (_, p: "bucket" | "key" | "name" | "url") =>
                ({ bucket: t.bucket, key, name: t.meta.name, url })[p],
            );
          const label = t.meta.name.replace(/[\[\]]/g, "\\$&");
          return `${t.meta.type === "image" ? "!" : ""}[${label}](<${url}>)`;
        })
        .join("\n");
      const ok = await editor.edit((b) =>
        editor.selections.forEach((s) => b.insert(s.active, text)),
      );
      if (!ok)
        await vscode.window.showWarningMessage(
          l10n("Cube: Could not insert at the cursor."),
        );
    }),

    reg("cube.openFile", async (node?: CubeNode) => {
      if (node?.kind !== "file") return;
      // Keep focus in the tree so a fast open doesn't break Ctrl/Shift multi-select.
      await vscode.commands.executeCommand("vscode.open", nodeUri(node), {
        preserveFocus: true,
      });
    }),

    vscode.workspace.registerTextDocumentContentProvider("cube-original", {
      provideTextDocumentContent: async (uri) => {
        const [bucket, ...rest] = uri.path.replace(/^\//, "").split("/");
        const { bytes } = await backendFor(uri.authority).download(
          bucket,
          rest.join("/"),
        );
        return new TextDecoder().decode(bytes);
      },
    }),

    reg("cube.diffWithRemote", async (arg?: vscode.Uri | CubeNode) => {
      const uri =
        arg instanceof vscode.Uri
          ? arg
          : arg?.kind === "file"
            ? nodeUri(arg)
            : vscode.window.activeTextEditor?.document.uri;
      if (uri?.scheme !== "cube") return;
      await vscode.commands.executeCommand(
        "vscode.diff",
        // Unique query fetches a fresh left snapshot; right reuses the live model with unsaved edits.
        uri.with({ scheme: "cube-original", query: String(Date.now()) }),
        uri,
        l10n("{0} (Remote)", uri.path.split("/").pop()!),
      );
    }),
  ];
  // #endregion
}

// #region Download helpers
// Longest common directory prefix, segment-boundary aware; "" = bucket root.
export function commonDir(paths: readonly string[]): string {
  // Split each path once; re-splitting per segment made this O(segments·paths).
  const segs = paths.map((p) => p.split("/").slice(0, -1));
  const n = Math.min(...segs.map((d) => d.length));
  let i = 0;
  while (i < n && segs.every((d) => d[i] === segs[0][i])) i++;
  return i ? `${segs[0].slice(0, i).join("/")}/` : "";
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
// #endregion
