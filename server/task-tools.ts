import { pathsToRefs, refUrl } from "../shared/attachment-refs.ts";
import type { Outcome } from "../shared/ball.ts";
import { errorMessage } from "../shared/errors.ts";
import { stepLabel, defaultTrack, DONE, type TrackSource } from "../shared/tracks.ts";
import type { Attachments } from "./attachments.ts";
import type { AdoptablePr } from "./github.ts";
import type { PullRequest } from "../shared/pull-request.ts";
import { KEY_HINT, toSuggestionLine, type McpToolHandlers } from "./mcp.ts";
import { botOf, callerLabel, callerProject, callerRole, drivenSession, resolveCaller, trimSlash, type OriginPaseo } from "./origin.ts";
import { ArchiveRefusedError, DefinitionConflictError, type Store, type SuggestionCheck } from "./store.ts";
import { StartRefusedError, type ResearchClose, type Workflow } from "./workflow.ts";
import { listNeedsYouRows, listTaskRows } from "./task-list.ts";

/** What agents' multitrack tools do to the board, for the MCP server in mcp.ts. */
export function taskToolHandlers(deps: {
  store: Store;
  tracks: TrackSource;
  attachments: Attachments;
  paseo: () => OriginPaseo | null;
  /** The PR `number` in the project checkout `projectPath`, when a task may adopt it; throws the reason it can't (`pullRequestToAdopt`). */
  adoptablePr: (projectPath: string, number: number) => Promise<AdoptablePr>;
  /** `Workflow.startFirstStep` with Paseo's gateway: Create and start (decisions 21 and 66). */
  startFirstStep: (taskId: string, opts: { append?: string; startedBy?: { title: string; agentId: string } }) => ReturnType<Workflow["startFirstStep"]>;
  /** The host settings' `leads`, read on each call: the file is edited by hand. */
  leads: () => Record<string, string>;
  /** `Workflow.closeResearch` with Paseo's gateway. */
  closeResearch: (taskId: string, close: ResearchClose) => Promise<unknown>;
  reportOutcome: (agentId: string, outcome: Outcome) => SuggestionCheck | null | Promise<SuggestionCheck | null>;
  log: (msg: string) => void;
}): McpToolHandlers {
  const { store, tracks, attachments, log } = deps;

  /** The tracked session calling a task tool, and how the timeline names it. */
  const taskAgent = async (agentId: string) => {
    const agent = store.agent(agentId);
    if (!agent) throw new Error("This session isn't linked to a tracked task.");
    return { agent, label: await callerLabel({ store, tracks, paseo: deps.paseo(), agentId }) };
  };

  const findTask = (ref: string) => {
    const task = store.findTask(ref);
    if (!task) throw new Error(`No task ${ref} on the board. ${KEY_HINT}`);
    return task;
  };

  const ownTask = (agentId: string) => {
    const agent = store.agent(agentId);
    if (!agent) throw new Error("Pass `task`, the task key (e.g. FEAT-12).");
    return store.getTask(agent.taskId);
  };

  return {
    reportOutcome: deps.reportOutcome,
    updateTask: async (agentId, { task: ref, version, ...patch }) => {
      // Look the caller up first so the checks below see the task as it is when the edit lands.
      const label = await callerLabel({ store, tracks, paseo: deps.paseo(), agentId });
      const task = ref === undefined ? ownTask(agentId) : findTask(ref);
      // A Done card is what was delivered; History would keep the old one, but the board would show a rewrite.
      if (task.stepId === DONE.id) throw new Error(`${task.key} is Done: a Done card is the record of what was delivered, so it can't be edited.`);
      if (task.archivedAt) throw new Error(`${task.key} is archived. Unarchive it first; only the developer can.`);
      // No await from here to the write, so nothing can land between the version check and the edit.
      const current = store.definitionVersion(task.id);
      const reread = `call get_task, merge your change into the current text, and send it with version ${current.number}.`;
      if (patch.description !== undefined) {
        if (!patch.description.trim()) throw new Error("The description can't be blank: send the whole definition, with your change merged in.");
        // An agent working from an older copy would silently undo the developer's edit.
        if (version === undefined) throw new Error(`Pass \`version\`, the definition version your description was written on top of: ${reread}`);
        if (version !== current.number) throw new Error(`The card is at version ${current.number} now: ${reread}`);
      }
      // Prompts show attachments as absolute paths; keep the definition pointing at references.
      const description = patch.description === undefined ? undefined : pathsToRefs(patch.description, attachments.files(task.id));
      let updated;
      try {
        updated = store.updateTask(task.id, { ...patch, description }, label, {
          link: { kind: "agent", id: agentId },
          ...(patch.description !== undefined && current.id !== null ? { baseVersionId: current.id } : {}),
        });
      } catch (err) {
        if (err instanceof DefinitionConflictError) throw new Error(`The card changed meanwhile: ${reread}`);
        throw err;
      }
      return { key: updated.key, title: updated.title, version: store.definitionVersion(task.id).number };
    },
    archiveTask: async (agentId, ref) => {
      const task = findTask(ref);
      if (task.archivedAt) return { key: task.key, title: task.title, already: true };
      const label = await callerLabel({ store, tracks, paseo: deps.paseo(), agentId });
      try {
        store.archiveTask(task.id, { label, agentId });
      } catch (err) {
        if (err instanceof ArchiveRefusedError) throw new Error(`${err.message} If it can't wait, ask the developer.`);
        throw err;
      }
      return { key: task.key, title: task.title, already: false };
    },
    attachFile: async (agentId, { path, name }) => {
      const { agent, label } = await taskAgent(agentId);
      const workspace = store.agentWorkspace(agent.taskId);
      if (!workspace) throw new Error("This task has no workspace yet, so there's nothing to attach from.");
      const attached = attachments.attachFromWorkspace(agent.taskId, workspace, path, { name, by: { label, agentId } });
      return { name: attached.name, ref: refUrl(attached.name) };
    },
    createTask: async (agentId, { title, description, track: trackId, project, start, prompt, pr, distinct }) => {
      const role = await callerRole({ store, paseo: deps.paseo(), agentId });
      // Nobody is there to approve an unattended agent's task (decision 21), so it waits on the developer as a suggestion.
      if (role.kind === "unattended") {
        if (start) throw new Error("This session runs unattended, so create_task adds a suggested follow-up, and a suggestion carries no start: leave `start` and `prompt` out. Nothing was filed.");
        if (pr !== undefined) throw new Error("This session runs unattended, so create_task adds a suggested follow-up, and a suggestion carries no PR: leave `pr` out. Nothing was filed.");
        const task = role.taskId === null ? null : store.findTask(role.taskId);
        if (!task) throw new Error("Paseo couldn't describe the session that started you, so Multitrack can't tell whether the session that started you is one the developer drives; nothing was filed. Ask the developer to file it, or list it as a suggestion in your report if you're working for a task.");
        if (project?.trim()) {
          const named = await callerProject({ store, paseo: deps.paseo(), agentId, project });
          if (named?.path !== task.projectPath) throw new Error(`This session runs unattended, so create_task adds a suggested follow-up, and a suggestion is filed on your task's project, ${task.projectName}: leave \`project\` out. Nothing was filed.`);
        }
        const label = await callerLabel({ store, tracks, paseo: deps.paseo(), agentId });
        const check = store.suggest(task.id, agentId, { title, description, trackId: trackId ?? null, ...(distinct ? { distinct } : {}) }, label);
        log(`agent ${agentId} suggested a follow-up on ${task.key}`);
        return { suggested: { taskKey: task.key, title, check } };
      }
      const caller = await resolveCaller({ store, paseo: deps.paseo(), agentId, project });
      const track = trackId ? tracks.find(trackId) : defaultTrack(tracks);
      if (!track) throw new Error(trackId ? `Unknown track "${trackId}".` : "No tracks are defined.");
      let adopt: { pr: PullRequest; branch: string; base: string; author: string } | undefined;
      if (pr !== undefined) {
        if (track.workspace === "main") throw new Error(`${track.name} works in the project's main checkout, so its tasks can't adopt a PR.`);
        // Asked before GitHub, so a duplicate costs no gh call; the store checks again as it files.
        const holder = store.taskHoldingPr(caller.projectPath, pr);
        if (holder) throw new Error(`${holder.key} already holds PR #${pr}; nothing was filed.`);
        const found = await deps.adoptablePr(caller.projectPath, pr);
        adopt = { pr: { number: found.number, url: found.url, state: "open" }, branch: found.branch, base: found.base, author: found.author };
      }
      const task = store.createTask({ title, description, trackId: track.id, projectPath: caller.projectPath, projectName: caller.projectName, origin: caller.origin, ...(adopt ? { adopt } : {}) });
      log(`task ${task.id} filed from ${caller.origin.taskId ? `task ${caller.origin.taskId}` : `session ${agentId}`}`);
      const filed = { id: task.id, key: task.key, title: task.title, trackName: track.name, projectName: task.projectName };
      if (!start) return filed;
      const driven = await drivenSession({ store, paseo: deps.paseo(), agentId });
      if (!driven.ok) return { ...filed, start: { status: "refused", message: driven.reason } };
      // The agent was asked to file it anyway, so a start that can't happen still leaves the task in Backlog.
      let result: Awaited<ReturnType<typeof deps.startFirstStep>>;
      try {
        result = await deps.startFirstStep(task.id, { append: prompt, startedBy: { title: driven.title, agentId } });
      } catch (err) {
        if (err instanceof StartRefusedError) return { ...filed, start: { status: "refused", message: err.message } };
        // Anything else (Paseo unreachable, say) is a start that failed, not one the task's state refused.
        return { ...filed, start: { status: "failed", stepName: stepLabel(track, track.steps[1]?.id ?? DONE.id), message: errorMessage(err) } };
      }
      if (result.error) return { ...filed, start: { status: "failed", stepName: result.step.name, message: result.error } };
      if (result.waiting) return { ...filed, start: { status: "waiting", stepName: result.step.name, message: result.waiting } };
      return { ...filed, start: { status: "started", stepName: result.step.name } };
    },
    startTask: async (agentId, { task: ref, prompt }) => {
      const task = findTask(ref);
      const driven = await drivenSession({ store, paseo: deps.paseo(), agentId });
      if (!driven.ok) throw new Error(`${driven.reason}; nothing changed.`);
      const result = await deps.startFirstStep(task.id, { append: prompt, startedBy: { title: driven.title, agentId } });
      return { key: task.key, title: task.title, stepName: result.step.name, error: result.error, waiting: result.waiting };
    },
    closeResearch: async (agentId, { task: ref, outcome, handedOver }) => {
      const task = findTask(ref);
      const lead = Object.entries(deps.leads()).find(([path]) => trimSlash(path) === trimSlash(task.projectPath))?.[1];
      if (!lead) throw new Error(`${task.projectName} has no Lead in Multitrack's host settings, so only the developer can close its research; nothing changed.`);
      const paseo = deps.paseo();
      const driven = await drivenSession({ store, paseo, agentId });
      const bot = driven.ok ? await botOf(paseo, agentId) : null;
      if (!bot) throw new Error("Only a bot's own chat can close research, not a step agent, a hook agent, a subagent or an ordinary session; nothing changed.");
      if (!handedOver) {
        // Only an agent's create_task makes the first version the agent's: a suggestion the developer filed is the developer's card.
        const openedByAgent = store.versions(task.id).at(-1)?.author === "agent";
        const opener = openedByAgent && task.origin?.agentId ? await botOf(paseo, task.origin.agentId) : null;
        if (!opener) throw new Error(`${task.key} wasn't opened by a bot, as far as Multitrack can tell, so it's the developer's to close. Pass \`handed_over: true\` only if the developer handed you this card; nothing changed.`);
        if (bot.id !== opener.id && bot.id !== lead) throw new Error(`${task.key} was opened by another bot, and you aren't ${task.projectName}'s Lead. Pass \`handed_over: true\` only if the developer handed you this card; nothing changed.`);
      }
      await deps.closeResearch(task.id, { by: { name: bot.name, agentId }, outcome, handedOver });
      return { key: task.key, title: task.title, suggestions: store.suggestions(task.id).filter((s) => s.state === "open").map((s) => toSuggestionLine(s, tracks)) };
    },
    getTask: (ref) => {
      const task = store.findTask(ref);
      if (!task) return null;
      const track = tracks.find(task.trackId);
      const outcome = store.latestOutcome(task.id);
      return {
        key: task.key,
        title: task.title,
        trackName: track?.name ?? task.trackId,
        stepName: stepLabel(track, task.stepId),
        ballReason: task.ball.reason,
        projectName: task.projectName,
        pr: task.pr,
        description: task.description,
        version: store.definitionVersion(task.id).number,
        latestOutcome: outcome && { ...outcome, stepName: stepLabel(track, outcome.stepId) },
        archivedAt: task.archivedAt,
        originKey: task.origin?.taskKey ?? null,
        suggestions: store.suggestions(task.id).map((s) => toSuggestionLine(s, tracks)),
      };
    },
    listTasks: async (agentId, input) => {
      const all = input.project?.toLowerCase() === "all";
      const project = all ? null : await callerProject({ store, paseo: deps.paseo(), agentId, project: input.project });
      const { rows, total } = listTaskRows(store, tracks, { ...input, projectPath: project?.path ?? null });
      return { scope: { projectName: project?.name ?? null, fellBack: !all && !project }, rows, total };
    },
    listNeedsYou: async (agentId, input) => {
      const all = input.project?.toLowerCase() === "all";
      const project = all ? null : await callerProject({ store, paseo: deps.paseo(), agentId, project: input.project });
      const rows = listNeedsYouRows(store, tracks, { projectPath: project?.path ?? null, includeParked: input.includeParked });
      return { scope: { projectName: project?.name ?? null, fellBack: !all && !project }, rows };
    },
  };
}
