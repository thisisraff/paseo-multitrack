/** A thrown value's message, for logs and user-facing errors: anything can be thrown, not just Errors. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What `task.get` says of a task that no longer exists. RPC errors reach the client as text, so the client matches on this. */
export const TASK_NOT_FOUND = "Task not found";

export function isTaskNotFound(err: unknown): boolean {
  return errorMessage(err).includes(TASK_NOT_FOUND);
}
