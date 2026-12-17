import * as vscode from "vscode";
import type { StorageBackend } from "./api";
import { AuthError, ConfigError } from "./api";
import type { BackendRegistry } from "./backends";
import type { BackendConfig, BucketRef } from "./state";
import {
  getDefaultBackend,
  getDefaultBucketRef,
  setDefaultBucketRef,
  setShowAllBuckets,
  syncToggleContextKeys,
  updateSetting,
  workspaceTarget,
} from "./state";
import type { CubeNode } from "./tree";
import { nodeKey, nodeUri } from "./tree";
import type { CubeTreeProvider } from "./tree";
import type { CubeFileSystemProvider } from "./fs/provider";
import { fileItems, uploadFiles } from "./upload";
import {
  abortSignal,
  dirCacheKey,
  parentLocation,
  withFileProgress,
  withTransfer,
} from "./util";

// #region Helpers
type CommandFn = (...args: never[]) => unknown;

type Dest = { backendId: string; bucket: string; location: string };

const confirmModal = async (message: string, label: string) =>
  (await vscode.window.showWarningMessage(message, { modal: true }, label)) ===
  label;

export interface CommandDeps {
  context: vscode.ExtensionContext;
  registry: BackendRegistry;
  tree: CubeTreeProvider;
  treeView: vscode.TreeView<CubeNode>;
  fs: CubeFileSystemProvider;
}

// #endregion

export function registerCommands(deps: CommandDeps): vscode.Disposable[] {
  const { context, registry, tree, treeView, fs } = deps;

  // The view title mirrors the workspace default bucket, and menu `when`
  // clauses read the same state via a context key. Single-view containers
  // merge the pane header into the container title ("Cube OSS: <title>")
  // and render only `title` — `TreeView.description` is ignored there.
  const viewTitle = treeView.title;
  const syncDefaultBucket = () => {
    const ref = getDefaultBucketRef();
    const resolved = ref && registry.resolveBucketRef(ref);
    const backend = resolved ? undefined : getDefaultBackend();
    treeView.title = resolved?.bucket ?? backend?.name ?? viewTitle;
    void vscode.commands.executeCommand(
      "setContext",
      "cube-oss.hasDefaultBucket",
      Boolean(resolved ?? backend),
    );
  };
  syncDefaultBucket();

  const reg = (name: string, fn: CommandFn) =>
    vscode.commands.registerCommand(name, async (...args: never[]) => {
      try {
        return await fn(...args);
      } catch (e) {
        if (e instanceof AuthError || e instanceof ConfigError) {
          const auth = e instanceof AuthError;
          const pick = await vscode.window.showErrorMessage(
            auth
              ? vscode.l10n.t("Cube: Invalid or missing API key.")
              : vscode.l10n.t("Cube: {0}", e.message),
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

  const refreshAndNotify = (message: string) => {
    tree.refresh();
    return vscode.window.showInformationMessage(message);
  };

  // Keybindings/palette pass no args and `treeView.selection` can be empty at
  // key-press time, so track the last selection.
  let currentSelection: readonly CubeNode[] = [];
  context.subscriptions.push(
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

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("cube-oss.webp.convert") ||
        e.affectsConfiguration("cube-oss.filename.uuid")
      )
        syncToggleContextKeys();
      if (
        e.affectsConfiguration("cube-oss.default.bucket") ||
        e.affectsConfiguration("cube-oss.default.backend")
      ) {
        syncDefaultBucket();
        tree.refresh();
      }
    }),
  );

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

  // Tree commands accept a backend node; palette invocations pick one instead.
  const pickBackendTarget = async (
    node?: CubeNode,
  ): Promise<BackendConfig | undefined> =>
    node?.kind === "backend"
      ? registry.list().find((b) => b.id === node.backendId)
      : await pickBackend();

  const askApiKey = (name: string) =>
    vscode.window.showInputBox({
      title: vscode.l10n.t("Cube: Set API Key"),
      prompt: vscode.l10n.t("Enter the API key for backend {0}", name),
      password: true,
      ignoreFocusOut: true,
    });

  const resolveBucketLocation = async (
    node: CubeNode | undefined,
  ): Promise<Dest | undefined> => {
    if (node && (node.kind === "bucket" || node.kind === "dir"))
      return {
        backendId: node.backendId,
        bucket: node.bucket,
        location: node.kind === "dir" ? node.path.replace(/\/$/, "") : "",
      };

    const def = getDefaultBucketRef();
    const resolved = def && registry.resolveBucketRef(def);
    if (resolved) return { ...resolved, location: "" };

    const backend = await pickBackend();
    if (!backend) return undefined;
    const bucket = await vscode.window.showQuickPick(
      await backendFor(backend.id).listBuckets(),
      { title: vscode.l10n.t("Cube: Select a bucket") },
    );
    if (!bucket) return undefined;
    return { backendId: backend.id, bucket, location: "" };
  };

  const uploadFilesLocal = async (
    backendId: string,
    bucket: string,
    location: string,
    uris: vscode.Uri[],
  ): Promise<void> =>
    uploadFiles(
      backendFor(backendId),
      tree,
      bucket,
      location,
      fileItems(uris),
      (b, bk, l) => fs.invalidate(b, bk, l),
    );

  const pickLocalFiles = (title: string) =>
    vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: vscode.l10n.t("Upload"),
      title,
    });

  const setBool = async (key: string, value: boolean): Promise<void> => {
    await updateSetting(key, value);
    syncToggleContextKeys();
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
      t.meta.size ?? 0,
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
    // #region Config & settings
    reg("cube.setApiKey", async () => {
      // No backend yet: the add flow asks for URL and key in one go.
      if (!registry.list().length)
        return vscode.commands.executeCommand("cube.addBackend");
      const backend = await pickBackend();
      if (!backend) return;
      const key = await askApiKey(backend.name);
      if (key === undefined) return;
      await registry.setApiKey(backend.id, key.trim());
      await refreshAndNotify(vscode.l10n.t("Cube: API key saved."));
    }),

    reg("cube.clearApiKey", async () => {
      const backend = await pickBackend();
      if (!backend) return;
      await registry.clearApiKey(backend.id);
      await refreshAndNotify(vscode.l10n.t("Cube: API key cleared."));
    }),

    reg("cube.setApiUrl", async () => {
      // No backend yet: the add flow asks for URL and key in one go.
      if (!registry.list().length)
        return vscode.commands.executeCommand("cube.addBackend");
      const backend = await pickBackend();
      if (!backend) return;
      const url = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: Set API URL"),
        prompt: vscode.l10n.t(
          "Cube OSS backend URL, e.g. https://oss.example.com",
        ),
        value: backend.url,
        validateInput: (v) =>
          v.trim() ? undefined : vscode.l10n.t("URL cannot be empty"),
        ignoreFocusOut: true,
      });
      if (!url?.trim()) return;
      await registry.updateBackend(backend.id, url.trim());
      await refreshAndNotify(vscode.l10n.t("Cube: API URL saved."));
    }),

    reg("cube.setCdnUrl", async (node?: CubeNode) => {
      if (!registry.list().length)
        return vscode.commands.executeCommand("cube.addBackend");
      const backend = await pickBackendTarget(node);
      if (!backend) return;
      const cdn = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: Set CDN URL"),
        prompt: vscode.l10n.t(
          "CDN URL for {0}, e.g. https://cdn.example.com; leave empty to disable. Only the domain differs from the backend URL.",
          backend.name,
        ),
        value: backend.cdn ?? "",
        validateInput: (v) =>
          v.trim() && !/^https?:\/\//i.test(v.trim())
            ? vscode.l10n.t("URL must start with http:// or https://")
            : undefined,
        ignoreFocusOut: true,
      });
      if (cdn === undefined) return;
      await registry.setCdnUrl(backend.id, cdn);
      await refreshAndNotify(vscode.l10n.t("Cube: CDN URL saved."));
    }),

    reg("cube.addBackend", async () => {
      const url = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: Add Backend"),
        prompt: vscode.l10n.t(
          "Cube OSS backend URL, e.g. https://oss.example.com",
        ),
        validateInput: (v) =>
          v.trim() ? undefined : vscode.l10n.t("URL cannot be empty"),
        ignoreFocusOut: true,
      });
      if (!url?.trim()) return;
      // The first backend's key comes from the walkthrough / tree welcome.
      const first = registry.list().length === 0;
      const backend = await registry.addBackend(url);
      const key = first ? undefined : await askApiKey(backend.name);
      if (key?.trim()) await registry.setApiKey(backend.id, key.trim());
      await refreshAndNotify(
        vscode.l10n.t("Cube: Backend {0} added.", backend.name),
      );
    }),

    reg("cube.removeBackend", async (node?: CubeNode) => {
      const target = await pickBackendTarget(node);
      if (!target) return;
      const confirm = await confirmModal(
        vscode.l10n.t(
          "Remove backend {0}? Its API key is deleted too.",
          target.name,
        ),
        vscode.l10n.t("Remove"),
      );
      if (!confirm) return;
      await registry.removeBackend(target.id);
      await refreshAndNotify(
        vscode.l10n.t("Cube: Backend {0} removed.", target.name),
      );
    }),

    reg("cube.renameBackend", async (node?: CubeNode) => {
      const target = await pickBackendTarget(node);
      if (!target) return;
      const name = (
        await vscode.window.showInputBox({
          title: vscode.l10n.t("Cube: Rename Backend"),
          prompt: vscode.l10n.t("New display name for {0}", target.name),
          value: target.name,
          validateInput: (v) =>
            v.trim() &&
            registry
              .list()
              .some((b) => b.name === v.trim() && b.id !== target.id)
              ? vscode.l10n.t("A backend with this name already exists")
              : undefined,
          ignoreFocusOut: true,
        })
      )?.trim();
      if (!name || name === target.name) return;
      await registry.renameBackend(target.id, name);
      await refreshAndNotify(vscode.l10n.t("Cube: Backend {0} renamed.", name));
    }),

    reg("cube.setDefaultBackend", async (node?: CubeNode) => {
      const target = await pickBackendTarget(node);
      if (!target) return;
      // The old default bucket belongs to the previous backend; drop it.
      await updateSetting("default.backend", target.name, workspaceTarget());
      await updateSetting("default.bucket", undefined, workspaceTarget());
      await refreshAndNotify(
        vscode.l10n.t("Cube: {0} is now the default backend.", target.name),
      );
    }),

    reg("cube.refresh", () => tree.refresh()),

    reg("cube.setDefaultBucket", async () => {
      const current = getDefaultBucketRef();
      const currentRef = current && registry.resolveBucketRef(current);
      const multi = registry.list().length > 1;
      const items: (vscode.QuickPickItem & { ref?: BucketRef })[] = [];
      for (const b of registry.list())
        try {
          for (const bucket of await backendFor(b.id).listBuckets())
            items.push({
              label: bucket,
              description:
                currentRef?.backendId === b.id && currentRef.bucket === bucket
                  ? vscode.l10n.t("Current default")
                  : multi
                    ? b.name
                    : undefined,
              ref: { backend: b.name, bucket },
            });
        } catch {
          // Skipping an unreachable backend beats failing the whole picker.
        }
      if (current)
        items.push({
          label: vscode.l10n.t("Clear default bucket"),
          description: current.bucket,
        });
      const pick = await vscode.window.showQuickPick(items, {
        title: vscode.l10n.t("Cube: Set the default bucket for this workspace"),
      });
      if (!pick) return;
      await setDefaultBucketRef(pick.ref);
      await vscode.window.showInformationMessage(
        pick.ref
          ? vscode.l10n.t(
              "Cube: {0} set as the default bucket for this workspace.",
              pick.ref.bucket,
            )
          : vscode.l10n.t("Cube: Default bucket cleared for this workspace."),
      );
    }),

    reg("cube.clearDefaultBucket", async () => {
      await setDefaultBucketRef(undefined);
      await vscode.window.showInformationMessage(
        vscode.l10n.t("Cube: Default bucket cleared for this workspace."),
      );
    }),

    reg("cube.setBucketAsDefault", async (node?: CubeNode) => {
      if (node?.kind !== "bucket") return;
      const backend = registry
        .list()
        .find((b) => b.id === node.backendId)?.name;
      if (!backend) return;
      await setDefaultBucketRef({ backend, bucket: node.bucket });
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
      const { backendId, bucket, location } = resolved;
      const uris = await pickLocalFiles(
        vscode.l10n.t(
          "Upload to {0}",
          `${bucket}${location ? `/${location}` : ""}`,
        ),
      );
      if (!uris?.length) return;
      await uploadFilesLocal(backendId, bucket, location, uris);
    }),

    // Backend has no mkdir; the folder is created by uploading into its path.
    reg("cube.newFolder", async (node?: CubeNode) => {
      const resolved = await resolveBucketLocation(node);
      if (!resolved) return;
      const { backendId, bucket, location: base } = resolved;
      const name = await vscode.window.showInputBox({
        title: vscode.l10n.t("Cube: New Folder"),
        prompt: vscode.l10n.t(
          "Create a folder under {0} (folders are created with the uploaded files)",
          `${bucket}/${base ? `${base}/` : ""}`,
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
      await uploadFilesLocal(backendId, bucket, location, uris);
    }),

    // #endregion

    // #region File actions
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
        const prefix = commonDir(targets.map((t) => t.path));
        const destName = (t: (typeof targets)[number]) => {
          const base = t.path.startsWith(prefix)
            ? t.path.slice(prefix.length)
            : t.path;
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
              if (conflict)
                await backend.delete(
                  t.bucket,
                  conflict.object_key ?? targetKey,
                );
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

    // #endregion
  ];
}

// Longest common directory prefix, segment-boundary aware; "" = bucket root.
function commonDir(paths: readonly string[]): string {
  const dirs = (p: string) => p.split("/").slice(0, -1);
  let common = dirs(paths[0]);
  for (const p of paths) {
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
