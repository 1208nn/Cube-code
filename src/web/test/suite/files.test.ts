import { eq } from "./backendStub";
import { commonDir } from "../../commands/files";

suite("commonDir", () => {
  test("ignores non-contiguous shared segments", () => {
    eq(commonDir(["x/shared/a.pdf", "y/shared/a.pdf"]), "");
  });

  test("returns contiguous common directory prefixes", () => {
    eq(commonDir(["a/b/x.txt", "a/b/y.txt"]), "a/b/");
    eq(commonDir(["a/b.txt", "a/c.txt"]), "a/");
  });
});
