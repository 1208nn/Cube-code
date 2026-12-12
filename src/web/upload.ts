import * as vscode from "vscode";
import { CubeClient } from "./api";
import {
  abortSignal,
  escapeRegExp,
  withFileProgress,
  withTransfer,
} from "./util";
import { CubeTreeProvider } from "./tree";

export function getPrefs(): { convertWebp: boolean; useUuid: boolean } {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  return {
    convertWebp: cfg.get<boolean>("webp.convert", true),
    useUuid: cfg.get<boolean>("filename.uuid", false),
  };
}

export function webpConvertibleRegex(): RegExp {
  const exts = vscode.workspace
    .getConfiguration("cube-oss")
    .get<string[]>("webp.extensions") ?? [
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".tif",
    ".tiff",
    ".bmp",
  ];
  const parts = exts.map((e) => {
    const ext = e.trim().toLowerCase();
    return escapeRegExp(ext.startsWith(".") ? ext : "." + ext);
  });
  return new RegExp(`(${parts.join("|")})$`, "i");
}

export async function uploadFiles(
  client: CubeClient,
  tree: CubeTreeProvider,
  bucket: string,
  location: string,
  uris: vscode.Uri[],
  onInvalidate?: (bucket: string, location: string) => void,
): Promise<void> {
  let done: boolean;
  try {
    done = await withTransfer(
      vscode.l10n.t(
        "Cube: Uploading to {0}",
        `${bucket}${location ? "/" + location : ""}`,
      ),
      async (progress, token) => {
        const signal = abortSignal(token);
        const { convertWebp, useUuid } = getPrefs();
        const regex = webpConvertibleRegex();
        return withFileProgress(
          progress,
          uris,
          (uri) => uri.path.split("/").pop() ?? "file",
          async (uri, name, onProgress) => {
            await client.upload(
              bucket,
              location,
              name,
              await vscode.workspace.fs.readFile(uri),
              { convertWebp: convertWebp && regex.test(name), useUuid },
              onProgress,
              signal,
            );
            return true;
          },
        );
      },
    );
  } finally {
    tree.invalidate(bucket, location);
    onInvalidate?.(bucket, location);
  }
  if (done)
    await vscode.window.showInformationMessage(
      vscode.l10n.t(
        "Cube: Uploaded {0} files to {1}.",
        uris.length,
        `${bucket}${location ? "/" + location : ""}`,
      ),
    );
}
