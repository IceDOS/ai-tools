import { useEffect, useState } from "react";
import {
  AlertDialog,
  Button,
  Description,
  FieldError,
  Form,
  Input,
  InputGroup,
  Label,
  ListBox,
  ListBoxItem,
  Modal,
  Select,
  Spinner,
  Tabs,
  Text,
  TextArea,
  TextField,
} from "@heroui/react";

// A modal with a title and a footer; the body is the caller's form.
function Sheet({
  open,
  onClose,
  title,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  footer: React.ReactNode;
}) {
  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Container>
        <Modal.Dialog>
          <Modal.Header>
            <Modal.Heading>{title}</Modal.Heading>
          </Modal.Header>
          <Modal.Body>{children}</Modal.Body>
          <Modal.Footer>{footer}</Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}

// One labelled text field: the description doubles as the hint, the field error takes over when invalid.
function Field({
  label,
  value,
  onChange,
  placeholder,
  description,
  error,
  autoFocus,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  description?: string;
  error?: string | null;
  autoFocus?: boolean;
}) {
  return (
    <TextField value={value} onChange={onChange} isInvalid={!!error} className="w-full">
      <Label>{label}</Label>
      <Input placeholder={placeholder} autoFocus={autoFocus} />
      {error ? <FieldError>{error}</FieldError> : description ? <Description>{description}</Description> : null}
    </TextField>
  );
}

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
    <AlertDialog isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <AlertDialog.Container placement="center">
        <AlertDialog.Dialog>
          <AlertDialog.Header>
            <AlertDialog.Icon status={danger ? "danger" : "warning"} />
            <AlertDialog.Heading>{title}</AlertDialog.Heading>
          </AlertDialog.Header>
          <AlertDialog.Body>
            <Text size="sm" variant="muted">
              {body}
            </Text>
          </AlertDialog.Body>
          <AlertDialog.Footer>
            <Button variant="tertiary" onPress={onClose}>
              Cancel
            </Button>
            <Button variant={danger ? "danger" : "primary"} onPress={onConfirm}>
              {confirmLabel}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog>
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
  const hint = "Lowercase letters, digits and dashes, up to 32 characters.";

  useEffect(() => {
    if (!open) return;
    setName("");
    setError(null);
  }, [open]);

  const create = async () => {
    if (!valid) return;
    try {
      await onCreate(name);
      setName("");
      setError(null);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="New channel"
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="new-channel" isDisabled={!valid}>
            Create
          </Button>
        </>
      }
    >
      <Form
        id="new-channel"
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Text size="sm" variant="muted">
          Channel in group {group}. You join it automatically.
        </Text>
        <Field
          label="Name"
          value={name}
          onChange={setName}
          placeholder="design-review"
          description={hint}
          error={!valid && name.length > 0 ? hint : error}
          autoFocus
        />
      </Form>
    </Sheet>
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
    if (!open) return;
    setName("");
    setError(null);
  }, [open]);

  const create = async () => {
    if (invalid) return;
    try {
      await onCreate(name.trim() || undefined);
      setName("");
      setError(null);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="New group"
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="new-group" isDisabled={!!invalid}>
            Create group
          </Button>
        </>
      }
    >
      <Form
        id="new-group"
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Text size="sm" variant="muted">
          A group you create stays here even when it is empty, so you can add an agent to it.
        </Text>
        <Field
          label="Name"
          value={name}
          onChange={setName}
          placeholder="design-review"
          description="Optional."
          error={invalid ?? error}
          autoFocus
        />
      </Form>
    </Sheet>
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
    if (!open) return;
    setName(current);
    setError(null);
  }, [open, current]);

  const rename = async () => {
    if (invalid) return;
    try {
      await onRename(name.trim());
      setError(null);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Rename group"
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="rename-group" isDisabled={!!invalid}>
            Rename
          </Button>
        </>
      }
    >
      <Form
        id="rename-group"
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void rename();
        }}
      >
        <Field label="Name" value={name} onChange={setName} placeholder="design-review" error={invalid ?? error} autoFocus />
      </Form>
    </Sheet>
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
      {label && (
        <Text size="xs" variant="muted">
          {label}
        </Text>
      )}
      <InputGroup className="w-full">
        <InputGroup.Input value={text} readOnly aria-label={label ?? "text to copy"} className="truncate font-mono" />
        <InputGroup.Suffix>
          <Button size="sm" variant="secondary" onPress={() => void copy()} aria-label={`Copy ${text}`}>
            {copied ? "Copied" : "Copy"}
          </Button>
        </InputGroup.Suffix>
      </InputGroup>
    </div>
  );
}

export interface SpawnAgentOption {
  id: string;
  label: string;
}

interface AddCandidate {
  id: string;
  name: string | null;
  kind: string;
  groups: string[];
  groupNames: Record<string, string>;
}

// One dialog for the two ways an agent joins a group: pull in one that is already live, or spawn a new one.
export function AddAgentDialog({
  open,
  groupLabel,
  candidates,
  options,
  onLoadOptions,
  onAdd,
  onSpawn,
  onClose,
}: {
  open: boolean;
  groupLabel: string;
  candidates: AddCandidate[];
  options: { agents: SpawnAgentOption[]; cwd: string } | null;
  onLoadOptions: () => Promise<void>;
  onAdd: (id: string) => Promise<void>;
  onSpawn: (input: { agent: string; cwd: string; prompt?: string; name?: string }) => Promise<{ id: string; attach: string }>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"existing" | "new">("existing");
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [agent, setAgent] = useState("");
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [spawned, setSpawned] = useState<{ id: string; attach: string } | null>(null);
  // Opening picks the tab with something to show, resets both forms and asks the server which agents and directory it would use.
  useEffect(() => {
    if (!open) return;
    setTab(candidates.length > 0 ? "existing" : "new");
    setAddError(null);
    setAdding(null);
    setError(null);
    setSpawned(null);
    setPrompt("");
    setName("");
    setBusy(false);
    setAgent("");
    setCwd("");
    void onLoadOptions().catch((e: Error) => setError(e.message));
  }, [open]);

  useEffect(() => {
    if (!open || !options) return;
    setAgent((current) => current || options.agents[0]?.id || "");
    setCwd((current) => current || options.cwd || "");
  }, [open, options]);

  const add = async (id: string) => {
    setAdding(id);
    setAddError(null);
    try {
      await onAdd(id);
      onClose();
    } catch (e) {
      setAddError((e as Error).message);
    } finally {
      setAdding(null);
    }
  };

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
    <Sheet
      open={open}
      onClose={onClose}
      title={`Add an agent to ${groupLabel}`}
      footer={
        tab === "existing" ? (
          <Button variant="tertiary" onPress={onClose}>
            Close
          </Button>
        ) : spawned ? (
          <Button variant="primary" onPress={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="tertiary" onPress={onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="spawn-agent" isDisabled={!ready || busy}>
              {busy ? "Spawning…" : "Spawn"}
            </Button>
          </>
        )
      }
    >
      <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(key === "existing" ? "existing" : "new")}>
        <Tabs.List aria-label="Add agent">
          <Tabs.Tab id="existing">Existing</Tabs.Tab>
          <Tabs.Tab id="new">New</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel id="existing" className="space-y-3">
          <Text size="sm" variant="muted" className="block">
            Any live agent can join several groups at once.
          </Text>
          {candidates.length === 0 ? (
            <Text size="sm" variant="muted" className="block">
              Every live agent is already in this group.
            </Text>
          ) : (
            <ListBox
              aria-label={`Agents that can join ${groupLabel}`}
              className="gap-0.5"
              onAction={(key) => void add(String(key))}
            >
              {candidates.map((c) => (
                <ListBoxItem key={c.id} id={c.id} textValue={c.name || c.id}>
                  <Text size="sm" className="min-w-0 flex-1 truncate">
                    + {c.name || c.id} · {c.kind}
                    {c.groups.length ? ` · in ${c.groups.map((g) => c.groupNames[g] || g).join(", ")}` : " · no group"}
                  </Text>
                  {adding === c.id && <Spinner size="sm" aria-label="Adding" />}
                </ListBoxItem>
              ))}
            </ListBox>
          )}
          {addError && (
            <Text size="xs" variant="danger">
              {addError}
            </Text>
          )}
        </Tabs.Panel>
        <Tabs.Panel id="new" className="space-y-3">
          {spawned ? (
            <div className="space-y-3">
              <Text size="sm" variant="muted">
                Spawned <span className="font-mono">{spawned.id}</span> into {groupLabel}. It joins the group when it
                registers; attach to it in a terminal with:
              </Text>
              <CopyField label="attach command" text={spawned.attach} />
            </div>
          ) : (
            <Form
              id="spawn-agent"
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <Text size="sm" variant="muted">
                Starts a detached tmux session in {groupLabel} and hands the new agent the group. The agent joins when it
                registers.
              </Text>
              <Select
                aria-label="Agent"
                className="w-full"
                placeholder="no agents configured"
                selectedKey={agent || null}
                onSelectionChange={(key) => setAgent(key === null ? "" : String(key))}
                isDisabled={!options?.agents.length}
              >
                <Select.Trigger>
                  <Select.Value />
                  <Select.Indicator />
                </Select.Trigger>
                <Select.Popover>
                  <ListBox>
                    {(options?.agents ?? []).map((a) => (
                      <ListBoxItem key={a.id} id={a.id} textValue={a.label === a.id ? a.id : `${a.label} (${a.id})`}>
                        {a.label === a.id ? a.id : `${a.label} (${a.id})`}
                      </ListBoxItem>
                    ))}
                  </ListBox>
                </Select.Popover>
              </Select>
              <Field label="Working directory" value={cwd} onChange={setCwd} placeholder="/home/you/project" />
              <TextField value={prompt} onChange={setPrompt} className="w-full">
                <Label>First prompt</Label>
                <TextArea rows={3} placeholder="Read AGENTS.md and wait for a brief." />
                <Description>Optional.</Description>
              </TextField>
              <Field label="Name" value={name} onChange={setName} placeholder="reviewer" description="Optional." error={nameInvalid ? "1-32 printable characters." : null} />
              {error && (
                <Text size="xs" variant="danger">
                  {error}
                </Text>
              )}
            </Form>
          )}
        </Tabs.Panel>
      </Tabs>
    </Sheet>
  );
}
