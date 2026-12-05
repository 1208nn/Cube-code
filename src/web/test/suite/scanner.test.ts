import * as assert from "assert";
import {
  buildDefaultPattern,
  buildMatchers,
  extractRefs,
} from "../../language/scanner";

suite("Cube reference scanner", () => {
  test("default pattern extracts bucket and decoded key", () => {
    const refs = extractRefs(
      "![x](https://oss.example.com/files/photos/a%20b/img.png)",
      [buildDefaultPattern("https://oss.example.com/")],
    );
    assert.strictEqual(refs.length, 1);
    assert.strictEqual(refs[0].bucket, "photos");
    assert.strictEqual(refs[0].key, "a b/img.png");
  });

  test("default pattern stops the key at a query string", () => {
    const refs = extractRefs(
      "![x](https://oss.example.com/files/photos/a.png?v=1)",
      [buildDefaultPattern("https://oss.example.com/")],
    );
    assert.strictEqual(refs.length, 1);
    assert.strictEqual(refs[0].key, "a.png");
  });

  test("custom pattern with named groups is supported", () => {
    const matchers = buildMatchers("https://oss.example.com", [
      "myimg://(?<bucket>\\w+)/(?<key>.+?)",
    ]);
    const refs = extractRefs("see myimg://photos/a.png here", matchers);
    assert.strictEqual(refs.length, 1);
    assert.strictEqual(refs[0].bucket, "photos");
  });

  test("invalid custom patterns are skipped silently", () => {
    const matchers = buildMatchers("https://oss.example.com", ["(["]);
    assert.strictEqual(matchers.length, 1);
  });

  test("extractRefs respects max", () => {
    const matcher = buildDefaultPattern("https://oss.example.com");
    const text = [
      "https://oss.example.com/files/a/1.png",
      "https://oss.example.com/files/b/2.png",
      "https://oss.example.com/files/c/3.png",
    ].join(" ");
    assert.strictEqual(extractRefs(text, [matcher], 2).length, 2);
    assert.strictEqual(extractRefs(text, [matcher]).length, 3);
  });
});
