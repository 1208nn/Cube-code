import * as assert from "assert";
import { deq, eq } from "./backendStub";
import { formatBytes, withFileProgress, withTransfer } from "../../util";

suite("formatBytes", () => {
  test("uses B/KB/MB/GB with one decimal", () => {
    eq(formatBytes(512), "512 B");
    eq(formatBytes(2048), "2.0 KB");
    eq(formatBytes(5 * 1024 * 1024), "5.0 MB");
    eq(formatBytes(1024 ** 3), "1.0 GB");
    // Rounds up into the next unit instead of showing "1024.0 KB".
    eq(formatBytes(1024 * 1024 - 1), "1.0 MB");
  });
});

suite("withTransfer", () => {
  test("cancellation resolves false instead of throwing", async () => {
    const done = await withTransfer("test", async () => {
      throw new DOMException("Aborted", "AbortError");
    });
    eq(done, false);
  });
});

suite("withFileProgress", () => {
  const runWithReports = (
    items: string[],
    run: (
      s: string,
      onProgress: (loaded: number, total: number) => void,
    ) => Promise<boolean>,
  ) => {
    const reports: { increment?: number; message?: string }[] = [];
    return withFileProgress(
      { report: (r) => reports.push(r) },
      items,
      (s) => s,
      (s, _label, onProgress) => run(s, onProgress),
    ).then((done) => ({ done, reports }));
  };

  test("weights byte progress across files and stops early", async () => {
    const { done, reports } = await runWithReports(
      ["a", "b", "c"],
      async (s, onProgress) => {
        onProgress(5, 10);
        return s !== "b";
      },
    );
    eq(done, false);
    deq(
      reports.map((r) => r.increment),
      [undefined, 17, 16, undefined, 17],
    );
    eq(reports[1].message, "a 5 B / 10 B");
  });

  test("caps byte progress within the current file's share", async () => {
    const { reports } = await runWithReports(
      ["a", "b"],
      async (_s, onProgress) => {
        onProgress(20, 10);
        return true;
      },
    );
    assert.ok(reports.every((r) => (r.increment ?? 0) <= 50));
  });

  test("reports received bytes only when the total is unknown", async () => {
    const { done, reports } = await runWithReports(
      ["a"],
      async (_s, onProgress) => {
        onProgress(2048, 0);
        return true;
      },
    );
    eq(done, true);
    eq(reports[1].message, "a 2.0 KB");
  });

  test("throttles byte messages to percentage changes when total is known", async () => {
    const { reports } = await runWithReports(["a"], async (_s, onProgress) => {
      for (let n = 1; n <= 100; n++) onProgress(n, 10000);
      return true;
    });
    // 100 byte updates collapse to two percentage changes plus the final report.
    const byteMessages = reports.filter((r) => r.message?.includes("/"));
    assert.ok(byteMessages.length <= 3);
    // The final report shows the real byte count, not a throttled one.
    eq(
      reports[reports.length - 1].message,
      `a ${formatBytes(100)} / ${formatBytes(10000)}`,
    );
  });
});
