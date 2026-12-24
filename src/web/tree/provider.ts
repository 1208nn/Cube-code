import * as vscode from "vscode";
import { AuthError } from "../backends/errors";
import type { FileListPage, FileMeta } from "../types";
import type { BackendRegistry } from "../backends/registry";
import {
  getDefaultBackend,
  getDefaultBucketRef,
  shouldShowAllBuckets,
} from "../state";
import { DirListCache, dirCacheKey, formatBytes, joinKey } from "../util";
import type { CubeNode } from "./types";
import { nodeKey, nodeUri } from "./types";

const { t } = vscode.l10n;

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

  private readonly listings = new DirListCache<FileListPage>();
  private readonly loadingMore = new Set<string>();

  constructor(
    private readonly registry: BackendRegistry,
    private readonly hasBackend: () => boolean,
  ) {}

  refresh(): void {
    this.listings.clear();
    this._onDidChangeTreeData.fire();
  }

  invalidate(backendId: string, bucket: string, location: string): void {
    this.listings.invalidate(backendId, bucket, location);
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
    if (node.kind === "file" || node.kind === "more") return [];
    const location = node.kind === "bucket" ? "" : node.key.replace(/\/$/, "");
    const cacheKey = dirCacheKey(node.backendId, node.bucket, location);
    const listing = await this.listings.list(cacheKey, async () => {
      const backend = this.registry.get(node.backendId);
      // A backend removed mid-listing simply yields no children.
      if (!backend) return { metas: [] };
      return backend.listFilesPage
        ? backend.listFilesPage(node.bucket, location)
        : { metas: await backend.listFiles(node.bucket, location) };
    });
    const children: CubeNode[] = listing.metas.map((meta) =>
      this.metaToNode(node.backendId, node.bucket, location, meta),
    );
    if (listing.nextToken)
      children.push({
        kind: "more",
        backendId: node.backendId,
        bucket: node.bucket,
        location,
      });
    return children;
  }

  async loadMore(node: Extract<CubeNode, { kind: "more" }>): Promise<void> {
    const { backendId, bucket, location } = node;
    const backend = this.registry.get(backendId);
    const listPage = backend?.listFilesPage?.bind(backend);
    const key = dirCacheKey(backendId, bucket, location);
    if (!listPage || this.loadingMore.has(key)) return;
    this.loadingMore.add(key);
    try {
      const listing = await this.listings.list(key, () =>
        listPage(bucket, location),
      );
      if (!listing.nextToken) return;
      const page = await listPage(bucket, location, listing.nextToken);
      if (this.listings.get(key) !== listing) return;
      listing.metas.push(...page.metas);
      listing.nextToken = page.nextToken;
      this._onDidChangeTreeData.fire();
    } finally {
      this.loadingMore.delete(key);
    }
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

  metaToNode(
    backendId: string,
    bucket: string,
    location: string,
    meta: FileMeta,
  ): CubeNode {
    if (meta.type === "dir") {
      const key = joinKey(location, `${meta.name}/`);
      return { kind: "dir", backendId, bucket, key };
    }
    const key = meta.object_key || joinKey(location, meta.name);
    return { kind: "file", backendId, bucket, key, meta };
  }

  getTreeItem(node: CubeNode): vscode.TreeItem {
    if (node.kind === "more") {
      const item = new vscode.TreeItem(
        t("Load More"),
        vscode.TreeItemCollapsibleState.None,
      );
      item.contextValue = "more";
      item.iconPath = new vscode.ThemeIcon("chevron-down");
      item.command = {
        command: "cube.loadMore",
        title: t("Load More"),
        arguments: [node],
      };
      return item;
    }
    const uri = nodeUri(node);
    if (node.kind !== "file") {
      const [icon, contextValue] = TREE_SPEC[node.kind];
      const label =
        node.kind === "dir"
          ? (node.key.replace(/\/$/, "").split("/").pop() ?? node.key)
          : node.kind === "backend"
            ? node.name
            : node.bucket;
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
    item.description = formatBytes(node.meta.size);
    const tooltip = new vscode.MarkdownString();
    tooltip.appendText(node.meta.name);
    if (node.meta.last_modified)
      tooltip.appendMarkdown(
        `\n\n${t("Modified: {0}", node.meta.last_modified)}`,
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
      title: t("Open File"),
      arguments: [node],
    };
    return item;
  }
}
