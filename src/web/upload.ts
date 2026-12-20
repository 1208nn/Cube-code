import * as vscode from "vscode";
import type { StorageBackend } from "./types";
import {
  abortSignal,
  escapeRegExp,
  withFileProgress,
  withTransfer,
} from "./util";
import type { CubeTreeProvider } from "./tree/provider";

const { t } = vscode.l10n;

export function getPrefs(): { convertWebp: boolean; useUuid: boolean } {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  return {
    convertWebp: cfg.get<boolean>("webp.convert", true),
    useUuid: cfg.get<boolean>("filename.uuid", false),
  };
}

export function webpConvertibleRegex(): RegExp {
  const raw = vscode.workspace
    .getConfiguration("cube-oss")
    .get<unknown>("webp.extensions");
  const exts = Array.isArray(raw)
    ? raw.filter((e): e is string => typeof e === "string")
    : [".jpg", ".jpeg", ".png", ".gif", ".tif", ".tiff", ".bmp"];
  const parts = exts
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .map((ext) => escapeRegExp(ext.startsWith(".") ? ext : `.${ext}`));
  // An empty whitelist must match nothing, not everything.
  return parts.length ? new RegExp(`(${parts.join("|")})$`, "i") : /$^/;
}

export const fileItems = (uris: readonly vscode.Uri[]) =>
  uris.map((uri) => ({
    name: uri.path.split("/").pop() ?? "file",
    read: async () => vscode.workspace.fs.readFile(uri),
  }));

export interface UploadItem {
  name: string;
  read: () => Promise<Uint8Array>;
}

export async function uploadFiles(
  client: StorageBackend,
  tree: CubeTreeProvider,
  bucket: string,
  location: string,
  items: UploadItem[],
  onInvalidate: (backendId: string, bucket: string, location: string) => void,
  token?: vscode.CancellationToken,
): Promise<void> {
  const prefs = getPrefs();
  const dest = `${bucket}${location ? `/${location}` : ""}`;
  let done: boolean;
  try {
    done = await withTransfer(
      t("Cube: Uploading to {0}", dest),
      async (progress, progressToken) => {
        const signal = abortSignal(token, progressToken);
        const regex = webpConvertibleRegex();
        return withFileProgress(
          progress,
          items,
          (item) => item.name,
          async (item, name, onProgress) => {
            if (signal.aborted) return false;
            await client.upload(
              bucket,
              location,
              name,
              await item.read(),
              {
                convertWebp: prefs.convertWebp && regex.test(name),
                useUuid: prefs.useUuid,
              },
              onProgress,
              signal,
            );
            return true;
          },
        );
      },
    );
  } finally {
    tree.invalidate(client.id, bucket, location);
    onInvalidate(client.id, bucket, location);
  }
  if (done)
    await vscode.window.showInformationMessage(
      t("Cube: Uploaded {0} files to {1}.", items.length, dest),
    );
}
