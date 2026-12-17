import * as assert from "assert";
import * as vscode from "vscode";
import type { FileMeta, StorageBackend } from "../../api";
import { ApiError } from "../../api";
import type { BackendRegistry } from "../../backends";
import { CubeFileSystemProvider } from "../../fs/provider";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const uploaded: number[][] = [];
const deleted: string[] = [];
let upload: StorageBackend["upload"] = async () => {};
let listFiles: StorageBackend["listFiles"] = async () => [];

const backend: StorageBackend = {
  id: "b",
  listBuckets: async () => [],
  listFiles: (...args) => listFiles(...args),
  upload: (...args) => upload(...args),
  delete: async (bucket, objectKey) => {
    deleted.push(`${bucket}/${objectKey}`);
  },
  fileUrl: () => "",
  thumbnailUrl: () => "",
  download: async () => ({ bytes: new Uint8Array(), truncated: false }),
};
const registry = { get: () => backend } as unknown as BackendRegistry;

suite("CubeFileSystemProvider save", () => {
  const provider = new CubeFileSystemProvider(registry, () => {});

  setup(() => {
    uploaded.length = 0;
    deleted.length = 0;
    upload = async () => {};
    listFiles = async () => [];
  });

  // Stubs both dialogs; `prompted` reports whether the overwrite dialog showed.
  const stubPrompts = () => {
    const info = vscode.window.showInformationMessage;
    const error = vscode.window.showErrorMessage;
    const state = { prompted: false };
    vscode.window.showInformationMessage = async () => {
      state.prompted = true;
      return vscode.l10n.t("Force Overwrite");
    };
    vscode.window.showErrorMessage = async () => undefined;
    return {
      prompted: () => state.prompted,
      restore: () => {
        vscode.window.showInformationMessage = info;
        vscode.window.showErrorMessage = error;
      },
    };
  };

  const options = { create: true, overwrite: true };

  test("uploads the newest content when saves overlap", async () => {
    let release: () => void = () => {};
    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      if (uploaded.length === 1)
        await new Promise<void>((resolve) => (release = resolve));
    };
    const uri = vscode.Uri.parse("cube://b/bucket/a.md");

    await provider.writeFile(uri, new Uint8Array([1]), options);
    await provider.writeFile(uri, new Uint8Array([2]), options);
    release();
    await tick();
    assert.deepStrictEqual(uploaded, [[1], [2]]);

    await provider.writeFile(uri, new Uint8Array([3]), options);
    await tick();
    assert.deepStrictEqual(uploaded, [[1], [2], [3]]);
  });

  test("a save after editor close mid-upload reuses the flush loop", async () => {
    let releaseFirst: () => void = () => {};
    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      if (uploaded.length === 1)
        await new Promise<void>((resolve) => (releaseFirst = resolve));
    };
    const ws = vscode.workspace as {
      onDidCloseTextDocument: (
        listener: (d: { uri: vscode.Uri }) => unknown,
      ) => vscode.Disposable;
    };
    const original = ws.onDidCloseTextDocument;
    let close: (d: { uri: vscode.Uri }) => void = () => {};
    ws.onDidCloseTextDocument = (listener) => {
      close = listener;
      return new vscode.Disposable(() => {});
    };
    const uri = vscode.Uri.parse("cube://b/bucket/reopen.md");

    try {
      provider.register();
      await provider.writeFile(uri, new Uint8Array([1]), options);
      close({ uri });
      await provider.writeFile(uri, new Uint8Array([2]), options);
      releaseFirst();
      await tick();
      assert.deepStrictEqual(uploaded, [[1], [2]]);
    } finally {
      ws.onDidCloseTextDocument = original;
    }
  });

  test("force overwrite deletes then re-uploads", async () => {
    // The overwrite prompt is only offered when the file really exists.
    listFiles = async () => [{ name: "exists.md", object_key: "exists.md" }];

    const prompts = stubPrompts();

    let attempts = 0;
    upload = async () => {
      if (++attempts === 1) throw new ApiError("文件已存在", 400);
    };
    const uri = vscode.Uri.parse("cube://b/bucket/exists.md");

    try {
      await provider.writeFile(uri, new Uint8Array([1]), options);
      await tick();
    } finally {
      prompts.restore();
    }

    assert.strictEqual(attempts, 2);
    assert.deepStrictEqual(deleted, ["bucket/exists.md"]);
  });

  test("an unrelated ApiError shows no delete prompt", async () => {
    const prompts = stubPrompts();

    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      throw new ApiError("Request failed (code 500)", 500);
    };
    // Not in the listing, so no "already exists" conflict.
    const uri = vscode.Uri.parse("cube://b/bucket/missing.md");

    try {
      await provider.writeFile(uri, new Uint8Array([1]), options);
      await tick(10);
    } finally {
      prompts.restore();
    }

    assert.strictEqual(prompts.prompted(), false);
    assert.deepStrictEqual(deleted, []);
  });

  test("a same-named folder is not a file conflict", async () => {
    const prompts = stubPrompts();

    listFiles = async () => [{ name: "docs", type: "dir" }];
    upload = async () => {
      throw new ApiError("Request failed (code 400)", 400);
    };
    const uri = vscode.Uri.parse("cube://b/bucket/docs");

    try {
      await provider.writeFile(uri, new Uint8Array([1]), options);
      await tick(10);
    } finally {
      prompts.restore();
    }

    assert.strictEqual(prompts.prompted(), false);
    assert.deepStrictEqual(deleted, []);
  });
});

suite("CubeFileSystemProvider invalidation", () => {
  const listed: string[] = [];
  const resolvers: Array<() => void> = [];
  const provider = new CubeFileSystemProvider(registry, () => {});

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

  test("invalidation does not reuse the in-flight listing", async () => {
    const uri = vscode.Uri.parse("cube://b/bucket/docs/");

    const first = provider.readDirectory(uri);
    await tick();
    assert.strictEqual(listed.length, 1);

    provider.invalidate("b", "bucket", "docs");

    const second = provider.readDirectory(uri);
    await tick();
    assert.strictEqual(listed.length, 2);

    resolvers.forEach((resolve) => resolve());
    await Promise.all([first, second]);
  });
});
