import { useRef } from "react";
import { api, fmtSize, fmtTime } from "../api";
import { Card, CopyButton, useAction, usePoll } from "../ui";

interface Item { id: string; originalName: string; mime: string; size: number; expiresAt: number; kind: "image" | "document" | "audio" | "video" }

export function Media({ notify }: { notify: (m: string, bad?: boolean) => void }) {
  const list = usePoll(() => api.get<{ items: Item[]; maxBytes: number }>("/api/media"), 0);
  const { busy, run } = useAction(notify);
  const file = useRef<HTMLInputElement>(null);
  const max = list.data ? Math.floor(list.data.maxBytes / 1_048_576) : 16;

  return (
    <div className="grid gap-4">
      <Card title="Upload a file">
        <p className="mut mb-2">Images, PDF, Word, Excel, PowerPoint, TXT or CSV up to {max} MB. Files are encrypted and deleted automatically when they expire.</p>
        <input ref={file} type="file" className="input" accept="image/*,audio/*,video/*,.pdf,.docx,.xlsx,.pptx,.txt,.csv" />
        <button
          className="btn mt-2"
          disabled={busy}
          onClick={() => {
            const f = file.current?.files?.[0];
            if (!f) return notify("Choose a file first", true);
            void run(async () => { await api.upload(f); if (file.current) file.current.value = ""; await list.reload(); }, "Uploaded");
          }}
        >
          Upload
        </button>
      </Card>

      <Card title="Media library">
        {!list.data || list.data.items.length === 0 ? <p className="mut">No files. Upload one, or ask your assistant for an upload link.</p> : (
          <ul className="grid gap-3">
            {list.data.items.map((m) => (
              <li key={m.id} className="flex gap-3 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
                {m.kind === "image" ? (
                  <img src={`/media/${m.id}/preview`} alt={m.originalName} className="size-16 shrink-0 rounded-lg object-cover" loading="lazy" />
                ) : (
                  <div className="grid size-16 shrink-0 place-items-center rounded-lg bg-neutral-200 text-xs font-bold dark:bg-neutral-800">{m.originalName.split(".").pop()?.toUpperCase()}</div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{m.originalName}</div>
                  <div className="mut text-xs">{m.mime} - {fmtSize(m.size)} - expires {fmtTime(m.expiresAt)}</div>
                  <code className="mt-1 block break-all text-xs">{m.id}</code>
                  <div className="mt-2 flex gap-2">
                    <CopyButton text={m.id} label="Copy ID" notify={notify} />
                    <button className="btn-bad" disabled={busy} onClick={() => { if (confirm(`Delete ${m.originalName}?`)) void run(async () => { await api.del(`/media/${m.id}`); await list.reload(); }, "Deleted"); }}>Delete</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
