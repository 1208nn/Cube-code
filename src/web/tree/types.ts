import * as vscode from "vscode";
import type { FileMeta } from "../types";

export type CubeNode =
  | { kind: "backend"; backendId: string; name: string }
  | { kind: "bucket"; backendId: string; bucket: string }
  | { kind: "dir"; backendId: string; bucket: string; key: string }
  | { kind: "more"; backendId: string; bucket: string; location: string }
  | {
      kind: "file";
      backendId: string;
      bucket: string;
      key: string;
      meta: FileMeta;
    };

/** Object key for a node (files/dirs). Dir keys end with '/'. */
export function nodeKey(node: CubeNode): string {
  return "key" in node ? node.key : "";
}

// `cube://{backendId}/{bucket}/{key}` — bucket rides in the path so keys stay
// one segment per path component.
export const nodeUriString = (node: CubeNode): string => {
  const key = nodeKey(node).split("/").map(encodeURIComponent).join("/");
  const bucket =
    node.kind === "backend" ? "" : `/${encodeURIComponent(node.bucket)}`;
  return `cube://${encodeURIComponent(node.backendId)}${bucket}/${key}`;
};

export function nodeUri(node: CubeNode): vscode.Uri {
  return vscode.Uri.parse(nodeUriString(node));
}
