import * as vscode from "vscode";
import {
  getDefaultBucketRef,
  setContext,
  setDefaultBucketRef,
  setShowAllBuckets,
} from "../state";
import type { BucketRef } from "../types";
import type { CubeNode } from "../tree";
import type { CommandContext } from "./shared";

const { t } = vscode.l10n;

export function registerBucketCommands(
  ctx: CommandContext,
): vscode.Disposable[] {
  const { reg, registry, backendFor, tree } = ctx;

  const setShowAll = (show: boolean): void => {
    setShowAllBuckets(show);
    setContext("cube-oss.showAllBuckets", show);
    tree.refresh();
  };

  const setDefault = async (ref: BucketRef | undefined): Promise<void> => {
    await setDefaultBucketRef(ref);
    await vscode.window.showInformationMessage(
      ref
        ? t(
            "Cube: {0} set as the default bucket for this workspace.",
            ref.bucket,
          )
        : t("Cube: Default bucket cleared for this workspace."),
    );
  };

  return [
    reg("cube.setDefaultBucket", async () => {
      const current = getDefaultBucketRef();
      const currentRef = current && registry.resolveBucketRef(current);
      const multi = registry.list().length > 1;
      const items: (vscode.QuickPickItem & { ref?: BucketRef })[] = [];
      for (const b of registry.list())
        try {
          for (const bucket of await backendFor(b.id).listBuckets())
            items.push({
              label: bucket,
              description:
                currentRef?.backendId === b.id && currentRef.bucket === bucket
                  ? t("Current default")
                  : multi
                    ? b.name
                    : undefined,
              ref: { backend: b.name, bucket },
            });
        } catch {
          // Skipping an unreachable backend beats failing the whole picker.
        }
      if (current)
        items.push({
          label: t("Clear default bucket"),
          description: current.bucket,
        });
      const pick = await vscode.window.showQuickPick(items, {
        title: t("Cube: Set the default bucket for this workspace"),
      });
      if (!pick) return;
      await setDefault(pick.ref);
    }),

    reg("cube.clearDefaultBucket", () => setDefault(undefined)),

    reg("cube.loadMore", (node: Extract<CubeNode, { kind: "more" }>) =>
      tree.loadMore(node),
    ),

    reg("cube.setBucketAsDefault", async (node?: CubeNode) => {
      if (node?.kind !== "bucket") return;
      const backend = registry
        .list()
        .find((b) => b.id === node.backendId)?.name;
      if (!backend) return;
      await setDefault({ backend, bucket: node.bucket });
    }),

    // Session-only toggle: the flag resets on reload, and the menu swaps
    // entries the same way the filename/WebP toggles do.
    reg("cube.showAllBuckets", () => setShowAll(true)),
    reg("cube.showDefaultBucketOnly", () => setShowAll(false)),
  ];
}
