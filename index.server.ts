import { homedir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "./server/paseo-ref.ts";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { input, output, ZodType } from "zod";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { openWithOs } from "./server/attachments.ts";
import { openTracker, restoreScript, trackerStatus } from "./server/open-tracker.ts";
import { createReconciler, trackLifecycle } from "./server/lifecycle.ts";
import { PLUGIN_ID, startMcpServer, type McpServerHandle } from "./server/mcp.ts";
import { projectNameFor } from "./server/origin.ts";
import { taskToolHandlers } from "./server/task-tools.ts";
import { PaseoRef } from "./server/paseo-ref.ts";
import { readProjectFile } from "./server/project-file.ts";
import { freePort } from "./server/qa.ts";
import { projectValues } from "./server/project-values.ts";
import { withPort } from "./shared/qa.ts";
import { composerDefaults, stepChoices, providerSnapshot, listModesSafe, paseoCatalog, paseoGateway, sessionModels } from "./server/sessions.ts";
import { HostSettings } from "./server/host-settings.ts";
import { chooseAgent } from "./server/agent-choice.ts";
import { DefinitionConflictError } from "./server/store.ts";
import { Workflow } from "./server/workflow.ts";
import { deleteTrack, newTrack, previewTrack, renderTrack, resetTrack, saveTrack, trackDefinition } from "./server/track-editing.ts";
import { projectFileRecipes } from "./server/deploy-recipes.ts";
import { ShellDeployRunner } from "./server/deploy-runner.ts";
import { findPullRequest, pullRequestToAdopt } from "./server/github.ts";
import { Ticker, type Timers } from "./server/ticker.ts";
import { pathsToRefs, refUrl } from "./shared/attachment-refs.ts";
import { bareProvider } from "./shared/settings.ts";
import { toggleTask } from "./shared/markdown-tasks.ts";
import { stepLabel, defaultTrack, firstStep, promptParts, trackView } from "./shared/tracks.ts";
import {
  attachmentListRpc,
  attachmentOpenRpc,
  attachmentReadRpc,
  attachmentRemoveRpc,
  attachmentRenameRpc,
  attachmentUploadBeginRpc,
  attachmentUploadCancelRpc,
  attachmentUploadChunkRpc,
  attachmentUploadCommitRpc,
  boardGetRpc,
  boardSettledRpc,
  deployPrepareRpc,
  deployStartRpc,
  deployStopRpc,
  scriptOutputRpc,
  draftDiscardRpc,
  mergePrepareRpc,
  mergeStartRpc,
  needsYouCountRpc,
  needsYouListRpc,
  projectsListRpc,
  sessionModelsRpc,
  sessionModesRpc,
  sessionProvidersRpc,
  sessionsLiveRpc,
  taskApproveRpc,
  taskArchiveRpc,
  taskByWorkspaceRpc,
  taskCleanupRpc,
  taskModelsRpc,
  taskModelsSetRpc,
  taskCompleteStepRpc,
  taskCreateRpc,
  taskDeleteRpc,
  taskDoneActionsRpc,
  hookPrepareRpc,
  eventDetailRpc,
  taskGetRpc,
  suggestionDismissRpc,
  suggestionFileRpc,
  suggestionReopenRpc,
  taskMoveRpc,
  taskRefreshPrRpc,
  taskRejectRpc,
  taskRequestChangesRpc,
  taskAnswerQuestionsRpc,
  taskRespondPermissionRpc,
  taskRestoreRpc,
  taskSearchRpc,
  taskStartSessionRpc,
  taskToggleCheckboxRpc,
  taskUnarchiveRpc,
  taskParkRpc,
  taskUnparkRpc,
  taskUpdateRpc,
  taskVersionsRpc,
  tracksDeleteRpc,
  tracksGetRpc,
  tracksListRpc,
  tracksNewRpc,
  tracksOpenFileRpc,
  tracksPreviewRpc,
  tracksLibraryRpc,
  tracksPreviewTasksRpc,
  tracksRenderRpc,
  tracksResetRpc,
  tracksSaveRpc,
  trackerStatusRpc,
  type TaskView,
} from "./shared/rpc.ts";
import { errorMessage } from "./shared/errors.ts";
import * as rpc from "./shared/rpc.ts";

/** How many of a track's tasks the prompt preview offers. */
const PREVIEW_TASKS = 6;
const log = (msg: string) => console.log(`[${PLUGIN_ID}] ${msg}`);
const HOST_SETTINGS_FILE = "host-settings.json";
/** How long a board load waits on the reconcile pass it starts. */
const BOARD_RECONCILE_WAIT_MS = 1_000;
/** The longest event detail `task.get` sends inline; a deploy's or a hook's output can be 256 KB, polled every few seconds. */
const INLINE_DETAIL_MAX = 4_000;

/** `timers` is for tests: the reconciler's and the deploys' intervals. */
export default function contribute(server: PluginServerContext, { timers }: { timers?: Timers } = {}) {
  const dataDir = join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", PLUGIN_ID);
  let opened: ReturnType<typeof openTracker>;
  try {
    opened = openTracker(dataDir, log);
  } catch (err) {
    return brokenMode(server, err, dataDir);
  }
  const { db, tracks, store, attachments, library } = opened;
  const settings = new HostSettings(join(dataDir, HOST_SETTINGS_FILE), log);
  const workflow = new Workflow(store, tracks, (taskId) => attachments.files(taskId), {
    recipes: projectFileRecipes,
    runner: new ShellDeployRunner(join(dataDir, "deploy-runs")),
    library,
    project: async (worktree, projectPath, port) => {
      const values = projectValues(worktree, projectPath);
      if (values.state === "error") {
        log(`The project file ${values.file} can't be read (${values.error}).`);
        return values;
      }
      return { ...values, commands: withPort(values.commands, port ?? (await freePort())) };
    },
    deletesBranchAfterMerge: async () => settings.read().merge.deleteBranch,
  });
  // Records deploys that finished while no tracker was running, e.g. one that reloaded this plugin
  // (decision 43). A check that said "nothing to deploy" moves its task once Paseo is reachable.
  void workflow.reconcileDeploys(null).catch((err) => log(`deploy reconcile failed: ${errorMessage(err)}`));
  // Held cleanups go ahead once the worktree is clean, also after a commit or push made by hand,
  // and Done actions a restart cut short carry on. In the background: the board shouldn't wait on git and gh.
  const reconcile = createReconciler(
    store,
    undefined,
    async (paseo) => {
      void (async () => {
        const gateway = await gatewayFor(paseo);
        await workflow.hooks.reconcile(gateway);
      })().catch((err) => log(`held cleanup recheck failed: ${errorMessage(err)}`));
    },
    // A turn that ended while the plugin was down is routed now (decision 59), in the background
    // like the recheck above: starting the next step's agent shouldn't hold up the board.
    async (paseo, agentId, turn) => {
      void (async () => workflow.onMissedTurnEnd(await gatewayFor(paseo), agentId, turn))().catch((err) => log(`missed turn end of ${agentId} failed: ${errorMessage(err)}`));
    },
  );
  const reconcileDeploys = async () => {
    const paseo = paseoRef.current();
    await workflow.reconcileDeploys(paseo ? await gatewayFor(paseo) : null);
  };
  // Polls while a deploy or check runs, and while a script step's result waits to be routed, which needs a
  // Paseo client that may arrive only later; started by whatever starts one (see `handle`).
  const ticker = new Ticker(
    () => workflow.deploys.running() || workflow.scripts.unrouted().length > 0,
    () => reconcileDeploys().catch((err) => log(`deploy reconcile failed: ${errorMessage(err)}`)),
    timers,
  );
  // A deploy that was still running when the tracker (re)loaded.
  ticker.poke();
  const paseoRef = new PaseoRef();
  // The reconciler also runs on its own while sessions are busy, so a turn end missed during a reload is
  // routed with no board open (decision 59). It shares `reconcile`, and so its throttle, with board.get.
  // Paseo's client only comes with hooks and RPCs: until one arrives after a load, ticks have nothing to read with.
  const reconcileTicker = new Ticker(
    () => store.trackedAgentIds(["working", "permission"]).length > 0 || reconcile.pending(),
    async () => {
      const paseo = paseoRef.current();
      if (paseo) await reconcile(paseo).catch((err) => log(`reconcile failed: ${errorMessage(err)}`));
    },
    timers,
    30_000,
  );
  reconcileTicker.poke();
  // Keeps PR size and checks fresh (decision 27), with or without a client: git and gh need no Paseo.
  // Ticks more often than the fastest rate, or a lookup finishing just after a tick would often wait for a second one.
  const prPollTicker = new Ticker(
    () => true,
    async () => {
      await workflow.pollPullRequests({ findPullRequest: (directory, number) => findPullRequest(directory, undefined, number) }).catch((err) => log(`PR polling failed: ${errorMessage(err)}`));
      // Ending a task whose PR closed stops its agents, which needs Paseo: until one is known, the ending waits.
      const paseo = paseoRef.current();
      if (paseo) await workflow.endClosedPrTasks(await gatewayFor(paseo)).catch((err) => log(`ending closed-PR tasks failed: ${errorMessage(err)}`));
    },
    timers,
    15_000,
  );
  prPollTicker.poke();
  const reconcilerHooks = {
    closed: (agentId: string) => reconcile.closed(agentId),
    // A turn end may have started a command (a script step's run, a script hook): its result is polled for.
    poke: () => {
      reconcileTicker.poke();
      ticker.poke();
    },
  };

  const mcpReady = startMcpServer(
    store,
    tracks,
    taskToolHandlers({
      store,
      tracks,
      attachments,
      paseo: () => paseoRef.current(),
      adoptablePr: (projectPath, number) => pullRequestToAdopt(projectPath, number),
      // MCP calls have no hook context: Paseo is the one remembered from the last hook or RPC.
      startFirstStep: async (taskId, opts) => {
        const paseo = paseoRef.current();
        if (!paseo) throw new Error("Paseo isn't reachable yet; try again in a moment");
        return workflow.startFirstStep(await gatewayFor(paseo), taskId, opts);
      },
      leads: () => settings.read().leads,
      closeResearch: async (taskId, close) => {
        const paseo = paseoRef.current();
        if (!paseo) throw new Error("Paseo isn't reachable yet; try again in a moment");
        return workflow.closeResearch(await gatewayFor(paseo), taskId, close);
      },
      reportOutcome: (agentId, outcome) => {
        const paseo = paseoRef.current();
        return workflow.reportOutcomeAndRecordHead(paseo ? () => gatewayFor(paseo) : null, agentId, outcome);
      },
      log,
    }),
    log,
  );
  let mcp: McpServerHandle | null = null;
  let offs: Array<() => void> = [];
  let disposed = false;
  const ready = mcpReady.then((handle) => {
    // Disposed while starting: don't hook into a plugin that's gone, and give the port back.
    if (disposed) {
      void handle.close();
      return handle;
    }
    mcp = handle;
    offs = trackLifecycle(server, store, workflow, handle.attachmentFor, settings, paseoRef, log, reconcilerHooks);
    return handle;
  });
  ready.catch((err) => log(`MCP server failed to start: ${errorMessage(err)}`));
  const gatewayFor = async (paseo: Parameters<typeof paseoGateway>[0]) => paseoGateway(paseo, (await ready).attachmentFor("task"), settings, log);

  // Handler errors only reach the UI; also log them so `paseo plugin logs multitrack` shows them.
  // The RPC overload of `server.handle` only: the plugin has no subscriptions. Its output type, as the SDK's.
  type WireOutput<O extends ZodType> = input<O> extends Uint8Array ? Uint8Array : input<O>;
  const handle = <I extends ZodType, O extends ZodType>(
    contract: PluginRpcContract<I, O>,
    handler: (input: output<I>, context: PluginHandlerContext) => WireOutput<O> | Promise<WireOutput<O>>,
  ) =>
    server.handle(contract, async (input, context) => {
      paseoRef.remember(context.paseo);
      try {
        return await handler(input, context);
      } catch (err) {
        console.error(`[${PLUGIN_ID}] ${contract.name} failed:`, err instanceof Error ? (err.stack ?? err.message) : err);
        throw err;
      } finally {
        // Any call may have started a deploy or a check (Deploy, Done with Tests & QA, a move), or a session.
        ticker.poke();
        reconcileTicker.poke();
      }
    });

  handle(boardGetRpc, async (_input, { paseo }) => {
    // A quick pass still shows on this load; a slow or stuck Paseo read finishes in the background instead of
    // holding the board (the ticker keeps reconciling).
    await Promise.race([reconcile(paseo).catch((err) => log(`reconcile failed: ${errorMessage(err)}`)), new Promise((r) => setTimeout(r, BOARD_RECONCILE_WAIT_MS).unref())]);
    // Also picks up a deploy check whose result arrived before Paseo was reachable.
    void gatewayFor(paseo).then((gateway) => workflow.reconcileDeploys(gateway)).catch((err) => log(`deploy reconcile failed: ${errorMessage(err)}`));
    return { ...store.boardPoll(), prNotice: store.prNotice(), recipeErrors: projectFileRecipes.errors(store.projects().map((p) => p.path)) };
  });

  handle(boardSettledRpc, (query) => ({ tasks: store.settledCards(query) }));

  handle(taskGetRpc, ({ id }) => ({
    task: store.getTask(id),
    agents: store.agentsForTask(id),
    events: store.events(id, INLINE_DETAIL_MAX),
    attachments: store.attachments(id),
    snapshot: store.latestSnapshot(id),
    hooks: store.taskHooks(id),
    suggestions: store.suggestions(id),
  }));

  handle(eventDetailRpc, ({ id }) => ({ detail: store.eventDetail(id) }));

  handle(sessionsLiveRpc, () => ({ sessions: store.liveSessions() }));

  handle(needsYouCountRpc, () => ({ count: store.needsYouCount() }));

  handle(needsYouListRpc, () => ({ tasks: store.needsYouCards() }));

  handle(taskByWorkspaceRpc, ({ workspaceId }) => ({ taskId: store.taskIdForWorkspace(workspaceId) }));

  handle(taskSearchRpc, ({ query }) => store.searchTasks(query));

  handle(taskCreateRpc, async ({ title, description, trackId, projectPath, draftId, start, append, originTaskId, models, stepModels }, { paseo }) => {
    const track = tracks.find(trackId);
    // Refused before anything is created: the form never offers a start there.
    if (start && track && !firstStep(track)) throw new Error(`${track.name}'s first step, ${track.steps[1]?.name ?? "Done"}, has no agent.`);
    const gateway = start ? await gatewayFor(paseo) : null;
    // An origin deleted while the draft was open doesn't stop the follow-up being created.
    const from = originTaskId ? store.findTask(originTaskId) : null;
    const origin = from ? { via: "you" as const, agentId: null, taskId: from.id, title: from.title } : undefined;
    const task = store.createTask({ title, description, trackId, projectPath, projectName: projectNameFor(projectPath), origin, models, stepModels });
    if (draftId) {
      // Attached before the start, so the first agent's prompt lists them.
      const skipped = attachments.adoptDraft(draftId, task.id);
      if (skipped.length) store.note(task.id, "attachment", `Couldn't attach ${skipped.join(", ")}`);
    }
    if (!gateway) return { task: store.getTask(task.id), started: null, startError: null, startNote: null };
    const result = await workflow.startFirstStep(gateway, task.id, { append });
    return { task: result.task, started: result.session, startError: result.error, startNote: result.waiting };
  });

  /** A conflict is an answer, not a failure: the client shows "Updated by … while you were editing". */
  const saving = (save: () => TaskView) => {
    try {
      return { task: save() };
    } catch (err) {
      if (err instanceof DefinitionConflictError) return { conflict: { version: err.current } };
      throw err;
    }
  };

  handle(taskUpdateRpc, ({ id, title, description, baseVersionId, force }) =>
    saving(() => store.updateTask(id, { title, description }, "you", { baseVersionId, force })),
  );

  handle(taskVersionsRpc, ({ id }) => ({ versions: store.versions(id) }));

  handle(taskRestoreRpc, ({ id, versionId }) => ({ task: store.restoreVersion(id, versionId) }));
  handle(taskArchiveRpc, ({ id }) => ({ task: store.archiveTask(id, "you") }));
  handle(taskUnarchiveRpc, ({ id }) => ({ task: store.unarchiveTask(id) }));
  handle(taskParkRpc, ({ id, ball }) => ({ task: store.parkTask(id, ball) }));
  handle(taskUnparkRpc, ({ id }) => ({ task: store.unparkTask(id) }));
  handle(suggestionFileRpc, async ({ id, start }, { paseo }) => {
    if (!start) return { ...store.fileSuggestion(id), startError: null, startNote: null };
    // The gateway first: without Paseo nothing is filed, so File and start can simply be pressed again.
    return workflow.fileSuggestionAndStart(await gatewayFor(paseo), id);
  });
  handle(suggestionDismissRpc, ({ id }) => {
    store.dismissSuggestion(id);
    return { ok: true as const };
  });
  handle(suggestionReopenRpc, ({ id }) => {
    store.reopenSuggestion(id);
    return { ok: true as const };
  });

  handle(taskToggleCheckboxRpc, ({ id, baseVersionId, index }) =>
    saving(() => {
      const task = store.getTask(id);
      const description = toggleTask(task.description, index);
      return store.updateTask(id, { description }, "you", { baseVersionId, kind: "checkbox" });
    }),
  );

  handle(attachmentListRpc, ({ owner }) => ({ attachments: attachments.list(owner) }));
  handle(attachmentUploadBeginRpc, (input) => ({ uploadId: attachments.beginUpload(input) }));
  handle(attachmentUploadChunkRpc, ({ uploadId, index, data }) => ({ received: attachments.appendChunk(uploadId, index, data) }));
  handle(attachmentUploadCommitRpc, ({ uploadId }) => ({ attachment: attachments.commit(uploadId) }));
  handle(attachmentUploadCancelRpc, ({ uploadId }) => {
    attachments.cancel(uploadId);
    return { ok: true as const };
  });
  handle(attachmentReadRpc, ({ owner, name, offset, length }) => attachments.read(owner, name, offset, length));
  handle(attachmentRenameRpc, ({ owner, from, to }) => ({ name: attachments.rename(owner, from, to) }));
  handle(attachmentRemoveRpc, ({ owner, name }) => {
    attachments.remove(owner, name);
    return { ok: true as const };
  });
  handle(attachmentOpenRpc, async ({ owner, name }) => {
    await attachments.open(owner, name);
    return { ok: true as const };
  });
  handle(draftDiscardRpc, ({ draftId }) => {
    attachments.discardDraft(draftId);
    return { ok: true as const };
  });

  handle(taskMoveRpc, async ({ id, stepId, trackId, stopRunning, runAutomation, doneActions }, { paseo }) => ({
    task: await workflow.move(await gatewayFor(paseo), id, stepId, { trackId, stopRunning, runAutomation, doneActions }),
  }));

  handle(taskModelsRpc, async ({ id }, { paseo }) => ({
    models: store.taskModels(id),
    uses: await stepChoices(paseo, workflow.stepLevels(id), settings.read().sessions),
  }));

  handle(taskModelsSetRpc, async ({ id, step, settings: chosen }) => ({ task: store.setTaskModels(id, step, chosen) }));

  handle(taskCleanupRpc, async ({ id }, { paseo }) => {
    await workflow.hooks.cleanUpNow(await gatewayFor(paseo), id);
    return { task: store.getTask(id) };
  });

  handle(taskDoneActionsRpc, async ({ id, op, confirmed }, { paseo }) => {
    if (op === "run") {
      if (!confirmed) throw new Error("Run needs the command you confirmed.");
      return { task: await workflow.runHook(await gatewayFor(paseo), id, confirmed) };
    }
    await workflow.hooks.act(await gatewayFor(paseo), id, op);
    return { task: store.getTask(id) };
  });

  handle(hookPrepareRpc, async ({ id }, { paseo }) => workflow.prepareHook(await gatewayFor(paseo), id));

  handle(taskStartSessionRpc, async ({ id, provider, prompt, append, mode, thinking }, { paseo }) =>
    workflow.startStepSession(await gatewayFor(paseo), id, { provider, prompt, append, mode, thinking }),
  );

  /**
   * The start-session composer's defaults (decision 8): what a start of the task's step with only
   * `provider` picked would use. Null with the error when no provider can be listed.
   */
  const composerFor = async (paseo: Parameters<typeof paseoGateway>[0], taskId: string, provider: string | undefined) => {
    const levels = { stack: workflow.composerLevels(taskId, provider ? { provider: bareProvider(provider) } : undefined), defaults: settings.read().sessions };
    return composerDefaults(paseo, levels).then(
      (choice) => ({ choice, error: null }),
      (err) => ({ choice: null, error: errorMessage(err) }),
    );
  };

  /** Without a task or a pick, the provider is the first available one that starts (decision 8); "" with the error when none does. */
  const pickedOrFirst = async (paseo: Parameters<typeof paseoGateway>[0], picked: string | undefined) => {
    if (picked) return { provider: picked, error: null };
    return chooseAgent({ stack: [], defaults: null }, paseoCatalog(paseo)).then(
      (c) => ({ provider: c.provider, error: null }),
      (err) => ({ provider: "", error: errorMessage(err) }),
    );
  };

  handle(sessionProvidersRpc, async (_input, { paseo }) => providerSnapshot(paseo));

  handle(sessionModesRpc, async ({ taskId, provider: picked }, { paseo }) => {
    if (taskId) {
      const { choice, error } = await composerFor(paseo, taskId, picked);
      if (!choice) return { provider: picked ? bareProvider(picked) : "", modes: [], defaultModeId: null, staleDefaultModeId: null, error };
      return { provider: choice.provider, modes: choice.modes, defaultModeId: choice.defaultModeId, staleDefaultModeId: choice.staleDefaultModeId, error: choice.modesError };
    }
    // The settings screen: the provider's modes, and its saved default as saved.
    const first = await pickedOrFirst(paseo, picked);
    if (first.error) return { provider: "", modes: [], defaultModeId: null, staleDefaultModeId: null, error: first.error };
    const provider = bareProvider(first.provider);
    const { modes, error } = await listModesSafe(paseo, provider);
    const saved = settings.read().sessions.defaultModes[provider] ?? null;
    const offered = saved !== null && !!modes?.some((m) => m.id === saved);
    return {
      provider,
      modes: modes ?? [],
      defaultModeId: offered ? saved : null,
      staleDefaultModeId: saved !== null && modes && !offered ? saved : null,
      error,
    };
  });

  handle(sessionModelsRpc, async ({ taskId, provider: picked }, { paseo }) => {
    if (!taskId) {
      const first = await pickedOrFirst(paseo, picked);
      return first.error ? { provider: "", models: [], defaultModelId: null, error: first.error } : sessionModels(paseo, first.provider);
    }
    const { choice, error } = await composerFor(paseo, taskId, picked);
    if (!choice) return { provider: picked ? bareProvider(picked) : "", models: [], defaultModelId: null, error };
    return { provider: choice.provider, models: choice.models, defaultModelId: choice.defaultModelId, error: choice.modelsError };
  });

  handle(taskApproveRpc, async ({ id }, { paseo }) => ({ task: await workflow.approve(await gatewayFor(paseo), id) }));

  handle(taskRequestChangesRpc, async ({ id, feedback, skipReview, resolveConflicts, base }, { paseo }) => ({
    task: await workflow.requestChanges(await gatewayFor(paseo), id, feedback, { skipReview, resolveConflicts, prBase: base }),
  }));

  handle(taskAnswerQuestionsRpc, async ({ id, questions, answers }, { paseo }) => ({
    task: await workflow.answerQuestions(await gatewayFor(paseo), id, questions, answers),
  }));

  handle(taskRespondPermissionRpc, async ({ id, requestId, choice, note }, { paseo }) => ({
    task: await workflow.respondPermission(await gatewayFor(paseo), id, requestId, choice, note),
  }));

  handle(taskCompleteStepRpc, async ({ id }, { paseo }) => ({ task: await workflow.completeHumanStep(await gatewayFor(paseo), id) }));

  handle(taskRefreshPrRpc, async ({ id }, { paseo }) => workflow.refreshPullRequest(await gatewayFor(paseo), id));

  handle(deployPrepareRpc, async ({ id }, { paseo }) => workflow.prepareDeploy(await gatewayFor(paseo), id));

  handle(deployStartRpc, async ({ id, command, timeoutMinutes, env }, { paseo }) => ({
    task: await workflow.startDeploy(await gatewayFor(paseo), id, { command, timeoutMinutes, env }),
  }));

  handle(mergePrepareRpc, async ({ id }, { paseo }) => workflow.prepareMerge(await gatewayFor(paseo), id));

  // Merging finishes the step, which may enter Deploy and start its check: the ticker's poke covers that.
  handle(mergeStartRpc, async ({ id, ...confirmed }, { paseo }) => ({ task: await workflow.startMerge(await gatewayFor(paseo), id, confirmed) }));

  handle(deployStopRpc, ({ id }) => ({ task: workflow.stopDeploy(id) }));

  handle(scriptOutputRpc, ({ id }) => ({ output: workflow.scripts.output(id) }));

  handle(taskRejectRpc, async ({ id }, { paseo }) => ({ task: await workflow.reject(await gatewayFor(paseo), id) }));

  handle(taskDeleteRpc, async ({ id }, { paseo }) => {
    // A running hook or script step run stops with it.
    if (store.hasTask(id)) await workflow.leaving(await gatewayFor(paseo), id);
    store.deleteTask(id);
    attachments.deleteTaskFiles(id);
    return { ok: true as const };
  });

  handle(tracksListRpc, () => ({
    tracks: tracks.list().map(trackView),
    // Your library's bad file names show beside the track files', as files of the data folder.
    errors: [...tracks.errors(), ...library.errors().map((e) => ({ ...e, file: `prompts/${e.file}` }))],
    templates: tracks.templates(),
  }));

  handle(tracksGetRpc, ({ trackId }) => ({ definition: trackDefinition(tracks, store, trackId), dir: tracks.dir }));

  handle(tracksRenderRpc, ({ draft, copyOf }) => ({ yaml: renderTrack(tracks, draft, copyOf) }));

  handle(tracksNewRpc, ({ name, from }) => ({ definition: newTrack(tracks, { name, from }), dir: tracks.dir }));

  handle(tracksSaveRpc, async ({ draft, token, moves, stopRunning, create, copyOf }, { paseo }) =>
    saveTrack({ registry: tracks, store, workflow, gateway: await gatewayFor(paseo) }, { draft, token, moves, stopRunning, create, copyOf }),
  );

  handle(tracksResetRpc, async ({ trackId, token, moves, stopRunning }, { paseo }) =>
    resetTrack({ registry: tracks, store, workflow, gateway: await gatewayFor(paseo) }, { trackId, token, moves, stopRunning }),
  );

  handle(tracksDeleteRpc, async ({ trackId, token, targetTrackId }, { paseo }) =>
    deleteTrack({ registry: tracks, store, workflow, gateway: await gatewayFor(paseo) }, { trackId, token, targetTrackId }),
  );

  handle(tracksLibraryRpc, () => ({ prompts: library.texts() }));

  handle(tracksPreviewTasksRpc, ({ trackId }) => ({ tasks: store.previewTasks(trackId, PREVIEW_TASKS) }));

  handle(tracksPreviewRpc, async ({ draft, target, taskId }, { paseo }) => {
    const parts = promptParts(await previewTrack({ registry: tracks, store, workflow, gateway: await gatewayFor(paseo) }, { draft, target, taskId, mark: true }));
    return { prompt: parts.map((p) => p.text).join(""), parts };
  });

  handle(tracksOpenFileRpc, async ({ trackId }) => {
    const path = tracks.filePath(trackId);
    if (!path) throw new Error("This track has no file yet: it's the built-in as shipped. Save a change to create one.");
    await openWithOs(path);
    return { ok: true as const };
  });

  handle(trackerStatusRpc, () => trackerStatus(dataDir, null));

  handle(rpc.hostSettingsGetRpc, () => settings.read());

  handle(rpc.hostSettingsSaveRpc, (patch) => settings.save(patch));

  handle(projectsListRpc, async (_input, { paseo }) => {
    const result = await paseo.projects.list();
    return {
      projects: result.projects.map((p) => ({ name: p.projectDisplayName, path: p.projectRootPath })),
    };
  });

  handle(rpc.projectFilesListRpc, (_input, { paseo }) => listProjectFiles(paseo));

  return () => {
    disposed = true;
    ticker.dispose();
    reconcileTicker.dispose();
    prPollTicker.dispose();
    offs.forEach((off) => off());
    void (mcp as McpServerHandle | null)?.close();
    db.close();
  };
}

async function listProjectFiles(paseo: PaseoApi) {
  const result = await paseo.projects.list();
  return {
    projects: result.projects.map((p) => ({ name: p.projectDisplayName, path: p.projectRootPath, file: readProjectFile(p.projectRootPath) })),
  };
}

/**
 * The database is missing or won't open (decision 65): `tracker.status` says what's wrong, so the
 * board shows its tracker-unavailable screen, every other plugin RPC rejects with why, and nothing
 * that would read or write the tracker starts. Host settings and project files still answer, so the settings screen keeps working.
 */
function brokenMode(server: PluginServerContext, failure: unknown, dataDir: string) {
  const message = errorMessage(failure);
  log(message);
  const contracts = Object.values(rpc as Record<string, unknown>).filter(
    (v): v is Parameters<typeof server.handle>[0] => typeof v === "object" && v !== null && "input" in v && "output" in v && "name" in v,
  );
  const settings = new HostSettings(join(dataDir, HOST_SETTINGS_FILE), log);
  const script = restoreScript();
  server.handle(trackerStatusRpc, async () => trackerStatus(dataDir, failure, await script));
  server.handle(rpc.hostSettingsGetRpc, () => settings.read());
  server.handle(rpc.hostSettingsSaveRpc, (patch) => settings.save(patch));
  server.handle(rpc.projectFilesListRpc, (_input, { paseo }) => listProjectFiles(paseo));
  const answered: string[] = [trackerStatusRpc.name, rpc.hostSettingsGetRpc.name, rpc.hostSettingsSaveRpc.name, rpc.projectFilesListRpc.name];
  for (const contract of contracts) {
    if (answered.includes(contract.name)) continue;
    server.handle(contract, () => {
      throw new Error(message);
    });
  }
  return () => {};
}
