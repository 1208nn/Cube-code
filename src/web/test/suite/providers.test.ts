import * as assert from "assert";
import * as vscode from "vscode";
import { isMissingFile } from "../../language/providers";

suite("reference diagnostics", () => {
  test("only a definite FileNotFound counts as a missing reference", () => {
    const uri = vscode.Uri.parse("cube://b/bucket/a.md");
    assert.strictEqual(
      isMissingFile(vscode.FileSystemError.FileNotFound(uri)),
      true,
    );
    // Offline, 5xx and unconfigured say nothing about the file itself.
    assert.strictEqual(
      isMissingFile(new Error("Network error: Failed to fetch")),
      false,
    );
    assert.strictEqual(
      isMissingFile(vscode.FileSystemError.Unavailable("busy")),
      false,
    );
  });
});
