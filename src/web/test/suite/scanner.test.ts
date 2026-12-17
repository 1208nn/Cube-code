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
    const matchers = buildMatchers(
      [{ id: "b1", url: "https://oss.example.com" }],
      ["myimg://(?<bucket>\\w+)/(?<key>.+?)"],
    );
    const refs = extractRefs("see myimg://photos/a.png here", matchers);
    assert.strictEqual(refs.length, 1);
    assert.strictEqual(refs[0].bucket, "photos");
  });

  test("invalid custom patterns are skipped silently", () => {
    const matchers = buildMatchers(
      [{ id: "b1", url: "https://oss.example.com" }],
      ["(["],
    );
    assert.strictEqual(matchers.length, 1);
  });

  test("matchers carry their backend id; custom patterns have none", () => {
    const matchers = buildMatchers(
      [
        { id: "a", url: "https://a.example.com" },
        { id: "b", url: "https://b.example.com" },
      ],
      ["myimg://(?<bucket>\\w+)/(?<key>.+?)"],
    );
    assert.strictEqual(matchers.length, 3);
    assert.strictEqual(matchers[0].backendId, "a");
    assert.strictEqual(matchers[1].backendId, "b");
    assert.strictEqual(matchers[2].backendId, undefined);
    const refs = extractRefs(
      "https://a.example.com/files/photos/x.png and myimg://p/k.png",
      matchers,
    );
    assert.strictEqual(refs.length, 2);
    assert.strictEqual(refs[0].backendId, "a");
    assert.strictEqual(refs[1].backendId, undefined);
  });

  test("the more specific URL wins on overlap", () => {
    const matchers = buildMatchers(
      [
        { id: "short", url: "https://oss.example.com" },
        { id: "long", url: "https://oss.example.com/files" },
      ],
      [],
    );
    assert.strictEqual(matchers[0].backendId, "long");
    const refs = extractRefs(
      "https://oss.example.com/files/files/photos/x.png",
      matchers,
    );
    assert.strictEqual(refs[0].backendId, "long");
    assert.strictEqual(refs[0].bucket, "photos");
  });

  test("cdn origin matches with its owning backend id", () => {
    const matchers = buildMatchers(
      [
        { id: "a", url: "https://a.example.com" },
        {
          id: "cdn",
          url: "https://oss.example.com",
          cdn: "https://cdn.example.com",
        },
      ],
      [],
    );
    assert.strictEqual(matchers.length, 3);
    const refs = extractRefs(
      "https://cdn.example.com/files/photos/x.png",
      matchers,
    );
    assert.strictEqual(refs.length, 1);
    assert.strictEqual(refs[0].backendId, "cdn");
    assert.strictEqual(refs[0].bucket, "photos");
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
