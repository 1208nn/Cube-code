import * as vscode from "vscode";
import { AuthError, ConfigError, CubeClient } from "../api";
import { formatSize } from "../tree/types";
import { buildMatchers, CubeRef, extractRefs } from "./scanner";

const IMAGE_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "bmp",
  "svg",
  "ico",
  "tiff",
]);

export const DEFAULT_LANGUAGES = [
  "markdown",
  "html",
  "json",
  "yaml",
  "javascript",
  "typescript",
];

export interface LanguageDeps {
  client: CubeClient;
}

export function documentSelector(): vscode.DocumentSelector {
  const languages = vscode.workspace
    .getConfiguration("cube-oss")
    .get<string[]>("references.languages", DEFAULT_LANGUAGES);
  return languages.map((language) => ({ language, scheme: "file" }));
}

export function cubeUri(bucket: string, key: string): vscode.Uri {
  return vscode.Uri.from({ scheme: "cube", authority: bucket, path: `/${key}` });
}

function getMatchers() {
  const config = vscode.workspace.getConfiguration("cube-oss");
  return buildMatchers(
    config.get("apiUrl", ""),
    config.get("references.patterns", []),
  );
}

function isImage(ref: CubeRef): boolean {
  const ext = ref.key.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
}

function refAt(
  document: vscode.TextDocument,
  position: vscode.Position,
): CubeRef | undefined {
  const offset = document.offsetAt(position);
  return extractRefs(document.getText(), getMatchers().matchers).find(
    (ref) => ref.index <= offset && offset <= ref.index + ref.length,
  );
}

interface RefPrefix {
  bucket: string;
  dir: string;
  partial: string;
}

/**
 * Longest in-line reference prefix ending at the cursor, e.g. for
 * "...files/photos/a b/im" -> bucket "photos", dir "a b", partial "im".
 * An empty bucket means the user is still typing the bucket name.
 */
function refPrefix(lineText: string): RefPrefix | undefined {
  const idx = lineText.lastIndexOf("files/");
  if (idx === -1) {
    return undefined;
  }
  // `fileUrl` always emits ".../files/", so a real reference has "/" (or line
  // start) right before "files/". Otherwise words like "profiles/" or
  // "my files/" would falsely trigger bucket completion.
  if (idx > 0 && lineText[idx - 1] !== "/") {
    return undefined;
  }
  const rest = lineText.slice(idx + "files/".length);
  if (/[\s"'()<>]/.test(rest)) {
    return undefined;
  }
  const slash = rest.indexOf("/");
  if (slash === -1) {
    return { bucket: "", dir: "", partial: rest };
  }
  const remainder = rest.slice(slash + 1);
  const lastSlash = remainder.lastIndexOf("/");
  return {
    bucket: rest.slice(0, slash),
    dir: lastSlash === -1 ? "" : remainder.slice(0, lastSlash),
    partial: remainder.slice(lastSlash + 1),
  };
}

export function registerCompletionProvider(
  deps: LanguageDeps,
  selector: vscode.DocumentSelector,
): vscode.Disposable {
  return vscode.languages.registerCompletionItemProvider(
    selector,
    {
      async provideCompletionItems(document, position) {
        const lineStart = new vscode.Position(position.line, 0);
        const parsed = refPrefix(
          document.getText(new vscode.Range(lineStart, position)),
        );
        if (!parsed) {
          return undefined;
        }
        try {
          const results = parsed.bucket
            ? (
                await vscode.workspace.fs.readDirectory(
                  cubeUri(parsed.bucket, parsed.dir),
                )
              ).map(([name, type]) => ({
                name,
                isDir: type === vscode.FileType.Directory,
              }))
            : (await deps.client.listBuckets()).map((name) => ({
                name,
                isDir: true,
              }));
          const range = new vscode.Range(
            position.line,
            position.character - parsed.partial.length,
            position.line,
            position.character,
          );
          return results.map(({ name, isDir }) => {
            const item = new vscode.CompletionItem(
              name,
              isDir
                ? vscode.CompletionItemKind.Folder
                : vscode.CompletionItemKind.File,
            );
            item.insertText = isDir ? `${name}/` : name;
            item.range = range;
            return item;
          });
        } catch {
          return undefined;
        }
      },
    },
    "/",
    ".",
  );
}

export function registerDefinitionProvider(
  selector: vscode.DocumentSelector,
): vscode.Disposable {
  return vscode.languages.registerDefinitionProvider(selector, {
    provideDefinition(document, position) {
      const ref = refAt(document, position);
      if (!ref) {
        return undefined;
      }
      return new vscode.Location(
        cubeUri(ref.bucket, ref.key),
        new vscode.Position(0, 0),
      );
    },
  });
}

export function registerHoverProvider(
  deps: LanguageDeps,
  selector: vscode.DocumentSelector,
): vscode.Disposable {
  return vscode.languages.registerHoverProvider(selector, {
    async provideHover(document, position) {
      const ref = refAt(document, position);
      if (!ref) {
        return undefined;
      }
      const name = ref.key.split("/").pop() ?? ref.key;
      const md = new vscode.MarkdownString();
      // Remote http(s) images in hovers are only rendered when trusted.
      md.isTrusted = true;
      md.appendMarkdown(`**${name}**\n\n`);
      let stat: vscode.FileStat | undefined;
      try {
        stat = await vscode.workspace.fs.stat(cubeUri(ref.bucket, ref.key));
      } catch {
        stat = undefined;
      }
      let url: string | undefined;
      try {
        url =
          stat && isImage(ref)
            ? deps.client.thumbnailUrl(ref.bucket, ref.key)
            : deps.client.fileUrl(ref.bucket, ref.key);
      } catch {
        url = undefined;
      }
      if (url) {
        md.appendMarkdown(
          stat && isImage(ref)
            ? `![${name}](${url}|width=200,height=200)\n\n`
            : `[${url}](${url})\n\n`,
        );
      }
      if (stat?.size) {
        md.appendMarkdown(
          `${vscode.l10n.t("Size: {0}", formatSize(stat.size))}\n\n`,
        );
      }
      if (stat?.mtime) {
        md.appendMarkdown(
          vscode.l10n.t("Modified: {0}", new Date(stat.mtime).toLocaleString()),
        );
      }
      return { contents: [md] };
    },
  });
}

function isSilentError(e: unknown): boolean {
  return (
    e instanceof AuthError ||
    e instanceof ConfigError ||
    (e instanceof vscode.FileSystemError && e.code === "Unavailable")
  );
}

export async function validateDocument(
  collection: vscode.DiagnosticCollection,
  document: vscode.TextDocument,
): Promise<void> {
  const refs = extractRefs(document.getText(), getMatchers().matchers);
  const diags: vscode.Diagnostic[] = [];
  for (const ref of refs) {
    try {
      await vscode.workspace.fs.stat(cubeUri(ref.bucket, ref.key));
    } catch (e) {
      // Unconfigured backend or transient unavailability: stay silent.
      if (isSilentError(e)) {
        collection.set(document.uri, []);
        return;
      }
      const range = new vscode.Range(
        document.positionAt(ref.index),
        document.positionAt(ref.index + ref.length),
      );
      const diag = new vscode.Diagnostic(
        range,
        vscode.l10n.t(
          "Cube reference points to a missing file: {0}/{1}",
          ref.bucket,
          ref.key,
        ),
        vscode.DiagnosticSeverity.Warning,
      );
      diag.source = "cube-oss";
      diags.push(diag);
    }
  }
  collection.set(document.uri, diags);
}
