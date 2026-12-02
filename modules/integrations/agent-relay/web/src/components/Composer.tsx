import { useState } from "react";
import { Button, TextArea } from "@heroui/react";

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
  const [sending, setSending] = useState(false);

  const submit = async () => {
    const body = text.trim();
    if (!body || sending || disabled) return;
    setSending(true);
    try {
      await onSend(body);
      setText("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="border-t border-separator p-3">
      <div className="flex items-end gap-2">
        <TextArea
          rows={2}
          className="flex-1 resize-none"
          placeholder={placeholder}
          aria-label={placeholder}
          value={text}
          disabled={disabled}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <Button variant="primary" onPress={() => void submit()} isDisabled={disabled || sending || !text.trim()}>
          {sending ? "Sending" : "Send"}
        </Button>
      </div>
      <p className="mt-1 text-[11px] text-muted">Enter sends · Shift+Enter for a new line</p>
    </div>
  );
}
