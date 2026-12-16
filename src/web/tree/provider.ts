import * as vscode from "vscode";
import { AuthError } from "../api";
import type { FileMeta } from "../api";
import type { BackendRegistry } from "../backends";
import {
  getDefaultBackend,
  getDefaultBucketRef,
  shouldShowAllBuckets,
} from "../state";
import {
  cachedListing,
  dirCacheKey,
  formatBytes,
  invalidateDirCache,
} from "../util";
import type { CubeNode } from "./types";
import { nodeKey, nodeUri } from "./types";

const TREE_SPEC = {
  backend: ["server", "backend"],
  bucket: ["database", "bucket"],
  dir: ["folder", "folder"],
} as const;

export class CubeTreeProvider implements vscode.TreeDataProvider<CubeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    CubeNode | undefined | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly cache = new Map<string, FileMeta[]>();

  // In-flight listings, so concurrent getChildren share one API call.
  private readonly inFlight = new Map<string, Promise<FileMeta[]>>();

  // Bumped on every invalidation; in-flight listings fetched before the bump
  // must not write their now-stale result back into the cache.
  private dirEpoch = 0;

  constructor(
    private readonly registry: BackendRegistry,
    private readonly hasBackend: () => boolean,
  ) {}

  refresh(): void {
    this.dirEpoch++;
    this.cache.clear();
    this.inFlight.clear();
    this._onDidChangeTreeData.fire();
  }

  invalidate(backendId: string, bucket: string, location: string): void {
    // Clear ancestors too, or stale parents hide new files in the tree.
    this.dirEpoch++;
    invalidateDirCache(this.cache, backendId, bucket, location);
    this.inFlight.clear();
    this._onDidChangeTreeData.fire();
  }

  async getChildren(node?: CubeNode): Promise<CubeNode[]> {
    if (!this.hasBackend()) return [];
    if (!node) {
      // A default bucket takes over the root; other buckets are hidden unless
      // the session-only "show all buckets" toggle is on.
      const showAll = shouldShowAllBuckets();
      const def = showAll ? undefined : getDefaultBucketRef();
      const resolved = def && this.registry.resolveBucketRef(def);
      if (resolved) node = { kind: "bucket", ...resolved };
      else {
        const backend = showAll ? undefined : getDefaultBackend();
        if (backend) return this.listBuckets(backend.id);
        const backends = this.registry.list();
        if (backends.length > 1)
          return backends.map((b) => ({
            kind: "backend",
            backendId: b.id,
            name: b.name,
          }));
        const backendId = backends[0]?.id;
        return backendId ? this.listBuckets(backendId) : [];
      }
    }
    if (node.kind === "backend") return this.listBuckets(node.backendId);
    if (node.kind === "file") return [];
    const location = node.kind === "bucket" ? "" : node.path.replace(/\/$/, "");
    const metas = await this.listFilesCached(
      node.backendId,
      node.bucket,
      location,
    );
    return metas.map((meta) =>
      this.metaToNode(node.backendId, node.bucket, location, meta),
    );
  }

  // A backend removed while a refresh is in flight simply yields no children.
  private async listBuckets(backendId: string): Promise<CubeNode[]> {
    const backend = this.registry.get(backendId);
    if (!backend) return [];
    try {
      const buckets = await backend.listBuckets();
      return buckets.map((bucket) => ({ kind: "bucket", backendId, bucket }));
    } catch (e) {
      // No key yet: leave the view empty so its welcome takes over.
      if (e instanceof AuthError) return [];
      throw e;
    }
  }

  private listFilesCached(
    backendId: string,
    bucket: string,
    location: string,
  ): Promise<FileMeta[]> {
    return cachedListing(
      this.cache,
      this.inFlight,
      dirCacheKey(backendId, bucket, location),
      () => this.dirEpoch,
      // A backend removed mid-listing simply yields no children.
      async () => {
        const backend = this.registry.get(backendId);
        return backend ? backend.listFiles(bucket, location) : [];
      },
    );
  }

  metaToNode(
    backendId: string,
    bucket: string,
    location: string,
    meta: FileMeta,
  ): CubeNode {
    if (meta.type === "dir") {
      const path = location ? `${location}/${meta.name}/` : `${meta.name}/`;
      return { kind: "dir", backendId, bucket, path };
    }
    const path =
      meta.object_key ?? (location ? `${location}/${meta.name}` : meta.name);
    return { kind: "file", backendId, bucket, path, meta };
  }

  getTreeItem(node: CubeNode): vscode.TreeItem {
    const uri = nodeUri(node);
    if (node.kind !== "file") {
      const [icon, contextValue] = TREE_SPEC[node.kind];
      const label =
        node.kind === "backend"
          ? node.name
          : node.kind === "bucket"
            ? node.bucket
            : (node.path.replace(/\/$/, "").split("/").pop() ?? node.path);
      const item = new vscode.TreeItem(
        label,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = uri.toString();
      item.contextValue = contextValue;
      item.iconPath = new vscode.ThemeIcon(icon);
      if (node.kind === "backend")
        item.description = this.registry
          .list()
          .find((b) => b.id === node.backendId)?.url;
      else if (node.kind === "dir") item.resourceUri = uri;
      return item;
    }
    const isImage = node.meta.type === "image";
    const item = new vscode.TreeItem(
      node.meta.name,
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = uri.toString();
    item.contextValue = isImage ? "image" : "file";
    item.iconPath = new vscode.ThemeIcon(isImage ? "file-media" : "file");
    item.resourceUri = uri;
    if (node.meta.size !== undefined)
      item.description = formatBytes(node.meta.size);
    const tooltip = new vscode.MarkdownString();
    tooltip.appendText(node.meta.name);
    if (node.meta.last_modified)
      tooltip.appendMarkdown(
        `\n\n${vscode.l10n.t("Modified: {0}", node.meta.last_modified)}`,
      );
    const backend = this.registry.get(node.backendId);
    if (isImage && backend && !/\.svg$/i.test(node.meta.name))
      try {
        const thumb = backend.thumbnailUrl(node.bucket, nodeKey(node));
        tooltip.appendMarkdown("\n\n![");
        tooltip.appendText(node.meta.name);
        tooltip.appendMarkdown(`](<${thumb}|width=250>)`);
      } catch {
        // Empty backend URL throws ConfigError; omit thumbnail preview.
      }
    item.tooltip = tooltip;

    item.command = {
      command: "cube.openFile",
      title: vscode.l10n.t("Open File"),
      arguments: [node],
    };
    return item;
  }
}
