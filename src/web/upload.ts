import * as vscode from "vscode";
import { CubeClient } from "./api";
import { escapeRegExp } from "./util";
import { CubeTreeProvider } from "./tree";

export function getPrefs(): { convertWebp: boolean; useUuid: boolean } {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  return {
    convertWebp: cfg.get<boolean>("convertWebp", true),
    useUuid: cfg.get<boolean>("useUuid", false),
  };
}

export function webpConvertibleRegex(): RegExp {
  const exts = vscode.workspace
    .getConfiguration("cube-oss")
    .get<string[]>("webpConvertible") ?? [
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
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t(
          "Cube: Uploading to {0}",
          `${bucket}${location ? "/" + location : ""}`,
        ),
        cancellable: false,
      },
      async (progress) => {
        const step = 100 / uris.length;
        const { convertWebp, useUuid } = getPrefs();
        const regex = webpConvertibleRegex();
        for (const uri of uris) {
          const name = uri.path.split("/").pop() ?? "file";
          progress.report({ message: name });
          await client.upload(
            bucket,
            location,
            name,
            await vscode.workspace.fs.readFile(uri),
            { convertWebp: convertWebp && regex.test(name), useUuid },
          );
          progress.report({ increment: step });
        }
      },
    );
  } finally {
    tree.invalidate(bucket, location);
    onInvalidate?.(bucket, location);
  }
  await vscode.window.showInformationMessage(
    vscode.l10n.t(
      "Cube: Uploaded {0} files to {1}.",
      uris.length,
      `${bucket}${location ? "/" + location : ""}`,
    ),
  );
}
