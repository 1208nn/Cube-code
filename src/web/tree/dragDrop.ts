import * as vscode from "vscode";
import type { BackendRegistry } from "../backends/registry";
import type { CubeFileSystemProvider } from "../fs/provider";
import type { UploadItem } from "../upload";
import { fileItems, uploadFiles } from "../upload";
import { parentLocation } from "../util";
import type { CubeNode } from "./types";
import { nodeKey, nodeUriString } from "./types";
import type { CubeTreeProvider } from "./provider";

// Drop => upload; drag from tree => real files the OS can save anywhere.
export class CubeDragDropController implements vscode.TreeDragAndDropController<CubeNode> {
  private static readonly TREE_MIME = "application/vnd.code.tree.cubeexplorer";
  readonly dragMimeTypes: readonly string[] = [
    "text/uri-list",
    CubeDragDropController.TREE_MIME,
  ];
  readonly dropMimeTypes: readonly string[] = [
    "text/uri-list",
    "files",
    CubeDragDropController.TREE_MIME,
  ];

  constructor(
    private readonly registry: BackendRegistry,
    private readonly tree: CubeTreeProvider,
    private readonly fs: CubeFileSystemProvider,
  ) {}

  // #region Drop (upload)
  async handleDrop(
    target: CubeNode | undefined,
    dataTransfer: vscode.DataTransfer,
    token: vscode.CancellationToken,
  ): Promise<void> {
    // Our own drag is not an upload; a backend group is not an upload target.
    if (dataTransfer.get(CubeDragDropController.TREE_MIME)) return;
    if (!target || target.kind === "backend") {
      await vscode.window.showWarningMessage(
        vscode.l10n.t(
          "Cube: Drop files onto a bucket, folder, or file to upload.",
        ),
      );
      return;
    }
    const { backendId, bucket } = target;
    const location =
      target.kind === "file"
        ? parentLocation(nodeKey(target))
        : target.kind === "dir"
          ? target.key.replace(/\/$/, "")
          : "";

    const files: UploadItem[] = [];
    // Both sources can carry the same items; keep the first copy.
    const seenNames = new Set<string>();

    const uriItem = dataTransfer.get("text/uri-list");
    const uris: vscode.Uri[] = [];
    if (uriItem) {
      const text = await uriItem.asString();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const uri = vscode.Uri.parse(trimmed);
        if (uri.scheme === "file" || uri.scheme === "vscode-remote")
          uris.push(uri);
      }
    }
    files.push(...fileItems(uris));
    for (const { name } of files) seenNames.add(name);

    // OS drag into a web host: browser File objects. Skip non-file mimes so
    // the uri-list string isn't treated as a file.
    for (const [mime, item] of dataTransfer) {
      if (mime === "text/uri-list") continue;
      const file = item.asFile();
      if (file && !seenNames.has(file.name)) {
        seenNames.add(file.name);
        files.push({ name: file.name, read: async () => file.data() });
      }
    }

    if (!files.length) return;

    const backend = this.registry.get(backendId);
    if (!backend) return;

    await uploadFiles(
      backend,
      this.tree,
      bucket,
      location,
      files,
      (b, bk, l) => this.fs.invalidate(b, bk, l),
      token,
    );
  }

  // #endregion

  // #region Drag (download)
  // vscode.DataTransferFile can't be created by extensions (verified), so
  // OS-level drag-to-save isn't possible; cube:// drops in the editor work.
  handleDrag(
    source: readonly CubeNode[],
    dataTransfer: vscode.DataTransfer,
  ): void {
    // Set minimal data first; a rejected handleDrag aborts the drag.
    dataTransfer.set(
      CubeDragDropController.TREE_MIME,
      new vscode.DataTransferItem(source),
    );
    const uriList = source.map(nodeUriString).join("\r\n");
    if (uriList)
      dataTransfer.set("text/uri-list", new vscode.DataTransferItem(uriList));
  }
  // #endregion
}
