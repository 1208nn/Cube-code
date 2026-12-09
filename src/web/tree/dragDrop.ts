import * as vscode from "vscode";
import { CubeClient } from "../api";
import { CubeFileSystemProvider } from "../fs/provider";
import { getPrefs, webpConvertibleRegex } from "../upload";
import { abortSignal, withFileProgress, withTransfer } from "../util";
import { CubeNode, nodeKey, nodeUriString } from "./types";
import { CubeTreeProvider } from "./provider";

/** A file item to be uploaded via drag-and-drop. */
interface DroppedFile {
  name: string;
  read: () => Promise<Uint8Array>;
}

// Drop => upload; drag from tree => real files the OS can save anywhere.
export class CubeDragDropController implements vscode.TreeDragAndDropController<CubeNode> {
  private static readonly TREE_MIME = "application/vnd.code.tree.cubeexplorer";
  readonly dragMimeTypes: readonly string[] = [
    "files",
    "text/uri-list",
    CubeDragDropController.TREE_MIME,
  ];
  readonly dropMimeTypes: readonly string[] = [
    "text/uri-list",
    "files",
    CubeDragDropController.TREE_MIME,
  ];

  constructor(
    private readonly client: CubeClient,
    private readonly tree: CubeTreeProvider,
    private readonly fs: CubeFileSystemProvider,
  ) {}

  // #region Drop (upload)
  async handleDrop(
    target: CubeNode | undefined,
    dataTransfer: vscode.DataTransfer,
    token: vscode.CancellationToken,
  ): Promise<void> {
    // Our own drag is not an upload.
    if (dataTransfer.get(CubeDragDropController.TREE_MIME)) return;
    if (!target) {
      await vscode.window.showWarningMessage(
        vscode.l10n.t(
          "Cube: Drop files onto a bucket, folder, or file to upload.",
        ),
      );
      return;
    }
    const bucket = target.bucket;
    let location: string;
    if (target.kind === "file") {
      const key = nodeKey(target);
      location = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "";
    } else if (target.kind === "dir") location = target.path.replace(/\/$/, "");
    else location = "";

    const files: DroppedFile[] = [];
    // Both sources can carry the same items; keep the first copy.
    const seenNames = new Set<string>();

    // VS Code Explorer / desktop: uri-list.
    const uriItem = dataTransfer.get("text/uri-list");
    if (uriItem) {
      const text = await uriItem.asString();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const uri = vscode.Uri.parse(trimmed);
        if (uri.scheme === "file" || uri.scheme === "vscode-remote") {
          const name = uri.path.split("/").pop() ?? "file";
          seenNames.add(name);
          files.push({
            name,
            read: async () => vscode.workspace.fs.readFile(uri),
          });
        }
      }
    }

    // OS drag into a web host: browser File objects. Skip non-file mimes so
    // the uri-list string isn't treated as a file.
    const skipMimes = new Set([
      "text/uri-list",
      CubeDragDropController.TREE_MIME,
    ]);
    for (const [mime, item] of dataTransfer) {
      if (skipMimes.has(mime)) continue;
      const file = item.asFile();
      if (file && !seenNames.has(file.name)) {
        seenNames.add(file.name);
        files.push({ name: file.name, read: async () => file.data() });
      }
    }

    if (!files.length) return;

    const { convertWebp, useUuid } = getPrefs();
    const webpRegex = webpConvertibleRegex();

    let uploaded = 0;
    const done = await withTransfer(
      vscode.l10n.t(
        "Cube: Uploading to {0}",
        `${bucket}${location ? "/" + location : ""}`,
      ),
      async (progress, cancel) => {
        const signal = abortSignal(cancel);
        return withFileProgress(
          progress,
          files,
          (file) => file.name,
          async (file, name, onProgress) => {
            if (token.isCancellationRequested) return false;
            const data = await file.read();
            await this.client.upload(
              bucket,
              location,
              name,
              data,
              { convertWebp: convertWebp && webpRegex.test(name), useUuid },
              onProgress,
              signal,
            );
            uploaded++;
            return true;
          },
        );
      },
    );
    if (!uploaded) return;
    this.tree.invalidate(bucket, location);
    this.fs.invalidate(bucket, location);
    if (done)
      await vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Cube: Uploaded {0} files to {1}.",
          uploaded,
          `${bucket}${location ? "/" + location : ""}`,
        ),
      );
  }

  // #endregion

  // #region Drag (download)
  async handleDrag(
    source: readonly CubeNode[],
    dataTransfer: vscode.DataTransfer,
    token: vscode.CancellationToken,
  ): Promise<void> {
    if (token.isCancellationRequested) return;

    // Set minimal data first; a rejected handleDrag aborts the drag.
    dataTransfer.set(
      CubeDragDropController.TREE_MIME,
      new vscode.DataTransferItem(source),
    );
    const uriList = source.map(nodeUriString).join("\r\n");
    if (uriList)
      dataTransfer.set("text/uri-list", new vscode.DataTransferItem(uriList));

    const DTF = (vscode as any).DataTransferFile as
      | (new (
          data: Uint8Array | (() => Promise<Uint8Array>),
          name: string,
          uri?: vscode.Uri,
        ) => unknown)
      | undefined;
    if (!DTF) return;

    // A single file starts instantly; dirs/buckets need best-effort enumeration.
    const files: unknown[] = [];
    for (const node of source) {
      if (token.isCancellationRequested) return;
      if (node.kind === "file") {
        files.push(
          new DTF(
            () => this.client.download(node.bucket, nodeKey(node)),
            node.meta.name,
          ),
        );
        continue;
      }
      try {
        const collected: { bucket: string; key: string; name: string }[] = [];
        await this.collectFiles(node, collected, token);
        for (const f of collected)
          files.push(
            new DTF(() => this.client.download(f.bucket, f.key), f.name),
          );
      } catch {
        // Enumeration failed (e.g. offline): skip this node.
      }
    }
    if (files.length)
      dataTransfer.set("files", new vscode.DataTransferItem(files));
  }

  private async collectFiles(
    node: CubeNode,
    out: { bucket: string; key: string; name: string }[],
    token: vscode.CancellationToken,
  ): Promise<void> {
    if (token.isCancellationRequested) return;
    if (node.kind === "file") {
      out.push({
        bucket: node.bucket,
        key: nodeKey(node),
        name: node.meta.name,
      });
      return;
    }
    const location = node.kind === "bucket" ? "" : node.path.replace(/\/$/, "");
    const metas = await this.client.listFiles(node.bucket, location);
    for (const meta of metas) {
      if (token.isCancellationRequested) return;
      if (meta.type === "dir") {
        const childPath = location
          ? `${location}/${meta.name}/`
          : `${meta.name}/`;
        await this.collectFiles(
          { kind: "dir", bucket: node.bucket, path: childPath },
          out,
          token,
        );
      } else {
        const key =
          meta.object_key ??
          (location ? `${location}/${meta.name}` : meta.name);
        out.push({ bucket: node.bucket, key, name: meta.name });
      }
    }
  }
  // #endregion
}
