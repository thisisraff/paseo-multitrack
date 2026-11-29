import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import type { ChangeRoute } from "../shared/change-routes.ts";
import { taskRejectRpc, taskRequestChangesRpc, taskRespondPermissionRpc, type TaskView } from "../shared/rpc.ts";
import { ownMove, useAcknowledge } from "./acknowledge.ts";
import { Docked } from "./dock.tsx";
import { FeedbackBox } from "./FeedbackBox.tsx";
import { useRefreshAll } from "./hooks.ts";
import { Button, ConfirmStrip, Dropdown, ErrorText, SPACE, Toggle, TYPE, WEIGHT } from "./ui.tsx";
import { useTracks } from "./tracks.ts";
import { stepLabel } from "../shared/tracks.ts";

/** task.respond-permission caps Keep planning's note at this; task.request-changes has no cap, so the other routes get no limit. */
const KEEP_PLANNING_NOTE_MAX = 2000;

const SEND: Record<ChangeRoute["kind"], (route: ChangeRoute) => string> = {
  "changes-step": (r) => `Send to ${r.kind === "changes-step" ? r.name : ""}`,
  gate: () => "Request changes",
  "keep-planning": () => "Keep planning",
  reject: () => "Reject…",
};

/**
 * The Request changes form (CONTEXT.md): one form for Request changes, Keep planning and Reject, offering
 * only `routes` (shared/change-routes.ts). The Send to menu shows only with more than one route; the
 * first is the default. Its Send is the decision's one filled button while it's open, and Reject confirms in
 * place. The text box keeps typing to itself (FeedbackBox), so a keystroke never re-renders the form's actions.
 */
export function RequestChangesForm({
  task,
  theme,
  routes,
  seed = "",
  onCancel,
  onSent,
}: {
  task: TaskView;
  theme: PluginTheme;
  routes: ChangeRoute[];
  /** What the box starts with: a failed deploy's output. */
  seed?: string;
  onCancel: () => void;
  onSent: () => void;
}) {
  const { colors } = theme;
  const requestChanges = useRpc(taskRequestChangesRpc);
  const respond = useRpc(taskRespondPermissionRpc);
  const reject = useRpc(taskRejectRpc);
  const refresh = useRefreshAll();
  const acknowledge = useAcknowledge();
  const latest = useRef(seed);
  const [feedback, setFeedback] = useState(seed);
  const [picked, setPicked] = useState(0);
  const [skip, setSkip] = useState(true);
  const [confirmingReject, setConfirmingReject] = useState(false);
  const route = routes[picked] ?? routes[0];
  const track = useTracks().find(task.trackId);
  const send = useMutation({
    ...ownMove(task.id),
    mutationFn: async (r: ChangeRoute) => {
      const text = latest.current.trim();
      if (r.kind === "changes-step") return requestChanges({ id: task.id, feedback: text, skipReview: skip });
      if (r.kind === "gate") return requestChanges({ id: task.id, feedback: text });
      if (r.kind === "reject") return reject({ id: task.id });
      const request = task.ball.request!;
      // A provider's own refusing choice stands in for the plain deny, as on the request's buttons.
      const refusing = request.actions.find((a) => a.behavior === "deny");
      return respond({ id: task.id, requestId: request.requestId, choice: refusing ? { actionId: refusing.id } : "deny", ...(text ? { note: text } : {}) });
    },
    onSuccess: (_, r) => {
      acknowledge(r.kind === "reject" ? `Rejected ${task.key} · back to Backlog` : r.kind === "keep-planning" ? "Sent back to planning" : `Changes requested on ${task.key}`);
      refresh();
      onSent();
    },
  });
  if (!route) return null;
  // Keep planning's note is optional, and Reject sends none; the others need what to change.
  const needsText = route.kind === "changes-step" || route.kind === "gate";
  const sendLabel = SEND[route.kind](route);
  // Where each route sends the task, as the Send to menu names it: Reject is Backlog, the gate stays in its step.
  const destination = (r: ChangeRoute) => (r.kind === "changes-step" ? r.name : r.kind === "reject" ? "Backlog" : r.kind === "keep-planning" ? "Plan" : stepLabel(track, task.stepId));
  return (
    <View style={{ gap: SPACE.md }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Text style={{ flex: 1, color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>Request changes</Text>
        <Button theme={theme} kind="quiet" label="Cancel" onPress={onCancel} />
      </View>
      {route.kind === "reject" ? null : (
        <FeedbackBox
          seed={latest.current}
          placeholder={route.kind === "changes-step" ? `What should the ${route.name} agent change?` : route.kind === "keep-planning" ? "What to change (optional)" : "Describe the changes you want"}
          maxLength={route.kind === "keep-planning" ? KEEP_PLANNING_NOTE_MAX : undefined}
          theme={theme}
          latest={latest}
          onSettled={setFeedback}
        />
      )}
      {routes.length > 1 || (route.kind === "changes-step" && route.skipLabel) ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, zIndex: 1 }}>
          {routes.length > 1 ? (
            <>
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>Send to</Text>
              <Dropdown
                theme={theme}
                label="Send to"
                options={routes.map((r, i) => ({ id: String(i), label: destination(r) }))}
                value={String(picked)}
                onChange={(id) => {
                  setPicked(Number(id ?? 0));
                  setConfirmingReject(false);
                }}
              />
            </>
          ) : null}
          <View style={{ flex: 1 }} />
          {route.kind === "changes-step" && route.skipLabel ? <Toggle theme={theme} label={route.skipLabel} checked={skip} onChange={setSkip} /> : null}
        </View>
      ) : null}
      {route.kind === "changes-step" && route.reopenPr ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>The PR was closed: the agent will reopen it, or open a new one.</Text>
      ) : null}
      <Docked>
        {confirmingReject ? (
          <ConfirmStrip
            theme={theme}
            icon="CircleX"
            question={`Reject ${task.key}?`}
            consequence="It goes back to Backlog."
            verb="Reject"
            tone="destroy"
            busy={send.isPending && "Rejecting…"}
            error={send.error}
            onConfirm={() => send.mutate(route)}
            onCancel={() => setConfirmingReject(false)}
          />
        ) : (
          <View style={{ gap: SPACE.sm }}>
            <Button
              theme={theme}
              kind={route.kind === "reject" ? "destructive" : "primary"}
              fullWidth
              label={sendLabel}
              pending={send.isPending ? "Sending…" : undefined}
              disabled={needsText && !feedback.trim()}
              onPress={() => (route.kind === "reject" ? setConfirmingReject(true) : send.mutate(route))}
            />
            <ErrorText theme={theme} error={send.error} />
          </View>
        )}
      </Docked>
    </View>
  );
}
