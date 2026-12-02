import { useEffect, useState } from "react";
import { Button, Input, Modal } from "@heroui/react";

export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Container>
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>{title}</Modal.Heading>
          </Modal.Header>
          <Modal.Body>
            <p className="text-sm text-muted">{body}</p>
          </Modal.Body>
          <Modal.Footer className="flex justify-end gap-2">
            <Button variant="tertiary" onPress={onClose}>
              Cancel
            </Button>
            <Button variant={danger ? "danger" : "primary"} onPress={onConfirm}>
              {confirmLabel}
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function NewChannelDialog({
  open,
  group,
  onClose,
  onCreate,
}: {
  open: boolean;
  group: string;
  onClose: () => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const valid = NAME_RE.test(name);

  useEffect(() => {
    if (open) {
      setName("");
      setError(null);
    }
  }, [open]);

  const create = async () => {
    if (!valid) return;
    try {
      await onCreate(name);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Container>
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>New channel</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="space-y-2">
            <p className="text-sm text-muted">Channel in group {group}. You join it automatically.</p>
            <Input
              autoFocus
              placeholder="design-review"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
            />
            {!valid && name.length > 0 && (
              <p className="text-xs text-danger">Lowercase letters, digits and dashes, up to 32 characters.</p>
            )}
            {error && <p className="text-xs text-danger">{error}</p>}
          </Modal.Body>
          <Modal.Footer className="flex justify-end gap-2">
            <Button variant="tertiary" onPress={onClose}>
              Cancel
            </Button>
            <Button variant="primary" isDisabled={!valid} onPress={() => void create()}>
              Create
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}

const GROUP_NAME_RE = /^[\x20-\x7e]{1,32}$/;

function nameError(name: string, required: boolean): string | null {
  const trimmed = name.trim();
  if (!trimmed) return required ? "A name is required." : null;
  if (!GROUP_NAME_RE.test(trimmed)) return "1-32 printable characters.";
  return null;
}

// A group may stay unnamed: core still gives it an id, which is what the sidebar falls back to.
export function NewGroupDialog({
  open,
  onClose,
  onCreate,
}: {
  open: boolean;
  onClose: () => void;
  onCreate: (name?: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const invalid = nameError(name, false);

  useEffect(() => {
    if (open) {
      setName("");
      setError(null);
    }
  }, [open]);

  const create = async () => {
    if (invalid) return;
    try {
      await onCreate(name.trim() || undefined);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Container>
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>New group</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="space-y-2">
            <p className="text-sm text-muted">
              A group you create stays here even when it is empty, so you can spawn an agent into it.
            </p>
            <Input
              autoFocus
              placeholder="design-review (optional)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
            />
            {invalid && <p className="text-xs text-danger">{invalid}</p>}
            {error && <p className="text-xs text-danger">{error}</p>}
          </Modal.Body>
          <Modal.Footer className="flex justify-end gap-2">
            <Button variant="tertiary" onPress={onClose}>
              Cancel
            </Button>
            <Button variant="primary" isDisabled={!!invalid} onPress={() => void create()}>
              Create group
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}

export function RenameGroupDialog({
  open,
  current,
  onClose,
  onRename,
}: {
  open: boolean;
  current: string;
  onClose: () => void;
  onRename: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const invalid = nameError(name, true);

  useEffect(() => {
    if (open) {
      setName(current);
      setError(null);
    }
  }, [open, current]);

  const rename = async () => {
    if (invalid) return;
    try {
      await onRename(name.trim());
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Container>
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>Rename group</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="space-y-2">
            <Input
              autoFocus
              placeholder="design-review"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void rename();
              }}
            />
            {invalid && <p className="text-xs text-danger">{invalid}</p>}
            {error && <p className="text-xs text-danger">{error}</p>}
          </Modal.Body>
          <Modal.Footer className="flex justify-end gap-2">
            <Button variant="tertiary" onPress={onClose}>
              Cancel
            </Button>
            <Button variant="primary" isDisabled={!!invalid} onPress={() => void rename()}>
              Rename
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}

// The attach command is the one thing a user needs after spawning: show it, do not make them retype it.
export function CopyField({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Clipboard access can be denied; selecting the text still lets the user copy it by hand.
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
        setCopied(true);
      } catch {}
      area.remove();
    }
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="space-y-1">
      {label && <p className="text-[11px] font-medium uppercase tracking-wider text-muted">{label}</p>}
      <div className="flex items-center gap-2 rounded-lg bg-default px-2 py-1.5">
        <code className="min-w-0 flex-1 select-all break-all font-mono text-[11px]">{text}</code>
        <Button size="sm" variant="tertiary" onPress={() => void copy()} aria-label={`Copy ${text}`}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

export interface SpawnAgentOption {
  id: string;
  label: string;
}

export function SpawnDialog({
  open,
  groupLabel,
  options,
  onLoadOptions,
  onClose,
  onSpawn,
}: {
  open: boolean;
  groupLabel: string;
  options: { agents: SpawnAgentOption[]; cwd: string } | null;
  onLoadOptions: () => Promise<void>;
  onClose: () => void;
  onSpawn: (input: { agent: string; cwd: string; prompt?: string; name?: string }) => Promise<{ id: string; attach: string }>;
}) {
  const [agent, setAgent] = useState("");
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [spawned, setSpawned] = useState<{ id: string; attach: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSpawned(null);
    setPrompt("");
    setName("");
    setBusy(false);
    void onLoadOptions().catch((e: Error) => setError(e.message));
  }, [open]);

  useEffect(() => {
    if (!open || !options) return;
    setAgent((current) => current || options.agents[0]?.id || "");
    setCwd((current) => current || options.cwd || "");
  }, [open, options]);

  const nameInvalid = name.trim() !== "" && !GROUP_NAME_RE.test(name.trim());
  const ready = !!agent && !!cwd.trim() && !nameInvalid;

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await onSpawn({
        agent,
        cwd: cwd.trim(),
        ...(prompt.trim() ? { prompt } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      setSpawned(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Container>
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>Spawn an agent</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="space-y-3">
            {spawned ? (
              <div className="space-y-3">
                <p className="text-sm text-muted">
                  Spawned <span className="font-mono">{spawned.id}</span> into {groupLabel}. It joins the group when it
                  registers; attach to it in a terminal with:
                </p>
                <CopyField label="attach command" text={spawned.attach} />
              </div>
            ) : (
              <>
                <p className="text-sm text-muted">
                  Starts a detached tmux session in {groupLabel} and hands the new agent the group. The agent joins when
                  it registers.
                </p>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-muted">Agent</span>
                  <select
                    className="w-full rounded-lg bg-default px-2 py-1.5 text-sm"
                    value={agent}
                    onChange={(e) => setAgent(e.target.value)}
                  >
                    {(options?.agents ?? []).map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label === a.id ? a.id : `${a.label} (${a.id})`}
                      </option>
                    ))}
                    {!options?.agents.length && <option value="">no agents configured</option>}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-muted">Working directory</span>
                  <Input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="/home/you/project" />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-muted">First prompt (optional)</span>
                  <textarea
                    className="min-h-16 w-full resize-y rounded-lg bg-default px-2 py-1.5 text-sm"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Read AGENTS.md and wait for a brief."
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-muted">Name (optional)</span>
                  <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="reviewer" />
                  {nameInvalid && <p className="text-xs text-danger">1-32 printable characters.</p>}
                </label>
                {error && <p className="text-xs text-danger">{error}</p>}
              </>
            )}
          </Modal.Body>
          <Modal.Footer className="flex justify-end gap-2">
            {spawned ? (
              <Button variant="primary" onPress={onClose}>
                Done
              </Button>
            ) : (
              <>
                <Button variant="tertiary" onPress={onClose}>
                  Cancel
                </Button>
                <Button variant="primary" isDisabled={!ready || busy} onPress={() => void submit()}>
                  {busy ? "Spawning…" : "Spawn"}
                </Button>
              </>
            )}
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}

// Agents can be in several groups; this pulls one that is already running into the current group.
export function AddMemberDialog({
  open,
  groupLabel,
  candidates,
  onClose,
  onAdd,
}: {
  open: boolean;
  groupLabel: string;
  candidates: { id: string; name: string | null; kind: string; groups: string[]; groupNames: Record<string, string> }[];
  onClose: () => void;
  onAdd: (id: string) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setError(null);
      setBusy(null);
    }
  }, [open]);

  const add = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await onAdd(id);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Container>
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>Add an agent to {groupLabel}</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="space-y-2">
            <p className="text-sm text-muted">Any live agent can join several groups at once.</p>
            {candidates.length === 0 && <p className="text-sm text-muted">Every live agent is already in this group.</p>}
            {candidates.map((c) => (
              <Button
                key={c.id}
                variant="tertiary"
                className="w-full justify-start"
                isDisabled={busy !== null}
                onPress={() => void add(c.id)}
              >
                + {c.name || c.id} · {c.kind}
                {c.groups.length ? ` · in ${c.groups.map((g) => c.groupNames[g] || g).join(", ")}` : " · no group"}
              </Button>
            ))}
            {error && <p className="text-xs text-danger">{error}</p>}
          </Modal.Body>
          <Modal.Footer className="flex justify-end">
            <Button variant="tertiary" onPress={onClose}>
              Close
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}
