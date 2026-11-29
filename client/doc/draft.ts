import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { taskUpdateRpc, type TaskView, type VersionView } from "../../shared/rpc.ts";
import { useRefreshAll } from "../hooks.ts";
import { useUploading } from "../pending-uploads.ts";

/** Someone else's version that landed while you had unsaved edits. */
export interface Incoming {
  versionId: number;
  author: string;
  at: string;
  title: string;
  description: string;
}

/**
 * Editing the title and definition with an explicit save. The edit remembers the version it
 * started from: saving on top of a newer one comes back as a conflict, and a newer version seen
 * while polling raises the same "updated while you were editing" banner. While there are no
 * unsaved edits, the draft quietly follows upstream changes.
 */
export function useDefinitionDraft(task: TaskView) {
  const update = useRpc(taskUpdateRpc);
  const refresh = useRefreshAll();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.description);
  const [title, setTitle] = useState(task.title);
  const [base, setBase] = useState({ versionId: task.versionId, title: task.title, description: task.description });
  const [rejected, setRejected] = useState<VersionView | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  // Saving closes the editor, so a file still uploading would get its reference after that.
  const uploading = useUploading({ kind: "task", id: task.id });

  const dirty = editing && (draft !== base.description || title.trim() !== base.title);

  const rebase = (to: { versionId: number; title: string; description: string }) => {
    setBase(to);
    setDraft(to.description);
    setTitle(to.title);
    setRejected(null);
  };

  // Nothing unsaved: follow whatever's current.
  useEffect(() => {
    if (!dirty && task.versionId !== base.versionId) rebase({ versionId: task.versionId, title: task.title, description: task.description });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.versionId, dirty]);

  const incoming: Incoming | null = !dirty
    ? null
    : rejected && rejected.id >= task.versionId
      ? { versionId: rejected.id, author: rejected.author, at: rejected.at, title: rejected.title, description: rejected.description }
      : task.versionId !== base.versionId
        ? { versionId: task.versionId, author: task.definitionAuthor, at: task.definitionAt, title: task.title, description: task.description }
        : null;

  const save = useMutation({
    mutationFn: (force: boolean) =>
      update({ id: task.id, title: title.trim() || undefined, description: draft, baseVersionId: base.versionId, force: force || undefined }),
    onSuccess: (result) => {
      if ("conflict" in result) {
        setRejected(result.conflict.version);
        return;
      }
      setEditing(false);
      setConfirmingCancel(false);
      rebase({ versionId: result.task.versionId, title: result.task.title, description: result.task.description });
      void refresh();
    },
  });

  const start = () => {
    rebase({ versionId: task.versionId, title: task.title, description: task.description });
    setConfirmingCancel(false);
    save.reset();
    setEditing(true);
  };
  const close = () => {
    setEditing(false);
    setConfirmingCancel(false);
    rebase({ versionId: task.versionId, title: task.title, description: task.description });
  };
  /** Esc / Cancel: asks first when there are unsaved changes. */
  const cancel = () => (dirty ? setConfirmingCancel(true) : close());
  /** "Keep mine": save anyway as a new version; theirs stays in history. */
  const keepMine = () => {
    if (!uploading) save.mutate(true);
  };
  const saveNow = () => {
    if (!uploading) save.mutate(false);
  };
  /** "Discard mine": take their version. */
  const discardMine = () => {
    if (incoming) rebase({ versionId: incoming.versionId, title: incoming.title, description: incoming.description });
  };

  // Keyboard handlers registered once read the latest state through this ref.
  const live = useRef({ save: saveNow, cancel, saving: save.isPending });
  live.current = { save: saveNow, cancel, saving: save.isPending };

  return {
    editing,
    start,
    draft,
    setDraft,
    title,
    setTitle,
    dirty,
    incoming,
    save: saveNow,
    saving: save.isPending,
    uploading,
    error: save.error,
    keepMine,
    discardMine,
    cancel,
    close,
    confirmingCancel,
    setConfirmingCancel,
    live,
  };
}

export type DefinitionDraft = ReturnType<typeof useDefinitionDraft>;
