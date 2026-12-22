import { useState } from "react";
import { Alert, Button, Input, Label, TextField, Typography } from "@heroui/react";

export interface LoginProps {
  onSubmit: (token: string) => Promise<string | null>;
}

// Full-screen token gate; the server sets an HttpOnly cookie when the token matches.
export default function Login({ onSubmit }: LoginProps) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const change = (value: string) => {
    setToken(value);
    if (error) setError(null);
  };

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onSubmit(token);
      if (res) setError(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-dvh w-full items-center justify-center overflow-y-auto bg-background p-4">
      <form noValidate onSubmit={submit} className="flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-separator bg-surface p-6">
        <div className="space-y-1">
          <Typography type="h3" className="block">Agent Relay</Typography>
          <Typography type="body-sm" color="muted" className="block">
            Enter the web token to continue. It is stored in the server's web-token file.
          </Typography>
        </div>
        {error && (
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{error}</Alert.Description>
            </Alert.Content>
          </Alert>
        )}
        <TextField value={token} onChange={change} isInvalid={!!error} className="w-full">
          <Label>Access token</Label>
          <Input type="password" autoFocus placeholder="token" autoComplete="current-password" />
        </TextField>
        <Button type="submit" variant="primary" isDisabled={busy || !token.trim()} className="min-h-11 min-w-11">
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </div>
  );
}
