import * as assert from "assert";
import * as vscode from "vscode";
import type { FileMeta, StorageBackend } from "../../api";
import { ApiError } from "../../api";
import type { BackendRegistry } from "../../backends";
import { CubeFileSystemProvider } from "../../fs/provider";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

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

  test("uploads the newest content when saves overlap", async () => {
    let release: () => void = () => {};
    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      if (uploaded.length === 1)
        await new Promise<void>((resolve) => (release = resolve));
    };
    const uri = vscode.Uri.parse("cube://b/bucket/a.md");
    const options = { create: true, overwrite: true };

    await provider.writeFile(uri, new Uint8Array([1]), options);
    // Second save lands while the first upload is still in flight.
    await provider.writeFile(uri, new Uint8Array([2]), options);
    release();
    await tick();
    assert.deepStrictEqual(uploaded, [[1], [2]]);

    // A later save still uploads after the flush loop finished.
    await provider.writeFile(uri, new Uint8Array([3]), options);
    await tick();
    assert.deepStrictEqual(uploaded, [[1], [2], [3]]);
  });

  test("a save after the editor closed mid-upload reuses the running flush loop", async () => {
    let releaseFirst: () => void = () => {};
    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      if (uploaded.length === 1)
        await new Promise<void>((resolve) => (releaseFirst = resolve));
    };
    // Capture the close handler so the test can close the "editor" while the
    // first upload is still in flight.
    const workspaceStub = vscode.workspace as {
      onDidCloseTextDocument: (
        listener: (e: vscode.TextDocument) => unknown,
      ) => vscode.Disposable;
    };
    const original = workspaceStub.onDidCloseTextDocument;
    let closeHandler: (doc: vscode.TextDocument) => void = () => {};
    workspaceStub.onDidCloseTextDocument = (listener) => {
      closeHandler = listener;
      return new vscode.Disposable(() => {});
    };
    const uri = vscode.Uri.parse("cube://b/bucket/reopen.md");
    const options = { create: true, overwrite: true };

    try {
      provider.register();
      await provider.writeFile(uri, new Uint8Array([1]), options);
      closeHandler({ uri } as vscode.TextDocument); // editor closed: draft discarded
      await provider.writeFile(uri, new Uint8Array([2]), options); // reopen + save
      releaseFirst();
      await tick();
      assert.deepStrictEqual(uploaded, [[1], [2]]);
    } finally {
      workspaceStub.onDidCloseTextDocument = original;
    }
  });

  test("force overwrite deletes the existing file, then re-uploads", async () => {
    // The overwrite prompt is only offered when the file really exists.
    listFiles = async () => [{ name: "exists.md", object_key: "exists.md" }];

    const prompts = stubPrompts();

    let attempts = 0;
    upload = async () => {
      if (++attempts === 1) throw new ApiError("文件已存在", 400);
    };
    const uri = vscode.Uri.parse("cube://b/bucket/exists.md");

    try {
      await provider.writeFile(uri, new Uint8Array([1]), {
        create: true,
        overwrite: true,
      });
      await tick();
    } finally {
      prompts.restore();
    }

    assert.strictEqual(attempts, 2);
    assert.deepStrictEqual(deleted, ["bucket/exists.md"]);
  });

  test("an unrelated ApiError never triggers the delete prompt", async () => {
    const prompts = stubPrompts();

    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      throw new ApiError("Request failed (code 500)", 500);
    };
    // Listing does not contain the file: the error is not "already exists".
    const uri = vscode.Uri.parse("cube://b/bucket/missing.md");

    try {
      await provider.writeFile(uri, new Uint8Array([1]), {
        create: true,
        overwrite: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      prompts.restore();
    }

    assert.strictEqual(prompts.prompted(), false);
    assert.deepStrictEqual(deleted, []);
  });

  test("does not treat a same-named folder as an existing file conflict", async () => {
    const prompts = stubPrompts();

    listFiles = async () => [{ name: "docs", type: "dir" }];
    upload = async () => {
      throw new ApiError("Request failed (code 400)", 400);
    };
    const uri = vscode.Uri.parse("cube://b/bucket/docs");

    try {
      await provider.writeFile(uri, new Uint8Array([1]), {
        create: true,
        overwrite: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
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

  test("readDirectory after invalidation starts a new listing instead of reusing the in-flight one", async () => {
    const uri = vscode.Uri.parse("cube://b/bucket/docs/");

    const first = provider.readDirectory(uri);
    await tick();
    assert.strictEqual(listed.length, 1);

    provider.invalidate("b", "bucket", "docs");

    const second = provider.readDirectory(uri);
    await tick();
    // The stale listing is still in flight; readDirectory must fetch fresh data.
    assert.strictEqual(listed.length, 2);

    resolvers.forEach((resolve) => resolve());
    await Promise.all([first, second]);
  });
});
