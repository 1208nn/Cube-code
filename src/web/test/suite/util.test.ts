import * as assert from "assert";
import { eq } from "./backendStub";
import { DirListCache } from "../../util";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

suite("DirListCache", () => {
  const originalNow = Date.now;
  let now = 0;

  setup(() => {
    now = 0;
    Date.now = () => now;
  });

  teardown(() => {
    Date.now = originalNow;
  });

  test("expires in-flight requests by ttl and ignores late stale results", async () => {
    const cache = new DirListCache<string>(30_000);
    const first = deferred<string>();
    const second = deferred<string>();

    const p1 = cache.list("k", () => first.promise);
    now = 29_999;
    eq(
      cache.list("k", () => first.promise),
      p1,
    );

    now = 30_000;
    const p3 = cache.list("k", () => second.promise);
    assert.notStrictEqual(p3, p1);
    second.resolve("fresh");
    eq(await p3, "fresh");

    first.resolve("stale");
    eq(await p1, "stale");
    eq(await cache.list("k", () => first.promise), "fresh");
  });
});
