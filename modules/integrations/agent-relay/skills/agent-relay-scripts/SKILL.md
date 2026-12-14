---
name: agent-relay-scripts
description: Push notifications, command results, or blocking questions into an agent's relay inbox from scripts, timers, cron jobs, and background tasks.
---

# agent-relay-scripts

The `icedos ai relay` command pushes messages into an agent's relay inbox without manual linking.

The agent sees a script message as `[relay from script "name" ... , msg <short> <hh:mm:ss>]`. When the script runs under an agent session, the header adds `on behalf of <kind> <id>`: the message counts as that agent's own, the agent answers there with `relay_send` (optionally `in_reply_to`, `supersedes` or `cancels` with the short id) and can check `relay_status` for delivery.

`send --expects-reply` marks a message the receiver owes an answer to, but the debt only exists when the script has an answer address: `ask`, or a `send` running under an agent session. A standalone `send` cannot be answered, so it owes nothing. The debt stays in the receiver's `owed replies` block in `relay_status` until the session replies naming the message or dismisses it. `ask` sets the flag itself.

## Security model

The relay directory (`$XDG_RUNTIME_DIR/agent-relay`) uses permissions `0700`. Only processes running as the same Unix user can access or write to it. Scripts skip group linking because file system permissions isolate user sessions.

## Target resolution

Commands resolve their target agent using this priority order:
1. `--to <id|prefix|name>`: matches live agent sessions.
2. `AGENT_RELAY_TARGET` environment variable.
3. Process ancestor walk: finds the enclosing agent session that launched the script.

A script targets one live agent session. `#channel`, a comma-separated list and `human` are targets for an agent's `relay_send`, not for `send`, `ask` or `run`.

## Sends the relay refuses

A script speaking for an agent spends that agent's per-pair budget. After `hopLimit` messages not yet delivered to one session (default 10, `~/.config/agent-relay/config.json`), `send` and `ask` print `message withheld: N messages to you not yet delivered. Ask the user before continuing` and exit 1, while `run` writes the same message, prefixed `agent-relay: `, to stderr and keeps the command's exit code. The agent gets a notice carrying the text's preview and size instead, and `relay_status` lists the send as withheld. The counter resets when the agent takes delivery, so retrying in a loop does not help: wait for the agent instead.

A send that acts for its parent agent (`on behalf of <kind> <id>`) is also refused while the user has paused that agent, or while it is banned from its group: `this session is paused` or `you are banned from group <gid>`.

## Patterns

### Notify on long builds

Wrap long builds or tasks with `run`. The CLI runs the command, prints output in real time, and sends a summary with the exit status and output tail to the agent:

```bash
icedos ai relay run -- nix build .#package
```

Specify a custom line count for the output tail:

```bash
icedos ai relay run --tail 50 -- cargo test
```

### File watcher loop

Notify the agent on file modifications:

```bash
inotifywait -m -e close_write src/ | while read -r dir event file; do
  icedos ai relay send "file modified: $dir$file"
done
```

### Detached background job

Capture the agent ID before detaching, then pass it to the detached process:

```bash
ID=$(icedos ai relay id)
setsid nohup ./long-job.sh "$ID" &
```

Inside `long-job.sh`:

```bash
TARGET="$1"
icedos ai relay send --to "$TARGET" "background job finished"
```

### Timers and cron jobs

Target a specific agent by ID from cron or systemd user timers:

```bash
icedos ai relay send --to 3f2a9 "timer: backup completed"
```

### Blocking question (ask)

Pause a script until the agent replies via `relay_send`:

```bash
REPLY=$(icedos ai relay ask --timeout 60 "Run migrations now? (yes/no)")
if [ "$REPLY" = "yes" ]; then
  ./migrate.sh
fi
```
