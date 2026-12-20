import * as assert from "assert";
import * as vscode from "vscode";
import type { FileMeta, StorageBackend } from "../../types";
import { ApiError } from "../../backends/errors";
import { ApiCode } from "../../types/cube";
import type { BackendRegistry } from "../../backends/registry";
import { CubeFileSystemProvider } from "../../fs/provider";
import { fakeBackend, file } from "./backendStub";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const uploaded: number[][] = [];
const deleted: string[] = [];
let upload: StorageBackend["upload"] = async () => {};
let listFiles: StorageBackend["listFiles"] = async () => [];

const backend = fakeBackend({
  listFiles: (...args) => listFiles(...args),
  upload: (...args) => upload(...args),
  delete: async (bucket, objectKey) => {
    deleted.push(`${bucket}/${objectKey}`);
  },
});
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

  // Stubs the editor-close event; `close()` fires the captured listener.
  const stubClose = () => {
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
    return {
      close: (d: { uri: vscode.Uri }) => close(d),
      restore: () => (ws.onDidCloseTextDocument = original),
    };
  };

  // Stubs the error dialog as a manually-resolved prompt (no immediate click).
  const stubErrorDialog = () => {
    const errorOrig = vscode.window.showErrorMessage;
    let resolveError: (choice?: string) => void = () => {};
    vscode.window.showErrorMessage = () =>
      new Promise<string | undefined>((resolve) => (resolveError = resolve));
    return {
      retry: vscode.l10n.t("Retry"),
      resolve: (choice?: string) => resolveError(choice),
      restore: () => (vscode.window.showErrorMessage = errorOrig),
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
    let release: () => void = () => {};
    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      if (uploaded.length === 1)
        await new Promise<void>((resolve) => (release = resolve));
    };
    const closeStub = stubClose();
    const uri = vscode.Uri.parse("cube://b/bucket/reopen.md");

    try {
      provider.register();
      await provider.writeFile(uri, new Uint8Array([1]), options);
      closeStub.close({ uri });
      await provider.writeFile(uri, new Uint8Array([2]), options);
      release();
      await tick();
      assert.deepStrictEqual(uploaded, [[1], [2]]);
    } finally {
      closeStub.restore();
    }
  });

  test("a stale Retry must not resurrect a save dropped by editor close", async () => {
    const errorDialog = stubErrorDialog();
    const closeStub = stubClose();

    const resolvers: Array<() => void> = [];
    const landed: number[][] = [];
    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      if (uploaded.length === 1)
        throw new ApiError("Request failed (code 500)", 500);
      await new Promise<void>((resolve) =>
        resolvers.push(() => {
          landed.push([...data]);
          resolve();
        }),
      );
    };

    const uri = vscode.Uri.parse("cube://b/bucket/stale-retry.md");
    try {
      provider.register();
      await provider.writeFile(uri, new Uint8Array([1]), options);
      await tick(10); // save fails, the error notification waits for a click

      closeStub.close({ uri }); // editor closed: draft dropped, entry removed
      await provider.writeFile(uri, new Uint8Array([2]), options);
      await tick(10); // the reopened save's upload hangs

      errorDialog.resolve(errorDialog.retry); // stale notification clicked
      await tick(10);
      await provider.writeFile(uri, new Uint8Array([3]), options);
      await tick(10);

      // The active loop must still own the uri: this save only replaces its
      // draft, it must not start a second concurrent upload.
      assert.deepStrictEqual(uploaded, [[1], [2]]);

      while (resolvers.length) {
        resolvers.pop()!();
        await tick(10);
      }
      await tick(10);
      // The last content to land remotely must be the last saved draft.
      assert.deepStrictEqual(landed, [[2], [3]]);
    } finally {
      errorDialog.restore();
      closeStub.restore();
    }
  });

  test("retry uploads the stored draft with the same content", async () => {
    const errorDialog = stubErrorDialog();

    let attempts = 0;
    upload = async (_bucket, _location, _name, data) => {
      uploaded.push([...data]);
      if (++attempts === 1)
        throw new ApiError("Request failed (code 500)", 500);
    };
    const uri = vscode.Uri.parse("cube://b/bucket/retry.md");

    try {
      await provider.writeFile(uri, new Uint8Array([7]), options);
      await tick(10); // save fails, the error notification waits for a click
      assert.deepStrictEqual(uploaded, [[7]]);

      errorDialog.resolve(errorDialog.retry);
      await tick(10);
    } finally {
      errorDialog.restore();
    }

    assert.deepStrictEqual(uploaded, [[7], [7]]);
  });

  test("force overwrite deletes then re-uploads", async () => {
    const prompts = stubPrompts();

    let attempts = 0;
    upload = async () => {
      if (++attempts === 1)
        throw new ApiError("文件已存在", ApiCode.FileAlreadyExists);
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
        resolvers.push(() => resolve([file("a.md")])),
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
