import * as vscode from "vscode";
import {
  getDefaultBackend,
  getDefaultBucketRef,
  setContext,
  updateSetting,
  workspaceTarget,
} from "../state";
import type { S3Credentials } from "../backends/sigv4";
import type { CubeNode } from "../tree";
import { confirmModal, type CommandContext } from "./shared";

const { t } = vscode.l10n;

// Single-view containers render only TreeView.title and ignore description.
const syncDefaultBucket = (ctx: CommandContext) => {
  const { registry, treeView } = ctx;
  const viewTitle = treeView.title;
  const run = () => {
    const ref = getDefaultBucketRef();
    const resolved = ref && registry.resolveBucketRef(ref);
    const backend = resolved ? undefined : getDefaultBackend();
    treeView.title = resolved?.bucket ?? backend?.name ?? viewTitle;
    setContext("cube-oss.hasDefaultBucket", Boolean(resolved ?? backend));
  };
  run();
  ctx.context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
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

  const pickBackendTarget = async (node?: CubeNode) =>
    node?.kind === "backend"
      ? registry.list().find((b) => b.id === node.backendId)
      : await pickBackend();

  const pickBackendOrAdd = async (pick = pickBackend) => {
    if (!registry.list().length) {
      await vscode.commands.executeCommand("cube.addBackend");
      return undefined;
    }
    return pick();
  };

  // #region Input helpers
  const ask = (options: vscode.InputBoxOptions) =>
    vscode.window.showInputBox({ ignoreFocusOut: true, ...options });

  const askApiKey = (name: string) =>
    ask({
      title: t("Cube: Set API Key"),
      prompt: t("Enter the API key for backend {0}", name),
      password: true,
    });

  const askUrl = (title: string, isS3: boolean, value?: string) =>
    ask({
      title,
      prompt: isS3
        ? t("S3-compatible endpoint URL, e.g. https://s3.example.com")
        : t("Cube OSS backend URL, e.g. https://oss.example.com"),
      ...(value !== undefined && { value }),
      validateInput: (v) => (v.trim() ? undefined : t("URL cannot be empty")),
    });

  const askS3Credentials = async (
    name: string,
  ): Promise<S3Credentials | undefined> => {
    const fields = [
      {
        prompt: t("Enter the S3 access key ID for backend {0}", name),
        emptyError: t("The access key ID cannot be empty"),
      },
      {
        prompt: t("Enter the S3 secret access key for backend {0}", name),
        password: true,
        emptyError: t("The secret access key cannot be empty"),
      },
      {
        prompt: t("S3 session token for {0}; leave empty if not used", name),
        password: true,
      },
    ];
    const values: string[] = [];
    for (const { prompt, password, emptyError } of fields) {
      const v = await ask({
        title: t("Cube: Set API Key"),
        prompt,
        password,
        validateInput: emptyError
          ? (s) => (s.trim() ? undefined : emptyError)
          : undefined,
      });
      if (v === undefined || (emptyError && !v.trim())) return undefined;
      values.push(v.trim());
    }
    const [accessKeyId, secretAccessKey, sessionToken] = values;
    return {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken && { sessionToken }),
    };
  };

  // #endregion

  // #region Backend commands
  return [
    reg("cube.setApiKey", async () => {
      const backend = await pickBackendOrAdd();
      if (!backend) return;
      if (backend.type === "s3") {
        const creds = await askS3Credentials(backend.name);
        if (!creds) return;
        await registry.setS3Credentials(backend.id, creds);
      } else {
        const key = await askApiKey(backend.name);
        if (key === undefined) return;
        await registry.setApiKey(backend.id, key.trim());
      }
      await refreshAndNotify(t("Cube: API key saved."));
    }),

    reg("cube.clearApiKey", async () => {
      const backend = await pickBackend();
      if (!backend) return;
      if (backend.type === "s3") await registry.clearS3Credentials(backend.id);
      else await registry.clearApiKey(backend.id);
      await refreshAndNotify(t("Cube: API key cleared."));
    }),

    reg("cube.setApiUrl", async () => {
      const backend = await pickBackendOrAdd();
      if (!backend) return;
      const url = await askUrl(
        t("Cube: Set API URL"),
        backend.type === "s3",
        backend.url,
      );
      if (!url?.trim()) return;
      await registry.updateBackend(backend.id, url.trim());
      await refreshAndNotify(t("Cube: API URL saved."));
    }),

    reg("cube.setCdnUrl", async (node?: CubeNode) => {
      const backend = await pickBackendOrAdd(() => pickBackendTarget(node));
      if (!backend) return;
      // Public S3 URLs are always path-style off the endpoint; no CDN slot.
      if (backend.type === "s3") {
        void vscode.window.showInformationMessage(
          t("CDN URLs apply to Cube backends only."),
        );
        return;
      }
      const cdn = await ask({
        title: t("Cube: Set CDN URL"),
        prompt: t(
          "CDN URL for {0}, e.g. https://cdn.example.com; leave empty to disable",
          backend.name,
        ),
        value: backend.cdn ?? "",
        validateInput: (v) =>
          v.trim() && !/^https?:\/\//i.test(v.trim())
            ? t("URL must start with http:// or https://")
            : undefined,
      });
      if (cdn === undefined) return;
      await registry.setCdnUrl(backend.id, cdn);
      await refreshAndNotify(t("Cube: CDN URL saved."));
    }),

    reg("cube.addBackend", async () => {
      const type = await vscode.window.showQuickPick(
        [
          {
            label: t("Cube OSS"),
            detail: t("Uses API key authentication"),
            value: "cube" as const,
          },
          {
            label: t("S3-compatible"),
            detail: t("Any S3-compatible endpoint (MinIO, Cloudflare R2, OSS)"),
            value: "s3" as const,
          },
        ],
        {
          title: t("Cube: Add Backend"),
          placeHolder: t("Backend type"),
          ignoreFocusOut: true,
        },
      );
      if (!type) return;

      const isS3 = type.value === "s3";
      const url = await askUrl(t("Cube: Add Backend"), isS3);
      if (!url?.trim()) return;

      if (!isS3) {
        // The first backend's key comes from the walkthrough / tree welcome.
        const first = registry.list().length === 0;
        const backend = await registry.addBackend(url);
        const key = first ? undefined : await askApiKey(backend.name);
        if (key?.trim()) await registry.setApiKey(backend.id, key.trim());
        await refreshAndNotify(t("Cube: Backend {0} added.", backend.name));
        return;
      }

      const region = await ask({
        title: t("Cube: Add Backend"),
        prompt: t("S3 region, e.g. us-east-1"),
        value: "us-east-1",
        validateInput: (v) =>
          v.trim() ? undefined : t("Region cannot be empty"),
      });
      if (!region?.trim()) return;
      const creds = await askS3Credentials(url);
      if (!creds) return;
      const backend = await registry.addBackend(url, "s3", region);
      await registry.setS3Credentials(backend.id, creds);
      await refreshAndNotify(t("Cube: Backend {0} added.", backend.name));
    }),

    reg("cube.removeBackend", async (node?: CubeNode) => {
      const target = await pickBackendTarget(node);
      if (!target) return;
      const confirm = await confirmModal(
        t("Remove backend {0}? Its API key is deleted too.", target.name),
        t("Remove"),
      );
      if (!confirm) return;
      await registry.removeBackend(target.id);
      await refreshAndNotify(t("Cube: Backend {0} removed.", target.name));
    }),

    reg("cube.renameBackend", async (node?: CubeNode) => {
      const target = await pickBackendTarget(node);
      if (!target) return;
      const name = (
        await ask({
          title: t("Cube: Rename Backend"),
          prompt: t("New display name for {0}", target.name),
          value: target.name,
          validateInput: (v) =>
            v.trim() &&
            registry
              .list()
              .some((b) => b.name === v.trim() && b.id !== target.id)
              ? t("A backend with this name already exists")
              : undefined,
        })
      )?.trim();
      if (!name || name === target.name) return;
      await registry.renameBackend(target.id, name);
      await refreshAndNotify(t("Cube: Backend {0} renamed.", name));
    }),

    reg("cube.setDefaultBackend", async (node?: CubeNode) => {
      const target = await pickBackendTarget(node);
      if (!target) return;
      // The old default bucket belongs to the previous backend; drop it.
      await updateSetting("default.backend", target.name, workspaceTarget());
      await updateSetting("default.bucket", undefined, workspaceTarget());
      await refreshAndNotify(
        t("Cube: {0} is now the default backend.", target.name),
      );
    }),

    reg("cube.refresh", () => tree.refresh()),
  ];
  // #endregion
}

// #region Settings toggles
export function registerSettingsCommands(
  ctx: CommandContext,
): vscode.Disposable[] {
  const { reg } = ctx;
  return [
    reg("cube.setFilenameKeep", () => updateSetting("filename.uuid", false)),
    reg("cube.setFilenameRandom", () => updateSetting("filename.uuid", true)),
    reg("cube.setFormatWebp", () => updateSetting("webp.convert", true)),
    reg("cube.setFormatKeep", () => updateSetting("webp.convert", false)),

    reg("cube.openSettings", () =>
      vscode.commands.executeCommand(
        "workbench.action.openSettings",
        `@ext:${ctx.context.extension.id}`,
      ),
    ),
  ];
}
// #endregion
