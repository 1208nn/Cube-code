import { deq } from "./backendStub";
import { refPrefix } from "../../language/providers";
import { buildMatchers } from "../../language/scanner";

suite("reference completion prefix", () => {
  test("Cube URLs split after files/ just as before", () => {
    const matchers = buildMatchers(
      [{ id: "b", url: "https://oss.example.com", type: "cube" }],
      [],
    );
    deq(
      refPrefix("see https://oss.example.com/files/photos/a%20b/im", matchers),
      { bucket: "photos", dir: "a b", partial: "im" },
    );
  });

  test("S3 URLs split straight from the endpoint", () => {
    const matchers = buildMatchers(
      [{ id: "s", url: "https://s3.example.com", type: "s3" }],
      [],
    );
    deq(refPrefix("see https://s3.example.com/photos/a%20b/im", matchers), {
      bucket: "photos",
      dir: "a b",
      partial: "im",
    });
  });

  test("a partial bucket still lists buckets on both backends", () => {
    const matchers = buildMatchers(
      [
        { id: "b", url: "https://oss.example.com", type: "cube" },
        { id: "s", url: "https://s3.example.com", type: "s3" },
      ],
      [],
    );
    deq(refPrefix("https://s3.example.com/pho", matchers), {
      bucket: "",
      dir: "",
      partial: "pho",
    });
    deq(refPrefix("https://oss.example.com/files/pho", matchers), {
      bucket: "",
      dir: "",
      partial: "pho",
    });
  });
});
