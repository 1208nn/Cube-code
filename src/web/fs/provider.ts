import * as vscode from "vscode";
import { ApiError, CubeClient, FileMeta } from "../api";

// #region Helpers
interface ParsedUri {
  bucket: string;
  key: string;
}

// Uri.authority/path are already decoded; decoding again breaks literal '%'.
const parseUri = (uri: vscode.Uri): ParsedUri => ({
  bucket: uri.authority,
  key: uri.path.replace(/^\//, ""),
});

function parentLocation(key: string): string {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? "" : key.slice(0, idx);
}

function baseName(key: string): string {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? key : key.slice(idx + 1);
}

/** Shared stat returned for any virtual directory node. */
const DIR_STAT: vscode.FileStat = {
  type: vscode.FileType.Directory,
  ctime: 0,
  mtime: 0,
  size: 0,
};

// `cube://{bucket}/{key}`: reads use the public URL, saves re-upload.
// The backend has no folder create/rename/delete APIs.
// #endregion

export class CubeFileSystemProvider implements vscode.FileSystemProvider {
  private readonly _onDidChangeFile = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  readonly onDidChangeFile = this._onDidChangeFile.event;

  private readonly dirCache = new Map<string, FileMeta[]>();

  // writeFile returns immediately and uploads in the background; an overwrite
  // prompt, if needed, happens during that upload.
  private readonly pendingWrites = new Map<
    string,
    { uri: vscode.Uri; content: Uint8Array }
  >();
  private readonly flushing = new Set<string>();

  constructor(
    private readonly client: CubeClient,
    private readonly onMutated: (bucket: string, location: string) => void,
  ) {}

  register(): vscode.Disposable {
    // Closing the editor discards an unconfirmed draft.
    return vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === "cube") this.cancelPending(doc.uri);
    });
  }

  cancelPending(uri: vscode.Uri): void {
    this.pendingWrites.delete(uri.toString());
  }

  invalidateAll(): void {
    this.dirCache.clear();
  }

  invalidate(bucket: string, location: string): void {
    this.dirCache.delete(`${bucket}::${location}`);
  }

  watch(
    _uri: vscode.Uri,
    _options: { recursive: boolean; excludes: string[] },
  ): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  private async listFilesCached(
    bucket: string,
    location: string,
  ): Promise<FileMeta[]> {
    const cacheKey = `${bucket}::${location}`;
    let metas = this.dirCache.get(cacheKey);
    if (!metas) {
      metas = await this.client.listFiles(bucket, location);
      this.dirCache.set(cacheKey, metas);
    }
    return metas;
  }

  private touch(bucket: string, location: string): void {
    this.dirCache.delete(`${bucket}::${location}`);
    this.onMutated(bucket, location);
  }

  // #region Read
  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { bucket, key } = parseUri(uri);
    if (!bucket) return DIR_STAT;
    if (!key || key.endsWith("/")) {
      if (!key) {
        const buckets = await this.client.listBuckets();
        if (!buckets.includes(bucket))
          throw vscode.FileSystemError.FileNotFound(uri);
        return DIR_STAT;
      }
      await this.listFilesCached(bucket, key.replace(/\/$/, ""));
      return DIR_STAT;
    }
    const location = parentLocation(key);
    const findMeta = (ms: FileMeta[]) =>
      ms.find((m) => m.object_key === key || m.name === baseName(key));
    let meta = findMeta(await this.listFilesCached(bucket, location));
    if (!meta) {
      // Other commands invalidate the tree cache, not ours — retry once.
      this.dirCache.delete(`${bucket}::${location}`);
      meta = findMeta(await this.listFilesCached(bucket, location));
    }
    if (!meta) throw vscode.FileSystemError.FileNotFound(uri);
    if (meta.type === "dir") return DIR_STAT;
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: meta.last_modified ? Date.parse(meta.last_modified) || 0 : 0,
      size: meta.size ?? 0,
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const { bucket, key } = parseUri(uri);
    const metas = await this.listFilesCached(bucket, key.replace(/\/$/, ""));
    return metas.map((m) => [
      m.name,
      m.type === "dir" ? vscode.FileType.Directory : vscode.FileType.File,
    ]);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { bucket, key } = parseUri(uri);
    if (!key || key.endsWith("/"))
      throw vscode.FileSystemError.FileIsADirectory(uri);
    return this.client.download(bucket, key);
  }

  // #endregion

  // #region Write
  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    _options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const { key } = parseUri(uri);
    if (!key || key.endsWith("/"))
      throw vscode.FileSystemError.FileIsADirectory(uri);
    const pendingKey = uri.toString();
    this.pendingWrites.set(pendingKey, { uri, content });
    if (this.flushing.has(pendingKey)) return;
    this.flushing.add(pendingKey);
    void this.flushPending(pendingKey)
      .catch((e: unknown) => {
        void vscode.window.showErrorMessage(
          vscode.l10n.t(
            "Cube: {0} Changes are still staged; edit and save again to retry.",
            e instanceof Error ? e.message : String(e),
          ),
        );
      })
      .finally(() => this.flushing.delete(pendingKey));
  }

  private async flushPending(pendingKey: string): Promise<void> {
    const entry = this.pendingWrites.get(pendingKey);
    if (!entry) return;
    const { bucket, key: objKey } = parseUri(entry.uri);
    const location = parentLocation(objKey);
    const fileName = baseName(objKey);

    while (true) {
      const latest = this.pendingWrites.get(pendingKey);
      if (!latest) return;
      try {
        await this.client.upload(bucket, location, fileName, latest.content, {
          convertWebp: false,
          useUuid: false,
        });
      } catch (e) {
        if (!(e instanceof ApiError && /已存在|exists/i.test(e.message)))
          throw e;
        const overwriteLabel = vscode.l10n.t("Force Overwrite");
        const choice = await vscode.window.showInformationMessage(
          vscode.l10n.t(
            "File already exists: {0}\nForce overwrite (delete and re-upload)?",
            fileName,
          ),
          { modal: false },
          overwriteLabel,
          vscode.l10n.t("Cancel"),
        );
        if (!this.pendingWrites.has(pendingKey)) return;
        if (choice !== overwriteLabel) {
          await vscode.window.showInformationMessage(
            vscode.l10n.t(
              "Cube: Overwrite cancelled; changes are still staged.",
            ),
          );
          return;
        }
        await this.client.delete(bucket, objKey);
        continue;
      }
      // A save during the upload replaced the draft; re-upload the latest.
      if (this.pendingWrites.get(pendingKey) !== latest) continue;
      break;
    }

    // An in-progress upload completes even if the editor closes; closing only
    // cancels an unconfirmed overwrite prompt (handled above).
    this.pendingWrites.delete(pendingKey);
    this.touch(bucket, location);
    this._onDidChangeFile.fire([
      { type: vscode.FileChangeType.Changed, uri: entry.uri },
    ]);
    void vscode.window.showInformationMessage(
      vscode.l10n.t("Cube: Saved to OSS."),
    );
  }

  // #endregion

  // #region Mutations
  async delete(
    uri: vscode.Uri,
    _options: { recursive: boolean },
  ): Promise<void> {
    const { bucket, key } = parseUri(uri);
    if (!key || key.endsWith("/"))
      throw vscode.FileSystemError.NoPermissions(
        vscode.l10n.t("Deleting folders is not supported by Cube OSS"),
      );

    await this.client.delete(bucket, key);
    this.touch(bucket, parentLocation(key));
    this._onDidChangeFile.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  createDirectory(_uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(
      vscode.l10n.t(
        "Folders are created implicitly by the upload location; upload a file into a new folder path instead",
      ),
    );
  }

  rename(
    _oldUri: vscode.Uri,
    _newUri: vscode.Uri,
    _options: { overwrite: boolean },
  ): void {
    throw vscode.FileSystemError.NoPermissions(
      vscode.l10n.t("Renaming is not supported by Cube OSS"),
    );
  }
  // #endregion
}
