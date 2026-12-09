import * as assert from "assert";
import { CubeClient } from "../../api";
import { isAbortError } from "../../util";

type ProgressCb = (e: {
  lengthComputable: boolean;
  loaded: number;
  total: number;
}) => void;

class FakeXhr {
  static nextStatus = 200;
  static progress: { loaded: number; total: number } | undefined;
  static autoLoad = true;
  static last: FakeXhr | undefined;

  status = FakeXhr.nextStatus;
  responseText = "";
  upload: { onprogress: ProgressCb | null } = { onprogress: null };
  onabort: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onload: (() => void) | null = null;

  constructor() {
    FakeXhr.last = this;
  }

  open(): void {}
  setRequestHeader(): void {}
  send(): void {
    if (FakeXhr.progress)
      this.upload.onprogress?.({
        lengthComputable: true,
        ...FakeXhr.progress,
      });
    if (FakeXhr.autoLoad) queueMicrotask(() => this.onload?.());
  }
  abort(): void {
    this.onabort?.();
  }
}

suite("CubeClient XHR upload", () => {
  const originalXhr = globalThis.XMLHttpRequest;
  const client = () =>
    new CubeClient(
      () => "https://oss.example.com/",
      async () => "key",
    );
  const noop = () => {};

  setup(() => {
    FakeXhr.last = undefined;
    FakeXhr.nextStatus = 200;
    FakeXhr.progress = undefined;
    FakeXhr.autoLoad = true;
    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  });

  teardown(() => {
    globalThis.XMLHttpRequest = originalXhr;
  });

  test("204 response settles instead of hanging", async () => {
    FakeXhr.nextStatus = 204;
    await client().upload("bucket", "", "a.png", new Uint8Array([1]), {}, noop);
    assert.ok(FakeXhr.last);
  });

  test("forwards upload progress to the callback", async () => {
    FakeXhr.progress = { loaded: 5, total: 10 };
    const seen: [number, number][] = [];
    await client().upload(
      "bucket",
      "",
      "a.png",
      new Uint8Array([1]),
      {},
      (loaded, total) => seen.push([loaded, total]),
    );
    assert.deepStrictEqual(seen, [[5, 10]]);
  });

  test("aborted signal rejects with AbortError", async () => {
    const controller = new AbortController();
    controller.abort();
    let caught: unknown;
    try {
      await client().upload(
        "bucket",
        "",
        "a.png",
        new Uint8Array([1]),
        {},
        noop,
        controller.signal,
      );
    } catch (e) {
      caught = e;
    }
    assert.strictEqual(isAbortError(caught), true);
  });

  test("status 0 rejects instead of settling as 200", async () => {
    FakeXhr.nextStatus = 0;
    let caught: unknown;
    try {
      await client().upload(
        "bucket",
        "",
        "a.png",
        new Uint8Array([1]),
        {},
        noop,
      );
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof Error);
    assert.ok(caught.message.includes("Network error"));
  });

  test("mid-flight abort rejects with AbortError", async () => {
    FakeXhr.autoLoad = false;
    const controller = new AbortController();
    const promise = client().upload(
      "bucket",
      "",
      "a.png",
      new Uint8Array([1]),
      {},
      noop,
      controller.signal,
    );
    controller.abort();
    let caught: unknown;
    try {
      await promise;
    } catch (e) {
      caught = e;
    }
    assert.strictEqual(isAbortError(caught), true);
  });

  test("non-2xx response rejects", async () => {
    FakeXhr.nextStatus = 500;
    let caught: unknown;
    try {
      await client().upload(
        "bucket",
        "",
        "a.png",
        new Uint8Array([1]),
        {},
        noop,
      );
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof Error);
  });
});

suite("CubeClient download", () => {
  const originalFetch = globalThis.fetch;
  const client = () =>
    new CubeClient(
      () => "https://oss.example.com/",
      async () => "key",
    );

  teardown(() => {
    globalThis.fetch = originalFetch;
  });

  test("assembles streamed chunks in order and reports bytes", async () => {
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.enqueue(new Uint8Array([4, 5, 6, 7]));
            controller.close();
          },
        }),
        { headers: { "content-length": "7" } },
      );
    const seen: [number, number][] = [];
    const bytes = await client().download("bucket", "a.bin", (loaded, total) =>
      seen.push([loaded, total]),
    );
    assert.deepStrictEqual(Array.from(bytes), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepStrictEqual(seen, [
      [3, 7],
      [7, 7],
    ]);
  });

  test("abort while streaming rejects with AbortError", async () => {
    const controller = new AbortController();
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            controller.signal.addEventListener("abort", () =>
              ctrl.error(new DOMException("Aborted", "AbortError")),
            );
            ctrl.enqueue(new Uint8Array([1, 2, 3]));
          },
        }),
        { headers: { "content-length": "3" } },
      );
    const promise = client().download(
      "bucket",
      "a.bin",
      () => {},
      controller.signal,
    );
    controller.abort();
    let caught: unknown;
    try {
      await promise;
    } catch (e) {
      caught = e;
    }
    assert.strictEqual(isAbortError(caught), true);
  });
});
