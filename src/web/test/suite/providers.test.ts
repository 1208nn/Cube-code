import * as assert from "assert";
import * as vscode from "vscode";
import { isMissingFile, refPrefix } from "../../language/providers";
import { buildMatchers } from "../../language/scanner";

suite("reference completion prefix", () => {
  test("Cube URLs split after files/ just as before", () => {
    const matchers = buildMatchers(
      [{ id: "b", url: "https://oss.example.com", type: "cube" }],
      [],
    );
    assert.deepStrictEqual(
      refPrefix("see https://oss.example.com/files/photos/a%20b/im", matchers),
      { bucket: "photos", dir: "a b", partial: "im" },
    );
  });

  test("S3 URLs split straight from the endpoint", () => {
    const matchers = buildMatchers(
      [{ id: "s", url: "https://s3.example.com", type: "s3" }],
      [],
    );
    assert.deepStrictEqual(
      refPrefix("see https://s3.example.com/photos/a%20b/im", matchers),
      { bucket: "photos", dir: "a b", partial: "im" },
    );
  });

  test("a partial bucket still lists buckets on both backends", () => {
    const matchers = buildMatchers(
      [
        { id: "b", url: "https://oss.example.com", type: "cube" },
        { id: "s", url: "https://s3.example.com", type: "s3" },
      ],
      [],
    );
    assert.deepStrictEqual(refPrefix("https://s3.example.com/pho", matchers), {
      bucket: "",
      dir: "",
      partial: "pho",
    });
    assert.deepStrictEqual(
      refPrefix("https://oss.example.com/files/pho", matchers),
      { bucket: "", dir: "", partial: "pho" },
    );
  });
});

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
