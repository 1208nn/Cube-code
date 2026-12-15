import * as vscode from "vscode";
import type { FileMeta, StorageBackend } from "../api";
import { ApiError } from "../api";
import type { BackendRegistry } from "../backends";
import {
  cachedListing,
  dirCacheKey,
  invalidateDirCache,
  parentLocation,
} from "../util";

// #region Helpers
interface ParsedUri {
  backendId: string;
  bucket: string;
  key: string;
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

// `cube://{backendId}/{bucket}/{key}`: reads use the public URL, saves re-upload.
// The backend has no folder create/rename/delete APIs.
// #endregion

export class CubeFileSystemProvider implements vscode.FileSystemProvider {
  private readonly _onDidChangeFile = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  readonly onDidChangeFile = this._onDidChangeFile.event;

  private readonly dirCache = new Map<string, FileMeta[]>();

  // In-flight listings, so concurrent stat/readDirectory share one API call.
  private readonly inFlight = new Map<string, Promise<FileMeta[]>>();

  // Bumped on every invalidation; in-flight listings fetched before the bump
  // must not write their now-stale result back into dirCache.
  private dirEpoch = 0;

  // writeFile returns immediately and uploads in the background; an overwrite
  // prompt, if needed, happens during that upload.
  private readonly pendingWrites = new Map<
    string,
    { uri: vscode.Uri; content: Uint8Array }
  >();
  private readonly flushing = new Set<string>();

  constructor(
    private readonly registry: BackendRegistry,
    private readonly onMutated: (
      backendId: string,
      bucket: string,
      location: string,
    ) => void,
  ) {}

  register(): vscode.Disposable {
    // Closing the editor discards an unconfirmed draft.
    return vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === "cube")
        this.pendingWrites.delete(doc.uri.toString());
    });
  }

  invalidateAll(): void {
    this.dirEpoch++;
    this.dirCache.clear();
    this.inFlight.clear();
  }

  invalidate(backendId: string, bucket: string, location: string): void {
    this.dirEpoch++;
    invalidateDirCache(this.dirCache, backendId, bucket, location);
    this.inFlight.clear();
  }

  watch(
    _uri: vscode.Uri,
    _options: { recursive: boolean; excludes: string[] },
  ): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  // Uri.authority/path are already decoded; decoding again breaks literal '%'.
  // Invariant: authority is always a backend id (only nodeUriString/cubeUri produce URIs).
  private parse(uri: vscode.Uri): ParsedUri {
    const [bucket = "", ...rest] = uri.path.replace(/^\//, "").split("/");
    return { backendId: uri.authority, bucket, key: rest.join("/") };
  }

  private backend(uri: vscode.Uri): StorageBackend {
    const backend = this.registry.get(uri.authority);
    if (!backend) throw vscode.FileSystemError.FileNotFound(uri);
    return backend;
  }

  private listFilesCached(
    backendId: string,
    bucket: string,
    location: string,
  ): Promise<FileMeta[]> {
    return cachedListing(
      this.dirCache,
      this.inFlight,
      dirCacheKey(backendId, bucket, location),
      () => this.dirEpoch,
      async () => {
        const backend = this.registry.get(backendId);
        if (!backend) throw vscode.FileSystemError.FileNotFound();
        return backend.listFiles(bucket, location);
      },
    );
  }

  private touch(backendId: string, bucket: string, location: string): void {
    // Drop ancestors too: listings cached before a new subfolder existed stay stale.
    this.invalidate(backendId, bucket, location);
    this.onMutated(backendId, bucket, location);
  }

  // #region Read
  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { backendId, bucket, key } = this.parse(uri);
    if (!bucket) return DIR_STAT;
    if (!key) {
      const buckets = await this.backend(uri).listBuckets();
      if (!buckets.includes(bucket))
        throw vscode.FileSystemError.FileNotFound(uri);
      return DIR_STAT;
    }
    if (key.endsWith("/")) {
      // Folder level: let the backend's listing decide whether it exists —
      // a listing error surfaces as-is, never as FileNotFound.
      await this.listFilesCached(backendId, bucket, key.replace(/\/$/, ""));
      return DIR_STAT;
    }
    const location = parentLocation(key);
    const findMeta = (ms: FileMeta[]) =>
      ms.find((m) => m.object_key === key || m.name === baseName(key));
    let meta = findMeta(
      await this.listFilesCached(backendId, bucket, location),
    );
    if (!meta) {
      // Stale fs cache: commands only invalidate the tree's.
      this.dirCache.delete(dirCacheKey(backendId, bucket, location));
      meta = findMeta(await this.listFilesCached(backendId, bucket, location));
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
    const { backendId, bucket, key } = this.parse(uri);
    if (!bucket) {
      const buckets = await this.backend(uri).listBuckets();
      return buckets.map(
        (b) => [b, vscode.FileType.Directory] as [string, vscode.FileType],
      );
    }
    const metas = await this.listFilesCached(
      backendId,
      bucket,
      key.replace(/\/$/, ""),
    );
    return metas.map((m) => [
      m.name,
      m.type === "dir" ? vscode.FileType.Directory : vscode.FileType.File,
    ]);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { bucket, key } = this.parse(uri);
    if (!bucket || !key || key.endsWith("/"))
      throw vscode.FileSystemError.FileIsADirectory(uri);
    return (await this.backend(uri).download(bucket, key)).bytes;
  }

  // #endregion

  // #region Write
  // eslint-disable-next-line @typescript-eslint/require-await -- VS Code 接口要求返回 Promise，实际是 fire-and-forget
  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    _options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const { key } = this.parse(uri);
    if (!key || key.endsWith("/"))
      throw vscode.FileSystemError.FileIsADirectory(uri);
    const pendingKey = uri.toString();
    this.pendingWrites.set(pendingKey, { uri, content });
    if (this.flushing.has(pendingKey)) return;
    this.flushing.add(pendingKey);
    void this.flushPending(pendingKey, uri)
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

  private async flushPending(
    pendingKey: string,
    uri: vscode.Uri,
  ): Promise<void> {
    const { backendId, bucket, key: objKey } = this.parse(uri);
    const backend = this.backend(uri);
    const location = parentLocation(objKey);
    const fileName = baseName(objKey);
    const upload = (data: Uint8Array) =>
      backend.upload(bucket, location, fileName, data, {
        convertWebp: false,
        useUuid: false,
      });

    for (;;) {
      // Newest draft wins: a save during the upload replaces the content and
      // is uploaded by the next pass, so no edit is ever lost.
      const draft = this.pendingWrites.get(pendingKey);
      if (!draft) return;
      try {
        await upload(draft.content);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        // Only offer the destructive delete when the file actually exists;
        // any other server error (5xx, rate limit) is reported as-is.
        const metas = await backend.listFiles(bucket, location).catch(() => []);
        const exists = metas.some(
          (m) =>
            m.object_key === objKey ||
            (m.type !== "dir" && m.name === fileName),
        );
        if (!exists) throw e;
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
        await backend.delete(bucket, objKey);
        continue;
      }
      // Break when the uploaded draft is still the newest one, or when the
      // draft was dropped (editor closed) — the upload completed either way.
      const cur = this.pendingWrites.get(pendingKey);
      if (!cur || cur === draft) break;
    }

    // An in-progress upload completes even if the editor closes; closing only
    // cancels an unconfirmed overwrite prompt (handled above).
    this.pendingWrites.delete(pendingKey);
    this.touch(backendId, bucket, location);
    this._onDidChangeFile.fire([{ type: vscode.FileChangeType.Changed, uri }]);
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
    const { backendId, bucket, key } = this.parse(uri);
    if (!bucket || !key || key.endsWith("/"))
      throw vscode.FileSystemError.NoPermissions(
        vscode.l10n.t("Deleting folders is not supported by Cube OSS"),
      );

    await this.backend(uri).delete(bucket, key);
    this.touch(backendId, bucket, parentLocation(key));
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
