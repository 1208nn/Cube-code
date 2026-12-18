import * as vscode from "vscode";
import { getDefaultBucketRef } from "../state";
import type { CubeNode } from "../tree";
import { fileItems, uploadFiles } from "../upload";
import { type CommandContext, type Dest } from "./shared";

export function registerUploadCommands(
  ctx: CommandContext,
): vscode.Disposable[] {
  const { reg, registry, backendFor, pickBackend, tree, fs } = ctx;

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

  return [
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
  ];
}
