import * as vscode from "vscode";
import type { BackendRegistry } from "../backends/registry";
import type { Invalidate } from "../types";
import { fileItems, uploadFiles, type UploadItem } from "../upload";
import { parentLocation } from "../util";
import type { CubeNode } from "./types";
import { nodeUriString } from "./types";

const { t } = vscode.l10n;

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
    private readonly invalidate: Invalidate,
  ) {}

  // #region Drop (upload)
  async handleDrop(
    target: CubeNode | undefined,
    dataTransfer: vscode.DataTransfer,
    token: vscode.CancellationToken,
  ): Promise<void> {
    // Our own drag is not an upload; a backend group is not an upload target.
    if (dataTransfer.get(CubeDragDropController.TREE_MIME)) return;
    if (!target || target.kind === "backend" || target.kind === "more") {
      await vscode.window.showWarningMessage(
        t("Cube: Drop files onto a bucket, folder, or file to upload."),
      );
      return;
    }
    const { backendId, bucket } = target;
    const location =
      target.kind === "file"
        ? parentLocation(target.key)
        : target.kind === "dir"
          ? target.key.replace(/\/$/, "")
          : "";

    const files: UploadItem[] = [];
    const uriItem = dataTransfer.get("text/uri-list");
    if (uriItem)
      for (const line of (await uriItem.asString()).split(/\r?\n/)) {
        const uri = vscode.Uri.parse(line.trim());
        if (uri.scheme === "file" || uri.scheme === "vscode-remote")
          files.push(...fileItems([uri]));
      }

    // OS drag into a web host: browser File objects.
    for (const [mime, item] of dataTransfer) {
      if (mime === "text/uri-list") continue;
      const file = item.asFile();
      if (file) files.push({ name: file.name, read: async () => file.data() });
    }

    if (!files.length) return;

    const backend = this.registry.get(backendId);
    if (!backend) return;

    await uploadFiles(backend, bucket, location, files, this.invalidate, token);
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
    const uriList = source
      .filter((n) => n.kind !== "more")
      .map(nodeUriString)
      .join("\r\n");
    if (uriList)
      dataTransfer.set("text/uri-list", new vscode.DataTransferItem(uriList));
  }
  // #endregion
}
