import { useEffect, useState } from "react";
import {
  Button,
  Description,
  Label,
  ListBox,
  ListBoxItem,
  Modal,
  Radio,
  RadioGroup,
  Select,
  Separator,
  Switch,
  Typography,
} from "@heroui/react";
import type { NotifyMode, NotifyTrigger, ServerInfo, ThemeMode, WebConfig } from "../api";
import { clearMuted, formatRemaining, resolveNotify, type Prefs } from "../lib";
import type { NotificationPermissionState } from "../notify";
import { useReturnFocus } from "./dialogs";

// Optional labels for muted ids. Layout can build these from the groups payload in S5.
export interface SettingsName {
  label: string;
  group?: string | null;
}
export interface SettingsNameLookup {
  // agent id -> agent name + its group name
  agent: (id: string) => SettingsName | null | undefined;
  // view key (gid#channel or gid:id-id) -> channel/thread name + group name
  view: (key: string) => SettingsName | null | undefined;
}

export interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
  prefs: Prefs;
  config: WebConfig;
  onChange: (patch: Partial<Prefs>) => void;
  onReset: () => void;
  theme: ThemeMode;
  stylix: boolean;
  server: ServerInfo;
  connected: boolean;
  notifyPermission: NotificationPermissionState;
  onRequestNotifications: () => void;
  onLogout: () => void;
  nameLookup: SettingsNameLookup;
}

// 44px targets below the desktop breakpoint, comfortable ones above it (G7).
const TOUCH = "min-h-11 min-w-11 desk:min-h-8 desk:min-w-8";

const MODES: { id: NotifyMode; label: string; hint: string }[] = [
  { id: "system", label: "System notification", hint: "A desktop notification per view" },
  { id: "sound", label: "Sound", hint: "A short tone, no popup" },
  { id: "both", label: "System and sound", hint: "Popup and tone" },
  { id: "none", label: "Nothing", hint: "Badges only" },
];

const TRIGGERS: { id: NotifyTrigger; label: string; hint: string }[] = [
  { id: "any", label: "Any message", hint: "Every message in a view you are not reading" },
  { id: "direct", label: "Direct only", hint: "Messages addressed to you" },
];

const THEMES: { id: ThemeMode; label: string; hint: string }[] = [
  { id: "system", label: "System", hint: "Follow the desktop palette" },
  { id: "dark", label: "Dark", hint: "Built-in dark palette" },
  { id: "light", label: "Light", hint: "Built-in light palette" },
];

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <Typography className="block leading-4" type="body-xs" color="muted">
        {title}
      </Typography>
      {children}
    </section>
  );
}

function MutedRows({
  map,
  now,
  onUnmute,
  lookup,
  fallback,
}: {
  map: Record<string, number | null>;
  now: number;
  onUnmute: (key: string) => void;
  lookup: (key: string) => SettingsName | null | undefined;
  fallback: (key: string) => SettingsName;
}) {
  const entries = Object.entries(map);
  if (!entries.length) {
    return (
      <Typography className="block leading-5" type="body-sm" color="muted">
        Nothing muted.
      </Typography>
    );
  }
  return (
    <ul className="space-y-1">
      {entries.map(([key, until]) => {
        const found = lookup(key);
        const shown = found ?? fallback(key);
        return (
          <li key={key} className="flex min-h-11 items-center gap-2">
            <div className="min-w-0 flex-1">
              <Typography
                className="block truncate leading-4"
                title={key}
                aria-label={`${shown.label} (${key})`}
                type="body-xs"
              >
                {shown.label}
              </Typography>
              {shown.group && (
                <Typography className="block truncate leading-4" color="muted" type="body-xs">
                  {shown.group}
                </Typography>
              )}
            </div>
            <Typography className="shrink-0 leading-4" type="body-xs" color="muted">
              {formatRemaining(until, now)}
            </Typography>
            <Button
              size="sm"
              variant="secondary"
              className={`${TOUCH} shrink-0`}
              aria-label={`Unmute ${shown.label}${shown.group ? ` (${shown.group})` : ""} [${key}]`}
              onPress={() => onUnmute(key)}
            >
              Unmute
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

// Without a lookup, a view key still names its channel or thread; the group id stays muted below.
function viewFallback(key: string): SettingsName {
  const hash = key.indexOf("#");
  if (hash >= 0) return { label: `#${key.slice(hash + 1)}`, group: key.slice(0, hash) };
  const colon = key.indexOf(":");
  if (colon >= 0) return { label: key.slice(colon + 1).split("-").join(" ↔ "), group: key.slice(0, colon) };
  return { label: key };
}

function agentFallback(key: string): SettingsName {
  return { label: key };
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <Typography className="w-20 shrink-0 leading-4" type="body-xs" color="muted">
        {label}
      </Typography>
      <Typography className="min-w-0 flex-1 truncate leading-4" type="body-xs">
        {children}
      </Typography>
    </div>
  );
}

// Settings as a two-pane modal: preferences on the left, mute lists and the server on the right.
function SettingsDialog({
  open,
  onClose,
  prefs,
  config,
  onChange,
  onReset,
  theme,
  stylix,
  server,
  connected,
  notifyPermission,
  onRequestNotifications,
  onLogout,
  nameLookup,
}: SettingsDialogProps) {
  useReturnFocus(open);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open]);

  const notify = resolveNotify(prefs, config);
  const mutedViews = Object.keys(prefs.mutedViews).length;
  const mutedAgents = Object.keys(prefs.mutedAgents).length;

  return (
    <Modal isOpen={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Backdrop>
        <Modal.Container placement="center" scroll="inside">
          <Modal.Dialog className="flex max-h-[calc(100dvh-2rem)] w-[min(calc(100vw-2rem),48rem)] max-w-full flex-col">
            <Modal.CloseTrigger className="min-h-11 min-w-11 desk:min-h-7 desk:min-w-7" />
            <Modal.Header>
              <Modal.Heading>Settings</Modal.Heading>
              <Typography type="body-sm" color="muted" className="leading-5">
                Stored in this browser; the server supplies the defaults.
              </Typography>
            </Modal.Header>
            <Modal.Body className="min-h-0 flex-1 overflow-y-auto">
              <div className="grid grid-cols-1 gap-5 tab:grid-cols-2 tab:items-start">
                <div className="space-y-5">
                  <Section title="Appearance">
                    <RadioGroup
                      aria-label="Theme"
                      value={theme}
                      onChange={(value) => onChange({ themeMode: value as ThemeMode })}
                      className="gap-0.5"
                    >
                      {THEMES.map((t) => (
                        <Radio key={t.id} value={t.id} className="min-h-11 desk:min-h-8">
                          <Radio.Content>
                            <Radio.Control>
                              <Radio.Indicator />
                            </Radio.Control>
                            <span className="leading-5">{t.label}</span>
                          </Radio.Content>
                          <Description>{t.hint}</Description>
                        </Radio>
                      ))}
                    </RadioGroup>
                    <Typography className="block leading-4" type="body-xs" color="muted">
                      {theme === "system"
                        ? stylix
                          ? "Following the desktop palette (stylix)."
                          : "Following the desktop light/dark preference."
                        : `Forced ${theme}, ignoring the desktop palette.`}
                    </Typography>
                  </Section>

                  <Separator />

                  <Section title="Notifications">
                    <Switch
                      isSelected={!notify.muted}
                      onChange={(on) => onChange({ muted: !on })}
                      className="flex min-h-11 w-full flex-col justify-center gap-0.5"
                    >
                      <Switch.Content className="flex w-full flex-row items-start justify-between gap-3">
                        <Label className="order-1 min-w-0 flex-1 leading-5">
                          {notify.muted ? "Muted everywhere" : "Notifications on"}
                        </Label>
                        <Switch.Control className="order-2 mt-0.5 shrink-0">
                          <Switch.Thumb />
                        </Switch.Control>
                      </Switch.Content>
                      <Description className="pl-0">
                        {notify.muted ? "Badges still update; nothing pops or beeps." : "Delivery is set below."}
                      </Description>
                    </Switch>

                    <div className="flex flex-wrap items-center gap-2">
                      {notifyPermission === "default" ? (
                        <>
                          <Button
                            variant="secondary"
                            className={TOUCH}
                            onPress={onRequestNotifications}
                            isDisabled={notify.muted}
                          >
                            Allow notifications
                          </Button>
                          <Typography className="leading-4" type="body-xs" color="muted">
                            The browser asks once.
                          </Typography>
                        </>
                      ) : (
                        <Typography className="leading-4" type="body-xs" color="muted">
                          {notifyPermission === "granted"
                            ? "The browser allows notifications."
                            : notifyPermission === "denied"
                              ? "Blocked in the browser; allow them in site settings."
                              : "This browser cannot show notifications."}
                        </Typography>
                      )}
                    </div>

                    <div className="space-y-1">
                      <Typography className="block leading-4" type="body-xs">
                        Delivery
                      </Typography>
                      <Select
                        aria-label="Delivery"
                        className="w-full"
                        selectedKey={notify.mode}
                        onSelectionChange={(key) => key !== null && onChange({ notifyMode: String(key) as NotifyMode })}
                      >
                        <Select.Trigger className="min-h-11 desk:min-h-9">
                          <span className="sr-only">Delivery: </span>
                          <Select.Value />
                          <Select.Indicator />
                        </Select.Trigger>
                        <Select.Popover>
                          <ListBox>
                            {MODES.map((m) => (
                              <ListBoxItem key={m.id} id={m.id} textValue={m.label} className="min-h-11 desk:min-h-8">
                                {m.label}
                                <span className="block text-muted text-xs">{m.hint}</span>
                              </ListBoxItem>
                            ))}
                          </ListBox>
                        </Select.Popover>
                      </Select>
                    </div>

                    <div className="space-y-1">
                      <Typography className="block leading-4" type="body-xs">
                        When
                      </Typography>
                      <Select
                        aria-label="Notification trigger"
                        className="w-full"
                        selectedKey={notify.trigger}
                        onSelectionChange={(key) =>
                          key !== null && onChange({ notifyTrigger: String(key) as NotifyTrigger })
                        }
                      >
                        <Select.Trigger className="min-h-11 desk:min-h-9">
                          <Select.Value />
                          <Select.Indicator />
                        </Select.Trigger>
                        <Select.Popover>
                          <ListBox>
                            {TRIGGERS.map((t) => (
                              <ListBoxItem key={t.id} id={t.id} textValue={t.label} className="min-h-11 desk:min-h-8">
                                {t.label}
                                <span className="block text-muted text-xs">{t.hint}</span>
                              </ListBoxItem>
                            ))}
                          </ListBox>
                        </Select.Popover>
                      </Select>
                    </div>
                  </Section>
                </div>

                <div className="space-y-5">
                  <Section title={`Muted views (${mutedViews})`}>
                    <MutedRows
                      map={prefs.mutedViews}
                      now={now}
                      lookup={nameLookup.view}
                      fallback={viewFallback}
                      onUnmute={(key) => onChange({ mutedViews: clearMuted(prefs.mutedViews, key) })}
                    />
                  </Section>

                  <Separator />

                  <Section title={`Muted agents (${mutedAgents})`}>
                    <MutedRows
                      map={prefs.mutedAgents}
                      now={now}
                      lookup={nameLookup.agent}
                      fallback={agentFallback}
                      onUnmute={(key) => onChange({ mutedAgents: clearMuted(prefs.mutedAgents, key) })}
                    />
                  </Section>

                  <Separator />

                  <Section title="Server">
                    <div className="space-y-1">
                      <Row label="Status">{connected ? "connected" : "reconnecting"}</Row>
                      <Row label="Port">{server.port}</Row>
                      <Row label="PID">{server.pid}</Row>
                      {server.dist && <Row label="Build">{server.dist}</Row>}
                      <Row label="Started">{server.startedAt}</Row>
                    </div>
                    <Button variant="secondary" className={TOUCH} onPress={onLogout}>
                      Log out
                    </Button>
                  </Section>
                </div>
              </div>
            </Modal.Body>
            <Modal.Footer className="flex-wrap">
              <Button variant="tertiary" className={TOUCH} onPress={onReset}>
                Reset settings
              </Button>
              <Button variant="primary" className={`${TOUCH} ml-auto`} onPress={onClose}>
                Done
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

export default SettingsDialog;
