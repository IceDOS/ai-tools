import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUturnCcwLeft, Paperclip, PaperPlane, Plus } from "@gravity-ui/icons";
import { Button, Chip, CloseButton, Kbd, Separator, Spinner, Typography, TextArea, TextField, Tooltip } from "@heroui/react";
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
  const area = useRef<HTMLTextAreaElement>(null);

  // Grows with the draft up to a point; the bar stays one line when empty.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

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

  const toggleReply = () => {
    if (!disabled) setExpectsReply((v) => !v);
  };

  return (
    <>
      <Separator />
      <div
        className="px-3 pt-2 pb-safe"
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
                {f.image ? <img src={f.url} alt="" className="size-8 rounded object-cover" /> : <Paperclip aria-hidden className="size-4" />}
                <span className="max-w-40 truncate">{f.name}</span>
                <CloseButton
                  aria-label={`Remove ${f.name}`}
                  className="size-11 shrink-0 desk:size-6"
                  onPress={() => setFiles((prev) => prev.filter((_, j) => j !== i))}
                />
              </Chip>
            ))}
            {uploading > 0 && (
              <>
                <Spinner size="sm" aria-label={`Uploading ${uploading} files`} />
                <Typography type="body-xs" color="muted" className="leading-4">
                  Uploading {uploading}…
                </Typography>
              </>
            )}
          </div>
        )}
        <div className="flex items-end gap-1.5 rounded-2xl bg-field-background p-1">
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
          <Button
            variant="ghost"
            isIconOnly
            aria-label="Attach files"
            isDisabled={disabled}
            className="size-11 shrink-0 rounded-full"
            onPress={() => picker.current?.click()}
          >
            <Plus aria-hidden className="size-5" />
          </Button>
          <TextField value={text} onChange={setText} isDisabled={disabled} className="min-w-0 flex-1" aria-label={placeholder}>
            <TextArea
              ref={area}
              rows={1}
              className="max-h-40 min-h-11 w-full resize-none border-0 bg-transparent px-1 py-2 shadow-none desk:min-h-10"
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
          <Tooltip delay={300}>
            <Tooltip.Trigger
              aria-label={expectsReply ? "Reply expected: on" : "Reply expected: off"}
              aria-pressed={expectsReply}
              className={`inline-flex size-11 shrink-0 items-center justify-center rounded-full ${
                expectsReply ? "bg-accent text-accent-foreground" : "text-muted hover:bg-default hover:text-foreground"
              } ${disabled ? "opacity-50" : ""}`}
              onClick={toggleReply}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  toggleReply();
                }
              }}
            >
              <ArrowUturnCcwLeft aria-hidden className="size-5" />
            </Tooltip.Trigger>
            <Tooltip.Content>Reply expected</Tooltip.Content>
          </Tooltip>
          <Button
            variant="primary"
            isIconOnly
            aria-label="Send message"
            isDisabled={!ready}
            className="size-11 shrink-0 rounded-full"
            onPress={() => void submit()}
          >
            {sending ? <Spinner size="sm" aria-label="Sending" /> : <PaperPlane aria-hidden className="size-5" />}
          </Button>
        </div>
        <div className="mt-1 min-h-4 px-1">
          {error ? (
            <Typography type="body-xs" className="leading-4 text-danger">
              {error}
            </Typography>
          ) : (
            <div className="hidden items-center gap-1.5 tab:flex">
              <Kbd>Enter</Kbd>
              <Typography type="body-xs" color="muted" className="leading-4">
                sends ·
              </Typography>
              <Kbd>Shift</Kbd>
              <Kbd>Enter</Kbd>
              <Typography type="body-xs" color="muted" className="leading-4">
                new line · paste or drop files to attach
              </Typography>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
