import * as assert from "assert";
import type * as vscode from "vscode";
import {
  abortSignal,
  formatBytes,
  progressReporter,
  withFileProgress,
  withTransfer,
} from "../../util";

suite("progressReporter", () => {
  test("reports only positive percentage deltas", () => {
    const increments: number[] = [];
    const report = progressReporter({
      report: ({ increment }) => increments.push(increment ?? 0),
    });
    report(0.1);
    report(0.25);
    report(0.25);
    report(0.6);
    report(1);
    assert.deepStrictEqual(increments, [10, 15, 0, 35, 40]);
  });

  test("keeps the last message when not provided", () => {
    const messages: (string | undefined)[] = [];
    const report = progressReporter({
      report: ({ message }) => messages.push(message),
    });
    report(0.5, "half");
    report(1);
    assert.deepStrictEqual(messages, ["half", "half"]);
  });
});

suite("formatBytes", () => {
  test("uses B/KB/MB/GB with one decimal", () => {
    assert.strictEqual(formatBytes(512), "512 B");
    assert.strictEqual(formatBytes(2048), "2.0 KB");
    assert.strictEqual(formatBytes(5 * 1024 * 1024), "5.0 MB");
    assert.strictEqual(formatBytes(1024 ** 3), "1.0 GB");
    // Rounds up into the next unit instead of showing "1024.0 KB".
    assert.strictEqual(formatBytes(1024 * 1024 - 1), "1.0 MB");
  });
});

suite("abortSignal", () => {
  test("aborts then disposes the token listener", () => {
    const listeners: (() => void)[] = [];
    let disposed = false;
    const token = {
      onCancellationRequested: (cb: () => void) => {
        listeners.push(cb);
        return {
          dispose: () => {
            disposed = true;
          },
        };
      },
    } as unknown as vscode.CancellationToken;
    const signal = abortSignal(token);
    assert.strictEqual(signal.aborted, false);
    for (const cb of listeners) cb();
    assert.strictEqual(signal.aborted, true);
    assert.strictEqual(disposed, true);
  });
});

suite("withTransfer", () => {
  test("cancellation resolves false instead of throwing", async () => {
    const done = await withTransfer("test", async () => {
      throw new DOMException("Aborted", "AbortError");
    });
    assert.strictEqual(done, false);
  });
});

suite("withFileProgress", () => {
  test("weights byte progress across files and stops early", async () => {
    const reports: { increment?: number; message?: string }[] = [];
    const done = await withFileProgress(
      { report: (v) => reports.push(v) },
      ["a", "b", "c"],
      (s) => s,
      async (s, _label, onProgress) => {
        onProgress(5, 10);
        return s !== "b";
      },
    );
    assert.strictEqual(done, false);
    assert.deepStrictEqual(
      reports.map((r) => r.increment),
      [undefined, 17, 16, undefined, 17],
    );
    assert.strictEqual(reports[1].message, "a 5 B / 10 B");
  });

  test("caps byte progress within the current file's share", async () => {
    const increments: number[] = [];
    await withFileProgress(
      { report: ({ increment }) => increments.push(increment ?? 0) },
      ["a", "b"],
      (s) => s,
      async (_s, _label, onProgress) => {
        onProgress(20, 10);
        return true;
      },
    );
    assert.ok(increments.every((n) => n <= 50));
  });

  test("reports received bytes only when the total is unknown", async () => {
    const reports: { increment?: number; message?: string }[] = [];
    const done = await withFileProgress(
      { report: (v) => reports.push(v) },
      ["a"],
      (s) => s,
      async (_s, _label, onProgress) => {
        onProgress(2048, 0);
        return true;
      },
    );
    assert.strictEqual(done, true);
    assert.strictEqual(reports[1].message, "a 2.0 KB");
  });

  test("throttles byte messages to percentage changes when total is known", async () => {
    const reports: { increment?: number; message?: string }[] = [];
    await withFileProgress(
      { report: (v) => reports.push(v) },
      ["a"],
      (s) => s,
      async (_s, _label, onProgress) => {
        for (let n = 1; n <= 100; n++) onProgress(n, 10000);
        return true;
      },
    );
    // 100 byte updates collapse to two percentage changes plus the final report.
    const byteMessages = reports.filter((r) => r.message?.includes("/"));
    assert.ok(byteMessages.length <= 3);
    // The final report shows the real byte count, not a throttled one.
    assert.strictEqual(
      reports[reports.length - 1].message,
      `a ${formatBytes(100)} / ${formatBytes(10000)}`,
    );
  });
});
