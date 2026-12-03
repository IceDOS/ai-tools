import { useRef, useState } from "react";
import { Button, TextArea } from "@heroui/react";
import { api } from "../api";
import { attachLine } from "../lib";

interface Upload {
  path: string;
  name: string;
  image: boolean;
  url: string;
}

async function upload(file: File): Promise<Upload> {
  // A pasted screenshot has a generic name, so give it one the agent can tell apart.
  const name = file.name && file.name !== "image.png" ? file.name : `pasted-${Date.now()}.${file.type.split("/")[1] || "png"}`;
  return api<Upload>(`/api/upload?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "content-type": file.type || "application/octet-stream" },
    body: file,
  });
}

export default function Composer({
  placeholder,
  disabled,
  onSend,
}: {
  placeholder: string;
  disabled: boolean;
  onSend: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Upload[]>([]);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const attach = async (list: Iterable<File>) => {
    for (const file of list) {
      setUploading((n) => n + 1);
      setError(null);
      try {
        const up = await upload(file);
        setFiles((prev) => [...prev, up]);
      } catch (err) {
        setError(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };

  const ready = !disabled && !sending && !uploading && (text.trim() !== "" || files.length > 0);

  const submit = async () => {
    if (!ready) return;
    const body = [text.trim(), ...files.map((f) => attachLine(f.image ? "image" : "file", f.path))].filter(Boolean).join("\n");
    setSending(true);
    try {
      await onSend(body);
      setText("");
      setFiles([]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="border-t border-separator p-3"
      onDragOver={(e) => {
        if (!disabled && e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (disabled || !e.dataTransfer.files.length) return;
        e.preventDefault();
        void attach(e.dataTransfer.files);
      }}
    >
      {(files.length > 0 || uploading > 0) && (
        <div className="mb-2 flex flex-wrap gap-2">
          {files.map((f, i) => (
            <span key={f.path} className="flex items-center gap-1 rounded-lg bg-surface px-2 py-1 text-xs">
              {f.image ? <img src={f.url} alt="" className="h-8 w-8 rounded object-cover" /> : <span aria-hidden>📎</span>}
              <span className="max-w-40 truncate">{f.name}</span>
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                className="px-1 text-muted hover:text-foreground"
                onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </span>
          ))}
          {uploading > 0 && <span className="px-2 py-1 text-xs text-muted">Uploading {uploading}…</span>}
        </div>
      )}
      <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2">
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) void attach(e.target.files);
            e.target.value = "";
          }}
        />
        <Button variant="ghost" isIconOnly aria-label="Attach files" isDisabled={disabled} onPress={() => picker.current?.click()}>
          📎
        </Button>
        <TextArea
          rows={2}
          className="w-full resize-none"
          placeholder={placeholder}
          aria-label={placeholder}
          value={text}
          disabled={disabled}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const pasted = [...e.clipboardData.files];
            if (!pasted.length) return;
            e.preventDefault();
            void attach(pasted);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <Button variant="primary" onPress={() => void submit()} isDisabled={!ready}>
          {sending ? "Sending" : "Send"}
        </Button>
        {error ? (
          <p className="col-start-2 mt-1 text-[11px] text-danger">{error}</p>
        ) : (
          <p className="col-start-2 mt-1 text-[11px] text-muted">Enter sends · Shift+Enter for a new line · paste or drop files to attach</p>
        )}
      </div>
    </div>
  );
}
