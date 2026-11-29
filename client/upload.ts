import { useRpc } from "@getpaseo/plugin/client";
import { useState } from "react";
import { MAX_ATTACHMENT_BYTES, UPLOAD_CHUNK_BYTES } from "../shared/attachment-refs.ts";
import {
  attachmentUploadBeginRpc,
  attachmentUploadCancelRpc,
  attachmentUploadChunkRpc,
  attachmentUploadCommitRpc,
  type AttachmentOwner,
  type AttachmentView,
} from "../shared/rpc.ts";
import { useRefreshAll } from "./hooks.ts";
import { pendingUploads } from "./pending-uploads.ts";
import { toBase64, type WebFile } from "./web.ts";
import { errorMessage } from "../shared/errors.ts";

export interface UploadItem {
  key: number;
  name: string;
  size: number;
  sent: number;
  error: string | null;
}

let nextKey = 0;

/**
 * Uploads files to a task or draft in 1 MiB chunks (a plugin call times out after 30 s), with
 * progress. `upload` resolves with the stored attachment (whose name may carry a suffix), or null
 * if it failed; failures stay listed until dismissed.
 */
export function useUpload(owner: AttachmentOwner) {
  const begin = useRpc(attachmentUploadBeginRpc);
  const chunk = useRpc(attachmentUploadChunkRpc);
  const commit = useRpc(attachmentUploadCommitRpc);
  const cancel = useRpc(attachmentUploadCancelRpc);
  const refresh = useRefreshAll();
  const [items, setItems] = useState<UploadItem[]>([]);
  const patch = (key: number, change: Partial<UploadItem>) => setItems((all) => all.map((i) => (i.key === key ? { ...i, ...change } : i)));

  async function upload(file: WebFile): Promise<AttachmentView | null> {
    const key = nextKey++;
    setItems((all) => [...all, { key, name: file.name || "file", size: file.size, sent: 0, error: null }]);
    if (file.size > MAX_ATTACHMENT_BYTES) {
      patch(key, { error: `Too big: files can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.` });
      return null;
    }
    let uploadId: string | null = null;
    const finish = pendingUploads.start(owner);
    try {
      uploadId = (await begin({ owner, name: file.name || "pasted file", size: file.size, mime: file.type })).uploadId;
      for (let offset = 0, index = 0; offset < file.size; offset += UPLOAD_CHUNK_BYTES, index++) {
        const end = Math.min(file.size, offset + UPLOAD_CHUNK_BYTES);
        const data = toBase64(await file.slice(offset, end).arrayBuffer());
        await chunk({ uploadId, index, data });
        patch(key, { sent: end });
      }
      const { attachment } = await commit({ uploadId });
      setItems((all) => all.filter((i) => i.key !== key));
      void refresh();
      return attachment;
    } catch (err) {
      if (uploadId) void cancel({ uploadId }).catch(() => undefined);
      patch(key, { error: errorMessage(err) });
      return null;
    } finally {
      finish();
    }
  }

  const dismiss = (key: number) => setItems((all) => all.filter((i) => i.key !== key));
  return { items, upload, dismiss };
}
