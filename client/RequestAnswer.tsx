import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { Fragment, useContext, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { RequestAction } from "../shared/ball.ts";
import { taskRespondPermissionRpc, type CardView } from "../shared/rpc.ts";
import { useAcknowledge } from "./acknowledge.ts";
import { useRefreshAll } from "./hooks.ts";
import { MONO } from "./markdown/Markdown.tsx";
import { Docked } from "./dock.tsx";
import { ActionRow, Button, Compact, ErrorText, SPACE, TYPE, WEIGHT } from "./ui.tsx";

type Choice = "allow" | "deny";
type Answer = Choice | RequestAction;
type Kind = "permission" | "plan";

const LABELS: Record<Kind, Record<Choice, string>> = {
  permission: { allow: "Allow", deny: "Deny" },
  plan: { allow: "Approve plan", deny: "Keep planning" },
};
const TOASTS: Record<Kind, Record<Choice, string>> = {
  permission: { allow: "Allowed", deny: "Denied" },
  plan: { allow: "Plan approved", deny: "Sent back to planning" },
};

/**
 * The answers to the agent's plan approval or permission request: the allowing one filled, the refusing one beside
 * it, or the provider's own choices as given (its primary filled, else its first allowing one; a danger one red).
 * `note` goes with a plan's refusal. Errors (a request answered meanwhile) stay inline until the next poll drops
 * or replaces the request. An answered request's buttons stay disabled until the refresh drops it, since a second answer would
 * only be refused as stale. `grow` lets a phone row widen the filled one; `children` sit at the end of the row.
 */
export function RequestButtons(props: RequestButtonsProps) {
  // One mutation per request: a refused answer's error says nothing about the request that replaced it.
  return <AnswerButtons key={props.task.ball.request!.requestId} {...props} />;
}

type RequestButtonsProps = {
  task: CardView;
  theme: PluginTheme;
  note?: string;
  grow?: (button: ReactNode) => ReactNode;
  children?: ReactNode;
  /** Your move's layout: the filled answer full width, the rest beside each other under it, docked on a phone. `extra` joins them; `allowOnly` drops the refusing answers (a plan's Keep planning… opens the form instead). */
  decision?: { extra?: ReactNode; allowOnly?: boolean };
};

function AnswerButtons({ task, theme, note, grow = (b) => b, children, decision }: RequestButtonsProps) {
  const compact = useContext(Compact);
  const respond = useRpc(taskRespondPermissionRpc);
  const refresh = useRefreshAll();
  const acknowledge = useAcknowledge();
  const request = task.ball.request!;
  const [answered, setAnswered] = useState<string>();
  const mutation = useMutation({
    mutationFn: (answer: Answer) => {
      const refusing = typeof answer === "string" ? answer === "deny" : answer.behavior === "deny";
      const choice = typeof answer === "string" ? answer : { actionId: answer.id };
      return respond({ id: task.id, requestId: request.requestId, choice, ...(refusing && note?.trim() ? { note: note.trim() } : {}) });
    },
    onSuccess: (_, answer) => {
      setAnswered(request.requestId);
      acknowledge(typeof answer === "string" ? TOASTS[request.kind][answer] : "Response sent");
      refresh();
    },
  });
  const press = (answer: Answer) => () => mutation.mutate(answer);
  const disabled = mutation.isPending || answered === request.requestId;
  const labels = LABELS[request.kind];
  const { actions } = request;
  const primary = actions.find((a) => a.variant === "primary") ?? actions.find((a) => a.behavior === "allow");
  if (decision) {
    const filled = actions.length ? primary : undefined;
    // A cut request can't be allowed, so nothing is filled and only its refusing answers stay.
    const lead = request.cut ? undefined : <Button theme={theme} kind="primary" fullWidth label={filled?.label ?? labels.allow} disabled={disabled} onPress={press(filled ?? "allow")} />;
    const rest = actions.length
      ? actions.filter((a) => (request.cut ? a.behavior === "deny" : a !== primary && !(decision.allowOnly && a.behavior === "deny"))).map((a) => <Button key={a.id} theme={theme} kind={a.variant === "danger" ? "destructive" : "secondary"} fullWidth label={a.label} disabled={disabled} onPress={press(a)} />)
      : decision.allowOnly
        ? []
        : [<Button key="deny" theme={theme} kind="secondary" fullWidth label={labels.deny} disabled={disabled} onPress={press("deny")} />];
    // A provider that offers a cut request only allowing choices leaves nothing to press here.
    if (!lead && rest.length === 0) return null;
    return (
      <Docked>
        <View style={{ gap: SPACE.xs }}>
          <ActionRow primary={lead} secondaries={[...rest, decision.extra]} />
          <ErrorText theme={theme} error={mutation.error} />
        </View>
      </Docked>
    );
  }
  const buttons = actions.length ? (
    actions.map((a) =>
      a === primary ? (
        <Fragment key={a.id}>{grow(<Button theme={theme} kind="primary" fullWidth={compact} label={a.label} disabled={disabled} onPress={press(a)} />)}</Fragment>
      ) : (
        <Button key={a.id} theme={theme} kind={a.variant === "danger" ? "destructive" : "secondary"} label={a.label} disabled={disabled} onPress={press(a)} />
      ),
    )
  ) : (
    <>
      {grow(<Button theme={theme} kind="primary" fullWidth={compact} label={labels.allow} disabled={disabled} onPress={press("allow")} />)}
      <Button theme={theme} kind="destructive" label={labels.deny} disabled={disabled} onPress={press("deny")} />
    </>
  );
  return (
    <View style={{ gap: SPACE.xs, flexShrink: 0 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.sm }}>
        {buttons}
        {children}
      </View>
      <ErrorText theme={theme} error={mutation.error} />
    </View>
  );
}

/**
 * Your move's answer to a permission request: its tool and text as typed, with its real lines and spacing, never
 * as markdown, so a command's `*` or backticks read as they'll run, then Allow and Deny. A cut request says it's
 * cut and can only be refused here.
 */
export function PermissionMove({ task, theme }: { task: CardView; theme: PluginTheme }) {
  const request = task.ball.request!;
  const { colors } = theme;
  return (
    <View style={{ gap: SPACE.md }}>
      {request.tool || request.summary ? (
        <View style={{ gap: SPACE.xs, backgroundColor: colors.surface0, borderRadius: 6, padding: SPACE.sm }}>
          {request.tool ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>{request.tool}</Text> : null}
          {request.summary ? (
            <Text selectable style={{ color: colors.foreground, fontFamily: MONO, fontSize: TYPE.meta }}>
              {request.summary}
            </Text>
          ) : null}
        </View>
      ) : null}
      {request.cut ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>This request is too long for Multitrack to hold, so only its start is shown. To allow it, answer in the session.</Text> : null}
      <RequestButtons task={task} theme={theme} decision={{}} />
    </View>
  );
}
