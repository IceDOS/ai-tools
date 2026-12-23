import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "@gravity-ui/icons";
import {
  AlertDialog,
  Button,
  Description,
  FieldError,
  Form,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  Modal,
  Select,
  Spinner,
  Tabs,
  Typography,
  TextArea,
  TextField,
} from "@heroui/react";

// 44px targets below the desktop breakpoint, comfortable ones above it (G7).
const TOUCH = "min-h-11 min-w-11 desk:min-h-8 desk:min-w-8";

// Dialogs opened from a controlled flag have no trigger of their own: remember what had focus when
// they opened and hand it back on close, so Esc and Cancel return the user where they were (G12).
// Focus events that land inside transient overlays must not become the "return" target.
const OVERLAY_SELECTOR = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[role="tooltip"]';
let lastOutsideFocus: HTMLElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target === document.body) return;
      if (target.closest(OVERLAY_SELECTOR)) return;
      lastOutsideFocus = target;
    },
    true,
  );
}

export function useReturnFocus(open: boolean, fallback?: React.RefObject<HTMLElement | null>) {
  const saved = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) {
      // By the time this effect runs the dialog may already hold focus, so read the element that
      // was focused before it opened (or the explicit trigger ref, which wins when present).
      const active = document.activeElement;
      const outside =
        active instanceof HTMLElement && active !== document.body && !active.closest(OVERLAY_SELECTOR)
          ? active
          : null;
      saved.current = fallback?.current ?? outside ?? lastOutsideFocus;
      return;
    }
    const target = saved.current ?? fallback?.current;
    saved.current = null;
    if (!target?.isConnected) return;
    const raf = requestAnimationFrame(() => {
      if (target.isConnected) target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, fallback]);
}

// A modal with a title and a footer; the body is the caller's form. Wide sheets get room to lay
// their content out in two panes once the viewport allows it.
function Sheet({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  footer: React.ReactNode;
  wide?: boolean;
}) {
  useReturnFocus(open);
  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Backdrop>
        <Modal.Container placement="center" scroll="inside">
          <Modal.Dialog
            className={`flex max-h-[calc(100dvh-2rem)] w-[min(calc(100vw-2rem),${wide ? "52rem" : "30rem"})] max-w-full flex-col`}
          >
            <Modal.CloseTrigger className="min-h-11 min-w-11 desk:min-h-7 desk:min-w-7" />
            <Modal.Header>
              <Modal.Heading>{title}</Modal.Heading>
              {description && (
                <Typography type="body-sm" color="muted" className="leading-5">
                  {description}
                </Typography>
              )}
            </Modal.Header>
            <Modal.Body className="min-h-0 flex-1 overflow-y-auto">{children}</Modal.Body>
            <Modal.Footer>{footer}</Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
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
  useReturnFocus(open);
  return (
    <AlertDialog isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <AlertDialog.Backdrop>
        <AlertDialog.Container placement="center">
          <AlertDialog.Dialog className="w-[min(calc(100vw-2rem),26rem)] max-w-full">
            <AlertDialog.CloseTrigger className="min-h-11 min-w-11 desk:min-h-7 desk:min-w-7" />
            <AlertDialog.Header>
              <AlertDialog.Icon status={danger ? "danger" : "warning"} />
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body>
              <Typography type="body-sm" color="muted" className="leading-5">
                {body}
              </Typography>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button variant="tertiary" className={TOUCH} onPress={onClose}>
                Cancel
              </Button>
              <Button variant={danger ? "danger" : "primary"} className={TOUCH} onPress={onConfirm}>
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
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
          <Button variant="tertiary" className={TOUCH} onPress={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="new-channel" isDisabled={!valid} className={TOUCH}>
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
        <Typography type="body-sm" color="muted" className="leading-5">
          Channel in group {group}. You join it automatically.
        </Typography>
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
          <Button variant="tertiary" className={TOUCH} onPress={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="new-group" isDisabled={!!invalid} className={TOUCH}>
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
        <Typography type="body-sm" color="muted" className="leading-5">
          A group you create stays here even when it is empty, so you can add an agent to it.
        </Typography>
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
          <Button variant="tertiary" className={TOUCH} onPress={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="rename-group" isDisabled={!!invalid} className={TOUCH}>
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
        <Typography type="body-xs" color="muted" className="leading-4">
          {label}
        </Typography>
      )}
      <div className="flex items-center gap-1 rounded-lg border border-separator bg-surface-secondary pl-3">
        <Typography type="body-sm" className="min-w-0 flex-1 select-all truncate font-mono" title={text}>
          {text}
        </Typography>
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          className="size-11 min-h-11 min-w-11 shrink-0 desk:size-8 desk:min-h-8 desk:min-w-8"
          onPress={() => void copy()}
          aria-label={copied ? "Copied" : `Copy ${label ?? text}`}
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      </div>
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
      wide
      title={`Add an agent to ${groupLabel}`}
      footer={
        tab === "existing" ? (
          <Button variant="tertiary" className={TOUCH} onPress={onClose}>
            Close
          </Button>
        ) : spawned ? (
          <Button variant="primary" className={TOUCH} onPress={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="tertiary" className={TOUCH} onPress={onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="spawn-agent" isDisabled={!ready || busy} className={TOUCH}>
              {busy ? "Spawning…" : "Spawn"}
            </Button>
          </>
        )
      }
    >
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) => setTab(key === "existing" ? "existing" : "new")}
        className="grid gap-4 tab:grid-cols-[10rem_minmax(0,1fr)] tab:items-start"
      >
        <Tabs.List
          aria-label="Add agent"
          className="flex gap-1 overflow-x-auto tab:col-start-1 tab:row-span-full tab:flex-col tab:overflow-visible"
        >
          <Tabs.Tab id="existing" className="min-h-11 tab:justify-start desk:min-h-8">
            Existing
          </Tabs.Tab>
          <Tabs.Tab id="new" className="min-h-11 tab:justify-start desk:min-h-8">
            New
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel id="existing" className="space-y-3 tab:col-start-2">
          <Typography className="block leading-5" type="body-sm" color="muted">
            Any live agent can join several groups at once.
          </Typography>
          {candidates.length === 0 ? (
            <Typography className="block leading-5" type="body-sm" color="muted">
              Every live agent is already in this group.
            </Typography>
          ) : (
            <ListBox
              aria-label={`Agents that can join ${groupLabel}`}
              className="gap-0.5"
              onAction={(key) => void add(String(key))}
            >
              {candidates.map((c) => (
                <ListBoxItem key={c.id} id={c.id} textValue={c.name || c.id} className="min-h-11 desk:min-h-8">
                  <Typography className="min-w-0 flex-1 truncate leading-5" type="body-sm">
                    + {c.name || c.id} · {c.kind}
                    {c.groups.length ? ` · in ${c.groups.map((g) => c.groupNames[g] || g).join(", ")}` : " · no group"}
                  </Typography>
                  {adding === c.id && <Spinner size="sm" aria-label="Adding" />}
                </ListBoxItem>
              ))}
            </ListBox>
          )}
          {addError && (
            <Typography type="body-xs" className="leading-4 text-danger">
              {addError}
            </Typography>
          )}
        </Tabs.Panel>
        <Tabs.Panel id="new" className="space-y-3 tab:col-start-2">
          {spawned ? (
            <div className="space-y-3">
              <Typography type="body-sm" color="muted" className="leading-5">
                Spawned <span className="font-mono">{spawned.id}</span> into {groupLabel}. It joins the group when it
                registers; attach to it in a terminal with:
              </Typography>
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
              <Typography type="body-sm" color="muted" className="leading-5">
                Starts a detached tmux session in {groupLabel} and hands the new agent the group. The agent joins when it
                registers.
              </Typography>
              <Select
                aria-label="Agent"
                className="w-full"
                placeholder="no agents configured"
                selectedKey={agent || null}
                onSelectionChange={(key) => setAgent(key === null ? "" : String(key))}
                isDisabled={!options?.agents.length}
              >
                <Select.Trigger className="min-h-11 desk:min-h-9">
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
                <Typography type="body-xs" className="leading-4 text-danger">
                  {error}
                </Typography>
              )}
            </Form>
          )}
        </Tabs.Panel>
      </Tabs>
    </Sheet>
  );
}
