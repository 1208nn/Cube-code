import * as vscode from "vscode";
import type { Invalidate, StorageBackend } from "./types";
import {
  abortSignal,
  escapeRegExp,
  withFileProgress,
  withTransfer,
} from "./util";

const { t } = vscode.l10n;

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
    .get<string[]>("webp.extensions", []);
  const parts = exts
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .map((ext) => escapeRegExp(ext.startsWith(".") ? ext : `.${ext}`));
  // An empty whitelist must match nothing, not everything.
  return parts.length ? new RegExp(`(${parts.join("|")})$`, "i") : /$^/;
}

export const fileItems = (uris: readonly vscode.Uri[]) =>
  uris.map((uri) => ({
    name: uri.path.split("/").pop()!,
    read: async () => vscode.workspace.fs.readFile(uri),
  }));

export interface UploadItem {
  name: string;
  read: () => Promise<Uint8Array>;
}

export async function uploadFiles(
  client: StorageBackend,
  bucket: string,
  location: string,
  items: UploadItem[],
  invalidate: Invalidate,
  token?: vscode.CancellationToken,
): Promise<void> {
  const prefs = getPrefs();
  const dest = `${bucket}${location ? `/${location}` : ""}`;
  const done = await withTransfer(
    t("Cube: Uploading to {0}", dest),
    (progress, progressToken) => {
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
  ).finally(() => invalidate(client.id, bucket, location));
  if (done)
    await vscode.window.showInformationMessage(
      t("Cube: Uploaded {0} files to {1}.", items.length, dest),
    );
}
