import * as assert from "assert";
import type { FileMeta, StorageBackend } from "../../api";
import type { BackendRegistry } from "../../backends";
import { CubeTreeProvider } from "../../tree";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

suite("CubeTreeProvider invalidation", () => {
  const listed: string[] = [];
  const resolvers: Array<() => void> = [];
  let listFiles: StorageBackend["listFiles"] = async () => [];

  const backend: StorageBackend = {
    id: "b",
    listBuckets: async () => [],
    listFiles: (...args) => listFiles(...args),
    upload: async () => {},
    delete: async () => {},
    fileUrl: () => "",
    thumbnailUrl: () => "",
    download: async () => ({ bytes: new Uint8Array(), truncated: false }),
  };
  const registry = { get: () => backend } as unknown as BackendRegistry;
  const provider = new CubeTreeProvider(registry, () => true);
  const node = {
    kind: "dir",
    backendId: "b",
    bucket: "bucket",
    path: "docs/",
  } as const;

  setup(() => {
    listed.length = 0;
    resolvers.length = 0;
    listFiles = async (bucket, location) => {
      listed.push(`${bucket}/${location}`);
      return new Promise<FileMeta[]>((resolve) =>
        resolvers.push(() => resolve([{ name: "a.md", object_key: "a.md" }])),
      );
    };
  });

  test("a rejected listing frees the in-flight slot for a fresh listing", async () => {
    // Drop cache entries left over by earlier tests in this suite.
    provider.refresh();
    listFiles = async () => {
      listed.push("bucket/docs");
      return Promise.reject(new Error("listing failed"));
    };

    const first = provider.getChildren(node);
    await tick();
    assert.strictEqual(listed.length, 1);

    // The rejection evicts the entry; the next call starts a new listing.
    const second = provider.getChildren(node);
    await tick();
    assert.strictEqual(listed.length, 2);

    await assert.rejects(first, /listing failed/);
    await assert.rejects(second, /listing failed/);
  });

  test("a settled stale listing does not evict the new in-flight listing", async () => {
    provider.invalidate("b", "bucket", "docs");
    provider.getChildren(node).catch(() => {});
    await tick();
    provider.invalidate("b", "bucket", "docs");

    const second = provider.getChildren(node);
    await tick();
    assert.strictEqual(listed.length, 2);

    // The stale listing settles; it must not evict the new in-flight entry.
    resolvers[0]();
    await tick();

    const third = provider.getChildren(node);
    await tick();
    assert.strictEqual(listed.length, 2);

    resolvers[1]();
    await Promise.all([second, third]);
  });
});
