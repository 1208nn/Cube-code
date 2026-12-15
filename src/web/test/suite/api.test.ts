import * as assert from "assert";
import { CubeClient } from "../../api";
import { isAbortError } from "../../util";

type ProgressCb = (e: {
  lengthComputable: boolean;
  loaded: number;
  total: number;
}) => void;

const noop = () => {};
const DATA = new Uint8Array([1]);
const client = () =>
  new CubeClient(
    () => "https://oss.example.com/",
    async () => "key",
  );

class FakeXhr {
  static nextStatus = 200;
  static progress: { loaded: number; total: number } | undefined;
  static autoLoad = true;

  status = FakeXhr.nextStatus;
  responseText = "";
  upload: { onprogress: ProgressCb | null; onloadend: (() => void) | null } = {
    onprogress: null,
    onloadend: null,
  };
  onabort: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onload: (() => void) | null = null;
  onloadend: (() => void) | null = null;

  open(): void {}
  setRequestHeader(): void {}
  send(): void {
    if (FakeXhr.progress)
      this.upload.onprogress?.({
        lengthComputable: true,
        ...FakeXhr.progress,
      });
    if (FakeXhr.autoLoad)
      queueMicrotask(() => {
        this.upload.onloadend?.();
        this.onload?.();
        this.onloadend?.();
      });
  }
  abort(): void {
    this.onabort?.();
    this.onloadend?.();
  }
}

suite("CubeClient XHR upload", () => {
  const originalXhr = globalThis.XMLHttpRequest;
  const upload = (
    onProgress: (loaded: number, total: number) => void = noop,
    signal?: AbortSignal,
  ) => client().upload("bucket", "", "a.png", DATA, {}, onProgress, signal);

  setup(() => {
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
    await upload();
  });

  test("forwards upload progress to the callback", async () => {
    FakeXhr.progress = { loaded: 5, total: 10 };
    const seen: [number, number][] = [];
    await upload((loaded, total) => seen.push([loaded, total]));
    assert.deepStrictEqual(seen, [[5, 10]]);
  });

  test("aborted signal rejects with AbortError", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(upload(noop, controller.signal), isAbortError);
  });

  test("status 0 rejects instead of settling as 200", async () => {
    FakeXhr.nextStatus = 0;
    await assert.rejects(upload(), /Network error/);
  });

  test("mid-flight abort rejects with AbortError", async () => {
    FakeXhr.autoLoad = false;
    const controller = new AbortController();
    const promise = upload(noop, controller.signal);
    controller.abort();
    await assert.rejects(promise, isAbortError);
  });

  test("non-2xx response rejects", async () => {
    FakeXhr.nextStatus = 500;
    await assert.rejects(upload());
  });
});

suite("CubeClient download", () => {
  const originalFetch = globalThis.fetch;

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
    const { bytes } = await client().download(
      "bucket",
      "a.bin",
      (loaded, total) => seen.push([loaded, total]),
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
    await assert.rejects(promise, isAbortError);
  });

  test("limitBytes stops past the cap and cancels the body", async () => {
    let cancelled = false;
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(new Uint8Array([1, 2]));
            ctrl.enqueue(new Uint8Array([3, 4]));
            ctrl.enqueue(new Uint8Array([5, 6]));
            // Left open on purpose: cancel() on a closed body never reaches the source.
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-length": "6" } },
      );
    const { bytes, truncated } = await client().download(
      "bucket",
      "a.bin",
      undefined,
      undefined,
      0,
      4,
    );
    assert.deepStrictEqual(Array.from(bytes), [1, 2, 3, 4]);
    assert.strictEqual(truncated, true);
    assert.strictEqual(cancelled, true);
  });

  test("a body that ends exactly on the limit is not truncated", async () => {
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(new Uint8Array([1, 2, 3, 4]));
            ctrl.close();
          },
        }),
        { headers: { "content-length": "4" } },
      );
    const { bytes, truncated } = await client().download(
      "bucket",
      "a.bin",
      undefined,
      undefined,
      0,
      4,
    );
    assert.deepStrictEqual(Array.from(bytes), [1, 2, 3, 4]);
    assert.strictEqual(truncated, false);
  });
});
