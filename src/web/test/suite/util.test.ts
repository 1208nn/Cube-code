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
    let loads = 0;
    const load1 = () => {
      loads++;
      return first.promise;
    };
    const load2 = () => {
      loads++;
      return second.promise;
    };

    const p1 = cache.list("k", load1);
    eq(loads, 1);

    now = 29_999;
    const p2 = cache.list("k", load1);
    eq(loads, 1);
    eq(p2, p1);

    now = 30_000;
    const p3 = cache.list("k", load2);
    eq(loads, 2);
    second.resolve("fresh");
    eq(await p3, "fresh");

    first.resolve("stale");
    eq(await p1, "stale");
    eq(await cache.list("k", load1), "fresh");
    eq(loads, 2);
  });

  test("keeps slow in-flight requests shared when ttl is Infinity", async () => {
    const cache = new DirListCache<string>();
    const slow = deferred<string>();
    let loads = 0;
    const load = () => {
      loads++;
      return slow.promise;
    };

    const p1 = cache.list("k", load);
    now = 10_000_000;
    const p2 = cache.list("k", load);
    eq(loads, 1);
    eq(p2, p1);

    slow.resolve("value");
    eq(await p2, "value");
  });
});
