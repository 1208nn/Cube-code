import * as assert from "assert";
import { S3Client } from "../../backends/s3";
import { ApiError, AuthError } from "../../backends/errors";
import type { S3Credentials } from "../../backends/sigv4";
import { signRequest } from "../../backends/sigv4";

const CREDENTIALS: S3Credentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

suite("signRequest (SigV4)", () => {
  // AWS docs "Example: GET Object" (examplebucket/test.txt, 20130524).
  test("matches the AWS documented GET Object vector", async () => {
    const signed = await signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { Range: "bytes=0-9" },
      payload: new Uint8Array(0),
      credentials: CREDENTIALS,
      region: "us-east-1",
      now: new Date("2013-05-24T00:00:00Z"),
    });
    assert.strictEqual(signed["x-amz-date"], "20130524T000000Z");
    assert.strictEqual(
      signed["x-amz-content-sha256"],
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.strictEqual(
      signed.authorization,
      "AWS4-HMAC-SHA256 " +
        "Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  test("marks bodies without a known hash as UNSIGNED-PAYLOAD", async () => {
    const signed = await signRequest({
      method: "GET",
      url: new URL("https://s3.example.com/bucket"),
      credentials: CREDENTIALS,
      region: "us-east-1",
      now: new Date("2026-01-02T03:04:05Z"),
    });
    assert.strictEqual(signed["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");
    assert.match(
      signed.authorization,
      /SignedHeaders=host;x-amz-content-sha256;x-amz-date,/,
    );
  });

  test("signs the session token header when present", async () => {
    const signed = await signRequest({
      method: "GET",
      url: new URL("https://s3.example.com/bucket"),
      credentials: { ...CREDENTIALS, sessionToken: "tok" },
      region: "us-east-1",
      now: new Date("2026-01-02T03:04:05Z"),
    });
    assert.strictEqual(signed["x-amz-security-token"], "tok");
    assert.match(
      signed.authorization,
      /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/,
    );
  });
});

const client = () =>
  new S3Client(
    () => ({ url: "https://s3.example.com", region: "us-east-1" }),
    async () => CREDENTIALS,
  );

const xmlResponse = (body: string, status = 200): Response =>
  new Response(body, { status });

suite("S3Client listing", () => {
  const originalFetch = globalThis.fetch;

  teardown(() => {
    globalThis.fetch = originalFetch;
  });

  test("parses Contents and CommonPrefixes into FileMeta", async () => {
    const urls: URL[] = [];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      urls.push(new URL((input as URL).toString()));
      return xmlResponse(
        `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <IsTruncated>false</IsTruncated>
          <Contents>
            <Key>photos/a.png</Key>
            <LastModified>2024-01-01T00:00:00.000Z</LastModified>
            <Size>123</Size>
          </Contents>
          <Contents>
            <Key>photos/readme.txt</Key>
            <LastModified>2024-01-02T00:00:00.000Z</LastModified>
            <Size>45</Size>
          </Contents>
          <CommonPrefixes>
            <Prefix>photos/dir/</Prefix>
          </CommonPrefixes>
        </ListBucketResult>`,
      );
    };
    const metas = await client().listFiles("bucket", "photos");
    assert.deepStrictEqual(
      metas.map((m) => [m.name, m.type, m.size, m.object_key]),
      [
        ["a.png", "image", 123, "photos/a.png"],
        ["readme.txt", "binary", 45, "photos/readme.txt"],
        ["dir", "dir", 0, "photos/dir/"],
      ],
    );
    assert.strictEqual(urls.length, 1);
    assert.strictEqual(
      urls[0].search,
      "?list-type=2&delimiter=%2F&prefix=photos%2F",
    );
  });

  test("percent-encodes the prefix the way the canonical query does", async () => {
    const urls: URL[] = [];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      urls.push(new URL((input as URL).toString()));
      return xmlResponse(
        "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
      );
    };
    await client().listFiles("bucket", "my photos");
    assert.ok(urls[0].search.includes("prefix=my%20photos%2F"));
    assert.ok(!urls[0].search.includes("+"));
  });

  test("decodes named and numeric XML entities in keys", async () => {
    globalThis.fetch = async () =>
      xmlResponse(
        // MinIO (Go xml) writes ' as &#39; and " as &#34;.
        `<ListBucketResult>
          <IsTruncated>false</IsTruncated>
          <Contents>
            <Key>photos/it&#39;s &#34;a&amp;b&#x27;.png</Key>
            <Size>9</Size>
          </Contents>
          <Contents>
            <Key>photos/&lt;tag&gt;.txt</Key>
            <Size>1</Size>
          </Contents>
        </ListBucketResult>`,
      );
    const metas = await client().listFiles("bucket", "");
    assert.deepStrictEqual(
      metas.map((m) => [m.name, m.object_key]),
      [
        [`it's "a&b'.png`, `photos/it's "a&b'.png`],
        ["<tag>.txt", "photos/<tag>.txt"],
      ],
    );
  });

  test("does not accumulate continuation tokens across pages", async () => {
    // Tokens with "/" also cover the percent-encoding of the query value.
    const pages = [
      `<ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>next/1</NextContinuationToken>
        <Contents><Key>a.png</Key><Size>1</Size></Contents>
      </ListBucketResult>`,
      `<ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>next/2</NextContinuationToken>
        <Contents><Key>b.png</Key><Size>2</Size></Contents>
      </ListBucketResult>`,
      `<ListBucketResult>
        <IsTruncated>false</IsTruncated>
        <Contents><Key>c.png</Key><Size>3</Size></Contents>
      </ListBucketResult>`,
    ];
    const urls: URL[] = [];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      urls.push(new URL((input as URL).toString()));
      return xmlResponse(pages[urls.length - 1] ?? "");
    };
    const metas = await client().listFiles("bucket", "");
    assert.deepStrictEqual(
      metas.map((m) => m.name),
      ["a.png", "b.png", "c.png"],
    );
    assert.strictEqual(urls.length, 3);
    assert.ok(!urls[0].search.includes("continuation-token"));
    assert.ok(urls[1].search.includes("continuation-token=next%2F1"));
    // Page 3 carries exactly one token — page 2's — not a stale first one.
    assert.strictEqual(
      urls[2].search.split("continuation-token").length - 1,
      1,
    );
    assert.ok(urls[2].search.includes("continuation-token=next%2F2"));
  });

  test("lists buckets from ListAllMyBucketsResult", async () => {
    globalThis.fetch = async () =>
      xmlResponse(
        `<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <Buckets>
            <Bucket><Name>one</Name></Bucket>
            <Bucket><Name>two</Name></Bucket>
          </Buckets>
        </ListAllMyBucketsResult>`,
      );
    assert.deepStrictEqual(await client().listBuckets(), ["one", "two"]);
  });
});

suite("S3Client errors", () => {
  const originalFetch = globalThis.fetch;

  teardown(() => {
    globalThis.fetch = originalFetch;
  });

  test("maps AccessDenied XML to AuthError", async () => {
    globalThis.fetch = async () =>
      xmlResponse(
        `<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`,
        403,
      );
    await assert.rejects(client().listBuckets(), AuthError);
  });

  test("maps HTTP 403 with an unknown code to AuthError (expired session token)", async () => {
    globalThis.fetch = async () =>
      xmlResponse(
        `<Error><Code>ExpiredToken</Code><Message>The provided token is expired</Message></Error>`,
        403,
      );
    await assert.rejects(client().listBuckets(), AuthError);
  });

  test("maps other error XML to ApiError with the HTTP status", async () => {
    globalThis.fetch = async () =>
      xmlResponse(
        `<Error><Code>NoSuchBucket</Code><Message>The bucket does not exist</Message></Error>`,
        404,
      );
    try {
      await client().listBuckets();
      assert.fail("expected ApiError");
    } catch (e) {
      assert.ok(e instanceof ApiError);
      assert.strictEqual(e.code, 404);
      assert.strictEqual(e.message, "The bucket does not exist");
    }
  });

  test("missing credentials surface as AuthError", async () => {
    const c = new S3Client(
      () => ({ url: "https://s3.example.com", region: "us-east-1" }),
      async () => undefined,
    );
    await assert.rejects(c.listBuckets(), AuthError);
  });

  test("empty endpoint URL surfaces as ConfigError", async () => {
    const c = new S3Client(
      () => ({ url: "  ", region: "us-east-1" }),
      async () => CREDENTIALS,
    );
    await assert.rejects(c.listBuckets(), /S3 endpoint/);
  });
});

suite("S3Client URLs", () => {
  test("fileUrl is the path-style URL with per-segment encoding", () => {
    const c = client();
    assert.strictEqual(
      c.fileUrl("my bucket", "photos/a b.png"),
      "https://s3.example.com/my%20bucket/photos/a%20b.png",
    );
    // !'()* are percent-encoded on the wire, matching the canonical URI
    // (encodeURIComponent would leave them bare) — for buckets too.
    assert.strictEqual(
      c.fileUrl("bucket", "it's (1).png"),
      "https://s3.example.com/bucket/it%27s%20%281%29.png",
    );
    assert.strictEqual(
      c.fileUrl("b(1)", "k"),
      "https://s3.example.com/b%281%29/k",
    );
    assert.strictEqual(
      c.thumbnailUrl("bucket", "a.png"),
      c.fileUrl("bucket", "a.png"),
    );
  });
});
