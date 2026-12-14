import { useRef, useState } from "react";
import { Button, Checkbox, Chip, CloseButton, Kbd, Separator, Spinner, Text, TextArea, TextField } from "@heroui/react";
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
  onSend: (text: string, expectsReply: boolean) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Upload[]>([]);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // Off after every send: a debt is asked for per message, never by accident twice.
  const [expectsReply, setExpectsReply] = useState(false);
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
      await onSend(body, expectsReply);
      setText("");
      setFiles([]);
      setExpectsReply(false);
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <Separator />
      <div
        className="p-3"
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
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {files.map((f, i) => (
              <Chip key={f.path} size="sm" variant="secondary" className="gap-1 pl-1 pr-0">
                {f.image ? <img src={f.url} alt="" className="size-8 rounded object-cover" /> : <span aria-hidden>📎</span>}
                <span className="max-w-40 truncate">{f.name}</span>
                <CloseButton aria-label={`Remove ${f.name}`} onPress={() => setFiles((prev) => prev.filter((_, j) => j !== i))} />
              </Chip>
            ))}
            {uploading > 0 && (
              <>
                <Spinner size="sm" aria-label={`Uploading ${uploading} files`} />
                <Text size="xs" variant="muted">
                  Uploading {uploading}…
                </Text>
              </>
            )}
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
          <TextField value={text} onChange={setText} isDisabled={disabled} className="w-full" aria-label={placeholder}>
            <TextArea
              rows={2}
              className="w-full resize-none"
              placeholder={placeholder}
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
          </TextField>
          <div className="flex flex-col items-center gap-1">
            <Button variant="primary" onPress={() => void submit()} isDisabled={!ready}>
              {sending ? <Spinner size="sm" aria-label="Sending" /> : "Send"}
            </Button>
            <Checkbox
              isSelected={expectsReply}
              onChange={setExpectsReply}
              isDisabled={disabled}
              aria-label="Ask the receivers for a reply"
            >
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              <Checkbox.Content>Reply</Checkbox.Content>
            </Checkbox>
          </div>
          <div className="col-span-2 col-start-2 mt-1 flex min-w-0 items-center gap-1.5">
            {error ? (
              <Text size="xs" variant="danger">
                {error}
              </Text>
            ) : (
              <>
                <Kbd>Enter</Kbd>
                <Text size="xs" variant="muted">
                  sends ·
                </Text>
                <Kbd>Shift</Kbd>
                <Kbd>Enter</Kbd>
                <Text size="xs" variant="muted">
                  new line · paste or drop files to attach
                </Text>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
