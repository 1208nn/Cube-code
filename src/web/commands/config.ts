import * as vscode from "vscode";
import {
  getDefaultBackend,
  getDefaultBucketRef,
  syncToggleContextKeys,
  updateSetting,
  workspaceTarget,
} from "../state";
import type { CubeNode } from "../tree";
import { confirmModal, type CommandContext } from "./shared";

// The view title mirrors the workspace default bucket, and menu `when`
// clauses read the same state via a context key. Single-view containers
// merge the pane header into the container title ("Cube OSS: <title>")
// and render only `title` — `TreeView.description` is ignored there.
const syncDefaultBucket = (ctx: CommandContext) => {
  const { registry, treeView } = ctx;
  const viewTitle = treeView.title;
  const run = () => {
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
  run();
  ctx.context.subscriptions.push(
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
        run();
        ctx.tree.refresh();
      }
    }),
  );
};

export function registerConfigCommands(
  ctx: CommandContext,
): vscode.Disposable[] {
  const { registry, reg, pickBackend, tree } = ctx;

  syncDefaultBucket(ctx);

  const refreshAndNotify = (message: string) => {
    tree.refresh();
    return vscode.window.showInformationMessage(message);
  };

  // Tree commands accept a backend node; palette invocations pick one instead.
  const pickBackendTarget = async (node?: CubeNode) =>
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

  return [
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
  ];
}

export function registerSettingsCommands(
  ctx: CommandContext,
): vscode.Disposable[] {
  const { reg } = ctx;

  const setBool = async (key: string, value: boolean): Promise<void> => {
    await updateSetting(key, value);
    syncToggleContextKeys();
  };

  return [
    // Each toggle shows only while the opposite mode is active, so clicking
    // switches the mode and the menu re-renders.
    reg("cube.setFilenameKeep", () => setBool("filename.uuid", false)),
    reg("cube.setFilenameRandom", () => setBool("filename.uuid", true)),
    reg("cube.setFormatWebp", () => setBool("webp.convert", true)),
    reg("cube.setFormatKeep", () => setBool("webp.convert", false)),

    reg("cube.openSettings", async () => {
      await vscode.commands.executeCommand(
        "workbench.action.openSettings",
        `@ext:${ctx.context.extension.id}`,
      );
    }),
  ];
}
