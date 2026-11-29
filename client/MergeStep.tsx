import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Text, View } from "react-native";
import type { MergeConfirmation, MergeMethod, TaskView } from "../shared/rpc.ts";
import { Docked } from "./dock.tsx";
import { useMergePr } from "./hooks.ts";
import { Button, ConfirmStrip, ErrorText, SPACE, TYPE } from "./ui.tsx";

type Theme = PluginSurfaceProps["theme"];

const METHOD_VERB: Record<MergeMethod, string> = { merge: "Merges", squash: "Squash-merges", rebase: "Rebase-merges" };

export type Rebase = { label: string; busy: boolean; error: unknown; start: (confirmation: MergeConfirmation, done: () => void) => void };

/**
 * Merge PR's confirmation (decision 44), in place of the step's buttons: one line of what merging does,
 * from what GitHub says about the PR now, and Merge merges at the head shown there. A PR that conflicts
 * with its base offers, where the step has a changes step, to have that step's agent rebase it
 * instead, so the conflict isn't a dead end; a refused merge offers Try merge again.
 */
export function MergeConfirm({ pr, theme, rebase, next }: { pr: ReturnType<typeof useMergePr>; theme: Theme; rebase?: Rebase; /** The step a merge moves the task to. */ next?: string }) {
  const { opening, merging } = pr;
  const c = opening.data!;
  const close = () => {
    opening.reset();
    merging.reset();
  };
  const rebasing = rebase && c.conflicts ? rebase : null;
  const consequence =
    c.blockedReason ??
    (!c.method
      ? "The repository allows no merge method."
      : c.mergeStep
        ? `${METHOD_VERB[c.method]} PR #${c.prNumber} into ${c.baseBranch} at ${c.headSha.slice(0, 7)}. Nobody looks at it after.`
        : `${METHOD_VERB[c.method]} at ${c.headSha.slice(0, 7)}${next ? ` and moves the task to ${next}` : ""}. ${c.deletesBranch ? `Deletes ${c.headBranch} on GitHub.` : "The branch is kept."}`);
  return (
    <ConfirmStrip
      theme={theme}
      icon="GitMerge"
      question={`Merge PR #${c.prNumber} into ${c.baseBranch}?`}
      consequence={consequence}
      verb={rebasing ? rebasing.label : merging.error ? "Try merge again" : "Merge"}
      tone="forward"
      busy={rebasing ? rebasing.busy && "Sending…" : merging.isPending && "Merging…"}
      disabled={!rebasing && (!!c.blockedReason || !c.method)}
      error={merging.error ?? rebase?.error}
      onConfirm={() => (rebasing ? rebasing.start(c, close) : merging.mutate(c))}
      onCancel={close}
    >
      {c.warnings.map((w) => (
        <View key={w} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
          <Icon name="TriangleAlert" size={12} color={theme.colors.statusWarning} />
          <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta }}>{w}</Text>
        </View>
      ))}
    </ConfirmStrip>
  );
}

/**
 * Run Merge (FEAT-460): a merge step whose merge didn't run, because the task was moved there by hand or the
 * tracker restarted. It confirms first, with the merge step's own checks, and nobody looks at the PR after.
 */
export function RunMerge({ task, theme }: { task: TaskView; theme: Theme }) {
  const pr = useMergePr(task.id);
  return (
    <View style={{ gap: SPACE.md }}>
      <ErrorText theme={theme} error={pr.opening.error} />
      <Docked>
        {pr.opening.data ? (
          <MergeConfirm pr={pr} theme={theme} />
        ) : (
          <Button theme={theme} kind="primary" fullWidth label="Run Merge…" pending={pr.opening.isPending ? "Checking the PR…" : undefined} onPress={() => pr.opening.mutate()} />
        )}
      </Docked>
    </View>
  );
}
