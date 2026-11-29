import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { waitsOnYou } from "../shared/ball.ts";
import { isTaskNotFound } from "../shared/errors.ts";
import type { AgentSettings, TaskModels } from "../shared/agent-settings.ts";
import {
  boardGetRpc,
  taskModelsRpc,
  taskModelsSetRpc,
  deployPrepareRpc,
  mergePrepareRpc,
  mergeStartRpc,
  needsYouCountRpc,
  needsYouListRpc,
  hostSettingsGetRpc,
  hostSettingsSaveRpc,
  projectFilesListRpc,
  projectsListRpc,
  sessionModelsRpc,
  sessionModesRpc,
  sessionProvidersRpc,
  taskApproveRpc,
  taskArchiveRpc,
  taskByWorkspaceRpc,
  taskGetRpc,
  taskRefreshPrRpc,
  taskRequestChangesRpc,
  taskSearchRpc,
  trackerStatusRpc,
  type AttachmentOwner,
  type AttachmentView,
  type CardView,
  type DeployConfirmation,
  type MergeConfirmation,
  type SettledQuery,
  type TaskEventView,
  type TaskView,
} from "../shared/rpc.ts";
import { WORKSPACE_ARCHIVED_IN_PASEO } from "../shared/done-actions.ts";
import { rebaseFeedback } from "../shared/change-request-prompt.ts";
import { changeRoutes } from "../shared/change-routes.ts";
import { DONE, type Track } from "../shared/tracks.ts";
import { prKeptFresh } from "../shared/pull-request.ts";
import { ownMove, useAcknowledge } from "./acknowledge.ts";
import { useOnTop } from "./board-state.ts";
import { onWorkspacePage, openBoard, openTaskScreen, type TaskScreenTarget } from "./host.ts";
import { liveSessions } from "./live-sessions.ts";

const POLL_MS = 3000;
/**
 * Which task a workspace belongs to rarely changes, and the app's own actions refresh it at once
 * (`useRefreshAll`); a newly opened panel looks it up straight away. Only a panel already open in a
 * main checkout waits on this, when a main-checkout task (Research) starts there (decision 37).
 */
const WORKSPACE_POLL_MS = 15_000;
const KEY = "multitrack";

/**
 * Every query and mutation key the plugin uses. Keys under KEY are refetched by `useRefreshAll`
 * after each mutation; the two outside it are left out on purpose (see each).
 */
export const queryKeys = {
  all: [KEY],
  board: () => [KEY, "board"],
  /** Settled cards (`board.settled`), per settled version. Under the board's key, so a drop moves them too. */
  settled: (query: SettledQuery, version: string) => [KEY, "board", "settled", query, version],
  trackerStatus: () => [KEY, "tracker-status"],
  needsYouCount: () => [KEY, "needs-you-count"],
  needsYouList: () => [KEY, "needs-you-list"],
  task: (id: string) => [KEY, "task", id],
  taskModels: (id: string) => [KEY, "task-models", id],
  scriptOutput: (id: string) => [KEY, "script-output", id],
  workspace: (workspaceId: string) => [KEY, "workspace", workspaceId],
  search: (query: string) => [KEY, "search", query],
  projects: () => [KEY, "projects"],
  providers: () => [KEY, "providers"],
  projectFiles: () => [KEY, "project-files"],
  hostSettings: () => [KEY, "host-settings"],
  modes: (taskId: string | null, provider: string) => [KEY, "modes", taskId, provider],
  models: (taskId: string | null, provider: string) => [KEY, "models", taskId, provider],
  tracks: () => [KEY, "tracks"],
  previewTasks: (trackId: string) => [KEY, "tracks", "preview-tasks", trackId],
  library: () => [KEY, "tracks", "library"],
  trackDefinition: (trackId: string) => [KEY, "tracks", "definition", trackId],
  trackRender: (draft: unknown, copyOf?: string) => [KEY, "tracks", "render", draft, copyOf ?? null],
  draftFiles: (draftId: string) => [KEY, "draft", draftId],
  taskCreate: (draftId: string) => [KEY, "task-create", draftId],
  /** A card dropped on another step (`useDropMove`). */
  drop: () => [KEY, "drop"],
  versions: (taskId: string, versionId: number) => [KEY, "versions", taskId, versionId],
  /** An attachment's bytes. The key changes when the file does, so refreshes needn't refetch them. */
  attachmentData: (owner: AttachmentOwner, file: AttachmentView) => ["multitrack-files", owner.kind, owner.id, file.name, file.size, file.createdAt],
  /** Whether the desktop app's own daemon is `hostId`: fixed for the session. */
  localHost: (hostId: string) => ["multitrack-local-host", hostId],
} as const;

/**
 * POLL_MS, or no polling on a Tasks page Paseo keeps mounted under the one showing: each page has
 * its own timer, so stacked pages would fetch once each. Back on top, it refreshes once.
 */
function usePoll(queryKey: readonly unknown[]): number | false {
  const onTop = useOnTop();
  const client = useQueryClient();
  const wasOnTop = useRef(onTop);
  useEffect(() => {
    // Not cancelling: several hooks on the page may share the query, and one refetch is enough.
    if (onTop && !wasOnTop.current) void client.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: false });
    wasOnTop.current = onTop;
  }, [onTop]);
  return onTop && POLL_MS;
}

export function useBoard() {
  const get = useRpc(boardGetRpc);
  const poll = usePoll(queryKeys.board());
  // A poll during a drop would answer with the card's old step and undo the board's optimistic move.
  const dropping = useIsMutating({ mutationKey: queryKeys.drop() }) > 0;
  return useQuery({ queryKey: queryKeys.board(), queryFn: () => get({}), refetchInterval: !dropping && poll });
}

/**
 * Whether the tracker opened (decision 65). Read once: it only changes when the plugin reloads,
 * which remounts the board. A failed read leaves the board to show its own errors.
 */
export function useTrackerStatus() {
  const get = useRpc(trackerStatusRpc);
  return useQuery({ queryKey: queryKeys.trackerStatus(), queryFn: () => get({}), staleTime: Infinity, retry: false });
}

/** The sidebar's count (`needs-you.count`): the board's rate, so it agrees with an open board's Needs you. No retries: the next poll is one. */
export function useNeedsYouCount() {
  const get = useRpc(needsYouCountRpc);
  return useQuery({ queryKey: queryKeys.needsYouCount(), queryFn: () => get({}), refetchInterval: POLL_MS, retry: false });
}

/** The sidebar popover's rows (`needs-you.list`): polled like the count, so the two agree. */
export function useNeedsYouList() {
  const get = useRpc(needsYouListRpc);
  return useQuery({ queryKey: queryKeys.needsYouList(), queryFn: () => get({}), refetchInterval: POLL_MS, retry: false });
}

export function useTaskDetail(id: string) {
  const get = useRpc(taskGetRpc);
  const poll = usePoll(queryKeys.task(id));
  // A deleted task won't come back, and each new fetch of one that never loaded would blank what's on screen.
  return useQuery({ queryKey: queryKeys.task(id), queryFn: () => get({ id }), refetchInterval: (query) => !isTaskNotFound(query.state.error) && poll });
}

/** How long typing must pause before the board searches. Short enough to feel instant, yet a burst of fast keystrokes still lands as one search. */
const SEARCH_DEBOUNCE_MS = 100;
const NO_IDS: ReadonlySet<string> = new Set();
const NO_CARDS: readonly CardView[] = [];

/**
 * The search the board shows: the query it narrows by, the daemon's matches for it, and whether a newer one is on its way.
 * `ids` names every match; `cards` are the settled ones' (CONTEXT.md), which the board's poll doesn't carry.
 */
export interface BoardSearch {
  query: string;
  ids: ReadonlySet<string>;
  cards: readonly CardView[];
  pending: boolean;
}

const NO_SEARCH: BoardSearch = { query: "", ids: NO_IDS, cards: NO_CARDS, pending: false };
type Found = { ids: ReadonlySet<string>; cards: readonly CardView[] };
const NOTHING_FOUND: Found = { ids: NO_IDS, cards: NO_CARDS };

/**
 * The search the board narrows by (decision 42). Cards have no definitions, so the daemon finds
 * those matches; the board narrows on titles and keys itself, but by `query` here, not what's typed,
 * so both kinds of match land in the same render and the board changes once per pause instead of
 * blinking per keystroke. The last search stays until the next one's answer is in. Clearing is at once.
 */
export function useTaskSearch(typed: string): BoardSearch {
  const search = useRpc(taskSearchRpc);
  const asked = useDebouncedValue(typed.trim(), SEARCH_DEBOUNCE_MS);
  const poll = usePoll(queryKeys.search(asked));
  const result = useQuery({
    queryKey: queryKeys.search(asked),
    queryFn: async (): Promise<Found> => {
      const { ids, tasks } = await search({ query: asked });
      return { ids: new Set([...ids, ...tasks.map((t) => t.id)]), cards: tasks };
    },
    enabled: asked !== "",
    placeholderData: keepPreviousData,
    // Like the board, so a definition edited elsewhere is found (or dropped) without retyping.
    refetchInterval: poll,
  });
  const shown = useRef(NO_SEARCH);
  if (typed.trim() === "") {
    shown.current = NO_SEARCH;
    return NO_SEARCH;
  }
  // A failed search lands too, so the board falls back to its own title and key matches. A failed
  // background refetch keeps the daemon's last answer for this query, so its matches don't drop out.
  const answered = asked === typed.trim() && (result.isError || (result.isSuccess && !result.isPlaceholderData));
  if (answered) {
    const found = result.isError && result.data === undefined ? NOTHING_FOUND : result.data!;
    if (shown.current.query !== asked || shown.current.ids !== found.ids || shown.current.pending) shown.current = { query: asked, ...found, pending: false };
    return shown.current;
  }
  return { ...shown.current, pending: true };
}

export function useTaskIdForWorkspace(workspaceId: string) {
  const get = useRpc(taskByWorkspaceRpc);
  return useQuery({ queryKey: queryKeys.workspace(workspaceId), queryFn: () => get({ workspaceId }), refetchInterval: WORKSPACE_POLL_MS });
}

export function useProjects() {
  const list = useRpc(projectsListRpc);
  return useQuery({ queryKey: queryKeys.projects(), queryFn: () => list({}) });
}

/** Polled, like the tracks, so an edit to a project file shows up on an open settings screen. */
export function useProjectFiles() {
  const list = useRpc(projectFilesListRpc);
  return useQuery({ queryKey: queryKeys.projectFiles(), queryFn: () => list({}), refetchInterval: 10_000 });
}

/** The session defaults and Merge PR's choice, read and saved through the tracker's own RPCs. */
export function useHostSettings() {
  const get = useRpc(hostSettingsGetRpc);
  const save = useRpc(hostSettingsSaveRpc);
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: queryKeys.hostSettings(), queryFn: () => get({}) });
  const saving = useMutation({ mutationFn: save, onSuccess: (values) => queryClient.setQueryData(queryKeys.hostSettings(), values) });
  return { query, save: saving.mutate, saving: saving.isPending, saveError: saving.error?.message ?? null };
}

/** The task's Models section: its settings and what each step would use. Fetched only while `enabled` (the section is open). */
export function useTaskModels(taskId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const get = useRpc(taskModelsRpc);
  return useQuery({ queryKey: queryKeys.taskModels(taskId), queryFn: () => get({ id: taskId }), enabled });
}

/** Sets the task's All steps settings (`step` null) or one step's; refetches what reads them, the composer's defaults included. */
export function useSetTaskModels(taskId: string) {
  const set = useRpc(taskModelsSetRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ step, settings }: { step: string | null; settings: AgentSettings | null }) => set({ id: taskId, step, settings }),
    // Shown at once, so a second edit before the refetch merges into this one instead of undoing it.
    onMutate: async ({ step, settings }) => {
      await client.cancelQueries({ queryKey: queryKeys.taskModels(taskId) });
      client.setQueryData<RpcOutput<typeof taskModelsRpc>>(queryKeys.taskModels(taskId), (old) => {
        if (!old) return old;
        const { all, steps = {} } = old.models ?? {};
        const { [step ?? ""]: _, ...others } = steps;
        const models: TaskModels =
          step === null ? { ...(settings ? { all: settings } : {}), steps } : { ...(all ? { all } : {}), steps: settings ? { ...others, [step]: settings } : others };
        return { ...old, models };
      });
    },
    onError: () => void client.invalidateQueries({ queryKey: queryKeys.taskModels(taskId) }),
    onSuccess: () => {
      for (const queryKey of [queryKeys.task(taskId), queryKeys.taskModels(taskId), [KEY, "models", taskId], [KEY, "modes", taskId]]) void client.invalidateQueries({ queryKey });
    },
  });
}

/** Permission modes of `provider`, or of the provider the task last ran with. */
export function useSessionModes({ taskId, provider, enabled = true }: { taskId?: string; provider?: string; enabled?: boolean }) {
  const list = useRpc(sessionModesRpc);
  return useQuery({
    queryKey: queryKeys.modes(taskId ?? null, provider ?? "last"),
    queryFn: () => list({ taskId, provider }),
    enabled,
  });
}

/** Paseo's available providers (CONTEXT.md), in its order: what every provider picker offers. */
export function useProviders({ poll = false }: { poll?: boolean } = {}) {
  const list = useRpc(sessionProvidersRpc);
  return useQuery({
    queryKey: queryKeys.providers(),
    queryFn: () => list({}),
    // Provider setup waits on Paseo's discovery, which settles each provider in its own time.
    refetchInterval: poll ? (query) => (query.state.data?.providers.some((p) => p.status === "loading") ? 2000 : false) : undefined,
  });
}

/** Models (with their thinking options) of `provider`, or of the provider and model the task last ran with. */
export function useSessionModels({ taskId, provider, enabled = true }: { taskId?: string; provider?: string; enabled?: boolean }) {
  const list = useRpc(sessionModelsRpc);
  return useQuery({
    queryKey: queryKeys.models(taskId ?? null, provider ?? "last"),
    queryFn: () => list({ taskId, provider }),
    enabled,
  });
}

/**
 * What Deploy does for the task's project, and the confirmation it would show. It looks the PR up on
 * GitHub, so it's polled only while another task's deploy holds the project, to enable Deploy once
 * that's done; Deploy asks again right before it confirms anyway.
 */
export function useDeployInfo(taskId: string, enabled: boolean) {
  const prepare = useRpc(deployPrepareRpc);
  const client = useQueryClient();
  const queryKey = [KEY, "deploy", taskId];
  return useQuery({
    queryKey,
    // No answer means the task has left Deploy, and the view just hasn't heard: unknown would read as a manual step.
    queryFn: async () => (await prepare({ id: taskId })) ?? client.getQueryData<DeployConfirmation>(queryKey) ?? null,
    select: (info) => info ?? undefined,
    enabled,
    refetchInterval: (query) => (query.state.data?.waitingFor ? POLL_MS * 2 : false),
  });
}

/**
 * Merge PR (decision 44). `opening` asks GitHub for the "Are you sure?" each time, never from a
 * cache, so it shows the PR as it is now; `merging` merges at the head, base and method shown there. A merge that
 * fails refreshes too: it leaves a note on the task's timeline.
 */
export function useMergePr(taskId: string, onMerged: (result: { task: CardView }) => void = () => {}) {
  const prepare = useRpc(mergePrepareRpc);
  const start = useRpc(mergeStartRpc);
  const refresh = useRefreshAll();
  const opening = useMutation({ mutationFn: () => prepare({ id: taskId }) });
  // The hook's own onSuccess, not mutate's: it still fires once the merged task has left this step.
  const merging = useMutation({ mutationFn: ({ headSha, baseBranch, method }: MergeConfirmation) => start({ id: taskId, headSha, baseBranch, method }), onSuccess: onMerged, onSettled: () => refresh() });
  return { opening, merging };
}

/**
 * Tags every mutation that moves a task to another step, so a view offering two such controls
 * (the Move sheet's step action and its steps) can hold one back while the other is in flight.
 */
export const stepChangeKey = (taskId: string) => ["task.step-change", taskId] as const;

/** Approve the task's gate, from wherever it's offered: tagged as a step change, so the Move sheet waits for it. */
export function useApprove(task: { id: string; key: string }, onApproved: (result: { task: TaskView }) => void) {
  const approve = useRpc(taskApproveRpc);
  const acknowledge = useAcknowledge();
  return useMutation({
    mutationKey: stepChangeKey(task.id),
    ...ownMove(task.id),
    mutationFn: () => approve({ id: task.id }),
    onSuccess: (result) => {
      acknowledge(`Approved ${task.key}`);
      onApproved(result);
    },
  });
}

/** Take the task off the board, keeping everything. Each caller decides what closes or refreshes after it. */
export function useArchive(task: { id: string; key: string }, onArchived: () => void) {
  const archive = useRpc(taskArchiveRpc);
  const acknowledge = useAcknowledge();
  return useMutation({
    mutationFn: () => archive({ id: task.id }),
    onSuccess: () => {
      acknowledge(`Archived ${task.key}`);
      onArchived();
    },
  });
}

/**
 * "Ask <changes step> to rebase": the conflict resolution Merge PR's confirmation and the human step's rebase (in Merge's place while the PR conflicts) start.
 * The agent's verdict on its resolution decides whether it comes straight back or through Review. Null unless the task
 * is in a human step with a changes step. `askFresh` asks GitHub again first, and starts nothing when the PR merges cleanly now.
 */
export function useRebase(task: TaskView, track: Track | undefined, onChanged: () => void) {
  const requestChanges = useRpc(taskRequestChangesRpc);
  const refreshPr = useRpc(taskRefreshPrRpc);
  const start = ({ prNumber, base }: { prNumber: number; base: string }) =>
    requestChanges({ id: task.id, feedback: rebaseFeedback({ prNumber, baseBranch: base }), resolveConflicts: true, base });
  // One key per task, so the step's buttons see a rebase started from Merge PR's confirmation, and the other way round.
  const mutationKey = ["task.rebase", task.id] as const;
  const busy = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({ mutationKey, mutationFn: start, onSuccess: () => onChanged() });
  const askFresh = useMutation({
    mutationKey,
    mutationFn: async (): Promise<{ clean: boolean }> => {
      const { task: fresh, error } = await refreshPr({ id: task.id });
      if (error) throw new Error(error);
      // A PR merged or closed meanwhile can keep its last-known conflicts on GitHub's UNKNOWN: there's nothing to rebase.
      if (!prKeptFresh(fresh)) return { clean: false };
      if (!fresh.pr || !fresh.prConflictsWith) return { clean: true };
      await start({ prNumber: fresh.pr.number, base: fresh.prConflictsWith });
      return { clean: false };
    },
    onSettled: () => onChanged(),
  });
  const route = changeRoutes(track, task)[0];
  return route?.kind === "changes-step" ? { label: `Ask ${route.name} to rebase`, mutation, askFresh, busy } : null;
}

/** Refetch everything the plugin shows after a mutation. */
export function useRefreshAll() {
  const client = useQueryClient();
  return () => {
    // The chips' and badges' round isn't a query, so it is refreshed beside them (decision 22).
    liveSessions.refresh();
    return client.invalidateQueries({ queryKey: queryKeys.all });
  };
}

/**
 * Opens a task screen, or its doc screen with `doc`. Most callers only have the id, so a missing key comes from the cached
 * board, search or task; a task in none opens titled "Task". Stable, so memoized cards keep their handlers.
 */
export function useOpenTaskScreen() {
  const client = useQueryClient();
  return useCallback(
    (id: string, { key, ...rest }: Omit<TaskScreenTarget, "id"> = {}) => {
      // Every cache under the board's key holds `{ tasks }`: the poll, and the Done and archived fetches.
      const onBoard = client.getQueriesData<{ tasks: CardView[] }>({ queryKey: queryKeys.board() }).flatMap(([, b]) => b?.tasks ?? []);
      // A settled search match comes only with the search, so its card is there and in no board cache.
      const found = client.getQueriesData<Found>({ queryKey: [KEY, "search"] }).flatMap(([, f]) => f?.cards ?? []);
      const cached = client.getQueryData<{ task: CardView }>(queryKeys.task(id))?.task.key;
      openTaskScreen({ id, key: key ?? [...onBoard, ...found].find((t) => t.id === id)?.key ?? cached, ...rest });
    },
    [client],
  );
}

/** Tasks under Needs you (`waitsOnYou`), newest first. */
export function needsYou<T extends CardView>(tasks: readonly T[]): T[] {
  return tasks
    .filter(waitsOnYou)
    .sort((a, b) => (b.ball.since ?? b.updatedAt).localeCompare(a.ball.since ?? a.updatedAt));
}

/** `value` as it was `ms` after it last changed; the first render gets it as is. */
export function useDebouncedValue<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** The workspace a panel sits in (the Task panel, the doc tab); null on the board. */
export const PanelWorkspace = createContext<string | null>(null);

/**
 * Paseo replaces an archived workspace's page with a dead end, and its Task panel only sees itself unmount
 * (FEAT-477). So when the panel goes while its workspace's page is on screen, this asks the server, for a few
 * seconds, whether Cleanup archived it: the panel unmounts before Cleanup records it. It goes by the
 * workspace's own task, not a linked one the panel may be showing.
 */
export function useLeaveWhenArchived(workspaceId: string, taskId: string | null | undefined) {
  const get = useRpc(taskGetRpc);
  const latest = useRef({ get, taskId });
  latest.current = { get, taskId };
  useEffect(
    () => () => {
      const { get, taskId } = latest.current;
      if (taskId && onWorkspacePage(workspaceId)) void watchArchive((id) => get({ id }), taskId, workspaceId);
    },
    [workspaceId],
  );
}

const ARCHIVE_POLL_MS = 500;
const ARCHIVE_POLLS = 20;

/** Outlives the panel: it runs after the unmount. */
async function watchArchive(get: (id: string) => Promise<{ task: TaskView; events: TaskEventView[] }>, taskId: string, workspaceId: string) {
  for (let poll = 0; poll < ARCHIVE_POLLS; poll++) {
    if (poll > 0) await new Promise((resolve) => setTimeout(resolve, ARCHIVE_POLL_MS));
    let verdict: ReturnType<typeof cleanupVerdict>;
    try {
      verdict = cleanupVerdict(await get(taskId), workspaceId);
    } catch {
      return;
    }
    // After the answer, not before: you may have moved on while it was on its way.
    if (!onWorkspacePage(workspaceId)) return;
    if (verdict === "stay") return;
    if (verdict === "leave") return openBoard();
  }
}

/**
 * Whether the workspace left because Cleanup archived it. The move to Done is written before the archive, so a
 * task elsewhere wasn't cleaned up; one still bound may not be yet. Events come newest first.
 */
export function cleanupVerdict({ task, events }: { task: TaskView; events: TaskEventView[] }, workspaceId: string): "leave" | "stay" | "wait" {
  if (task.stepId !== DONE.id) return "stay";
  if (task.workspaceId === workspaceId) return "wait";
  return events.find((event) => event.kind === "cleanup")?.summary === WORKSPACE_ARCHIVED_IN_PASEO ? "stay" : "leave";
}

/**
 * For an action on `task` that can reach Done or clean up (approve, "Done with", move, clean up)
 * from inside the task's workspace: go back to the board, or Paseo is left showing "Workspace
 * unavailable". The action's RPC answers only after the snapshot and Paseo's archive (seconds),
 * so `early` leaves as soon as an action heading for cleanup starts; a held cleanup then waits
 * under Needs you, with Open workspace. `after` covers a cleanup nobody foresaw: Paseo unmounts
 * the panel with the workspace, so it runs from the mutation's own `onSuccess`, which still fires.
 */
export function useLeaveCleanedUpWorkspace(task: CardView) {
  const here = useContext(PanelWorkspace);
  const inside = here !== null && task.workspaceId === here;
  return {
    early: (cleansUp: boolean) => {
      if (inside && cleansUp) openBoard();
    },
    after: (result: { task: CardView }) => {
      if (inside && result.task.workspaceId !== here) openBoard();
    },
  };
}
