import * as vscode from "vscode";
import { joinKey } from "../util";
import { getDefaultBucketRef } from "../state";
import type { CubeNode } from "../tree";
import { fileItems, uploadFiles } from "../upload";
import { type CommandContext, type Dest } from "./shared";

const { t } = vscode.l10n;

export function registerUploadCommands(
  ctx: CommandContext,
): vscode.Disposable[] {
  const { reg, registry, backendFor, pickBackend, invalidate } = ctx;

  const resolveBucketLocation = async (
    node: CubeNode | undefined,
  ): Promise<Dest | undefined> => {
    if (node && (node.kind === "bucket" || node.kind === "dir"))
      return {
        backendId: node.backendId,
        bucket: node.bucket,
        location: node.kind === "dir" ? node.key.replace(/\/$/, "") : "",
      };

    const def = getDefaultBucketRef();
    const resolved = def && registry.resolveBucketRef(def);
    if (resolved) return { ...resolved, location: "" };

    const backend = await pickBackend();
    if (!backend) return undefined;
    const bucket = await vscode.window.showQuickPick(
      await backendFor(backend.id).listBuckets(),
      { title: t("Cube: Select a bucket") },
    );
    if (!bucket) return undefined;
    return { backendId: backend.id, bucket, location: "" };
  };

  const uploadLocal = (
    { backendId, bucket, location }: Dest,
    uris: vscode.Uri[],
  ): Promise<void> =>
    uploadFiles(
      backendFor(backendId),
      bucket,
      location,
      fileItems(uris),
      invalidate,
    );

  const pickLocalFiles = (title: string) =>
    vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: t("Upload"),
      title,
    });

  return [
    reg("cube.uploadFile", async (node?: CubeNode) => {
      const resolved = await resolveBucketLocation(node);
      if (!resolved) return;
      const uris = await pickLocalFiles(
        t("Upload to {0}", joinKey(resolved.bucket, resolved.location)),
      );
      if (!uris?.length) return;
      await uploadLocal(resolved, uris);
    }),

    // Backend has no mkdir; the folder is created by uploading into its path.
    reg("cube.newFolder", async (node?: CubeNode) => {
      const resolved = await resolveBucketLocation(node);
      if (!resolved) return;
      const base = joinKey(resolved.bucket, resolved.location);
      const name = await vscode.window.showInputBox({
        title: t("Cube: New Folder"),
        prompt: t(
          "Create a folder under {0} (created with the uploaded files)",
          `${base}/`,
        ),
        validateInput: (v) => {
          if (!v.trim()) return t("Folder name cannot be empty");
          if (/[/\\]/.test(v)) return t("Folder name cannot contain / or \\");
          return undefined;
        },
      });
      if (name === undefined) return;
      const location = joinKey(resolved.location, name.trim());
      const uris = await pickLocalFiles(
        t("Upload to new folder {0}", `${resolved.bucket}/${location}`),
      );
      if (!uris?.length) return;
      await uploadLocal({ ...resolved, location }, uris);
    }),
  ];
}
