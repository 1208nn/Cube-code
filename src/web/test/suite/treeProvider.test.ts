import * as assert from "assert";
import type { FileMeta, StorageBackend } from "../../types";
import type { BackendRegistry } from "../../backends/registry";
import { CubeTreeProvider, type CubeNode } from "../../tree";
import { deq, eq, fakeBackend, file } from "./backendStub";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

suite("CubeTreeProvider invalidation", () => {
  const listed: string[] = [];
  const resolvers: Array<() => void> = [];
  let listFiles: StorageBackend["listFiles"] = async () => [];

  const backend = fakeBackend({ listFiles: (...args) => listFiles(...args) });
  const registry = { get: () => backend } as unknown as BackendRegistry;
  const provider = new CubeTreeProvider(registry, () => true);
  const node = {
    kind: "dir",
    backendId: "b",
    bucket: "bucket",
    key: "docs/",
  } as const;

  setup(() => {
    listed.length = 0;
    resolvers.length = 0;
    listFiles = async (bucket, location) => {
      listed.push(`${bucket}/${location}`);
      return new Promise<FileMeta[]>((resolve) =>
        resolvers.push(() => resolve([file("a.md")])),
      );
    };
  });

  test("a rejected listing frees the in-flight slot", async () => {
    // Drop cache entries left over by earlier tests in this suite.
    provider.refresh();
    listFiles = async () => {
      listed.push("bucket/docs");
      return Promise.reject(new Error("listing failed"));
    };

    const first = provider.getChildren(node);
    await tick();
    eq(listed.length, 1);

    const second = provider.getChildren(node);
    await tick();
    eq(listed.length, 2);

    await assert.rejects(first, /listing failed/);
    await assert.rejects(second, /listing failed/);
  });

  test("a settled stale listing does not evict the new listing", async () => {
    provider.invalidate("b", "bucket", "docs");
    provider.getChildren(node).catch(() => {});
    await tick();
    provider.invalidate("b", "bucket", "docs");

    const second = provider.getChildren(node);
    await tick();
    eq(listed.length, 2);

    resolvers[0]();
    await tick();

    const third = provider.getChildren(node);
    await tick();
    eq(listed.length, 2);

    resolvers[1]();
    await Promise.all([second, third]);
  });
});

suite("CubeTreeProvider paged listings", () => {
  test("lazy-loads pages via Load More without duplicates on repeat clicks", async () => {
    const tokens: (string | undefined)[] = [];
    const pages: Record<string, { names: string[]; next?: string }> = {
      "": { names: ["a.txt"], next: "t1" },
      t1: { names: ["b.txt"], next: "t2" },
      t2: { names: ["c.txt"] },
    };
    const backend = fakeBackend({
      listFilesPage: async (_bucket, _location, token) => {
        tokens.push(token);
        const page = pages[token ?? ""];
        return {
          metas: page.names.map((n) => file(n)),
          nextToken: page.next,
        };
      },
    });
    const registry = { get: () => backend } as unknown as BackendRegistry;
    const provider = new CubeTreeProvider(registry, () => true);
    const root = { kind: "bucket", backendId: "b", bucket: "bucket" } as const;

    const first = await provider.getChildren(root);
    deq(
      first.map((n) => n.kind),
      ["file", "more"],
    );
    deq(tokens, [undefined]);

    const more = first[1] as Extract<CubeNode, { kind: "more" }>;
    await Promise.all([provider.loadMore(more), provider.loadMore(more)]);
    await provider.loadMore(more);
    const afterTwo = await provider.getChildren(root);
    deq(
      afterTwo.map((n) => (n.kind === "file" ? n.meta.name : n.kind)),
      ["a.txt", "b.txt", "c.txt"],
    );
    deq(tokens, [undefined, "t1", "t2"]);
  });

  test("drops a page whose directory listing was invalidated mid-load", async () => {
    const backend = fakeBackend({
      listFilesPage: async (_b, _l, token) => {
        if (!token) return { metas: [file("a.txt")], nextToken: "t1" };
        provider.invalidate("b", "bucket", "");
        return { metas: [file("b.txt")] };
      },
    });
    const registry = { get: () => backend } as unknown as BackendRegistry;
    const provider = new CubeTreeProvider(registry, () => true);
    const root = { kind: "bucket", backendId: "b", bucket: "bucket" } as const;
    const first = await provider.getChildren(root);
    let fires = 0;
    provider.onDidChangeTreeData(() => fires++);
    await provider.loadMore(first[1] as Extract<CubeNode, { kind: "more" }>);
    eq(fires, 1);
  });
});
