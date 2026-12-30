"""Command-line interface: watch (default), status, statusline, poll, contrib."""
import argparse
import dataclasses
import json as _json
import math
import os
import re
import shutil
import subprocess
import sys
import time

from . import __version__, accounts, config, poller, rates, relay, sources, speed, store
from .rates import compute, to_ms


def _now_ms() -> int:
    return int(time.time() * 1000)


# ---------- formatting helpers ----------
def _color_on() -> bool:
    return sys.stdout.isatty() and not os.environ.get("NO_COLOR")


def _c(code: str, s: str, on: bool | None = None) -> str:
    if on is None:
        on = _color_on()
    return f"\033[{code}m{s}\033[0m" if on else s


def _util_code(u: float) -> str:
    return "32" if u < 50 else ("33" if u < 80 else "31")


def fmt_dur(ms) -> str:
    if ms is None:
        return "—"
    s = max(0, int(ms // 1000))
    d, s = divmod(s, 86400)
    h, s = divmod(s, 3600)
    m, s = divmod(s, 60)
    # A zero second unit is dropped: 5d, not 5d0h.
    if d:
        return f"{d}d{h}h" if h else f"{d}d"
    if h:
        return f"{h}h{m}m" if m else f"{h}h"
    if m:
        return f"{m}m"
    return f"{s}s"


def runway_ms(r) -> float | None:
    """Countdown to the cap in ms, or None when there is none worth printing.

    A window already at 100% has a runway of zero, and "ends 0s" says nothing.
    """
    if not r.will_exhaust_before_reset or not r.runway_min:
        return None
    ms = r.runway_min * 60_000
    return ms if ms >= 1000 else None


def _runway_code(r, now_ms: int | None = None) -> str:
    if now_ms is None:
        now_ms = _now_ms()
    ms = runway_ms(r)
    if ms is None or not getattr(r, "reset_ts", None):
        return "31"
    until_reset_ms = r.reset_ts - now_ms
    if until_reset_ms <= 0:
        return "31"
    lost = max(0.0, min(100.0, 100 * (1 - ms / until_reset_ms)))
    return _util_code(lost)


def fmt_num(v: float) -> str:
    """One decimal, dropped when .0. Truncated so 99.96 never reads as 100."""
    t = math.floor(v * 10 + 1e-9) / 10
    return f"{t:.0f}" if t == int(t) else f"{t:.1f}"


def bar(util: float, width: int = 16) -> str:
    filled = max(0, min(width, round(util / 100 * width)))
    return "█" * filled + "░" * (width - filled)


# Column labels of the metric strip under each window's bar. The reset countdown
# sits on the group heading instead, see group_by_reset().
METRIC_LABELS = ("%/min", "%/hr", "%/8h", "%/day", "ends in")

# resets_at jitters between polls, so resets this close count as the same one.
RESET_GROUP_MS = 60_000


def _col_width() -> int:
    """Width of one metric column; the bar spans all of them.

    get_terminal_size already falls back to the size we pass when there is no
    terminal, so no error handling of our own is needed.
    """
    cols = shutil.get_terminal_size((96, 24)).columns
    return max(10, min(cols, 108) // len(METRIC_LABELS))


def collect(con, now_ms: int, lookback: int = 60, providers=None, tags=None):
    """The windows and rates every surface shows (terminal, widget, status line, alerts).

    Claude's default windows come first, then Claude accounts, then each other provider's;
    `providers` limits the list and `tags` keeps one account per provider."""
    def keep(w):
        p = config.provider_of(w)
        if providers and p not in providers:
            return False
        return tags is None or config.split_account(w)[1] == tags.get(p, "default")

    present = [w for w in store.windows_present(con) if config.is_known_window(w) and keep(w)]
    order = [w for w in config.WINDOW_ORDER if w in present]
    scoped = sorted(
        (w for w in present if w.startswith(config.WEEKLY_SCOPED_PREFIX)),
        key=lambda w: config.window_display_name(w),
    )

    def claude_rank(w):
        base = config.split_account(w)[0]
        idx = config.WINDOW_ORDER.index(base) if base in config.WINDOW_ORDER else len(config.WINDOW_ORDER)
        return (config.split_account(w)[1], idx, config.window_display_name(base))

    claude_accounts = sorted(
        (w for w in present if config.provider_of(w) == "claude" and config.split_account(w)[1] != "default"),
        key=claude_rank,
    )
    others = sorted(
        (w for w in present if config.provider_of(w) != "claude"),
        key=lambda w: (
            list(config.PROVIDERS).index(config.provider_of(w)),
            config.split_account(w)[1] != "default",
            config.split_account(w)[1],
            config.provider_window_rank(w),
            w,
        ),
    )
    present_order = order + scoped + claude_accounts + others
    out, rows_of = [], {}
    for w in store.prune_retired(con, present_order, now_ms):
        period = config.period_of(w)
        history = config.MONTH_HISTORY_MS if period == "month" else config.HISTORY_MS
        rows_of[w] = store.samples_for(con, w, since_ts=now_ms - history)
        r = compute(w, rows_of[w], now_ms, lookback_min=lookback)
        if r and period:
            r = rates.paced(r, rows_of[w], now_ms, period)
        if r:
            out.append(r)
    return _link_weekly(out, rows_of)


def _link_weekly(rlist, rows_of):
    """Tag each weekly window with how much of its 5h window 1% of it costs."""
    by = {r.window: i for i, r in enumerate(rlist)}
    for short in rlist:
        # Reset with no sample since and stale: the provider stopped reporting this window.
        if short.reset_ts is None and short.stale:
            continue
        for key in config.weekly_of(short.window):
            if key not in by:
                continue
            if rlist[by[key]].reset_ts is not None and (ratio := rates.exchange(rows_of[short.window], rows_of[key])):
                rlist[by[key]] = dataclasses.replace(rlist[by[key]], exchange=ratio)
            break
    return rlist


def shown(rlist):
    """Windows the views print: 0% ones are hidden. Alerts still get the full list."""
    return [r for r in rlist if fmt_num(r.util) != "0"]


def group_by_reset(rlist):
    """Runs of adjacent windows sharing a reset, as [(reset_ts, [Rate, ...]), ...]."""
    groups = []
    for r in rlist:
        last = groups[-1][0] if groups else None
        if r.reset_ts and last and abs(r.reset_ts - last) <= RESET_GROUP_MS:
            groups[-1][1].append(r)
        else:
            groups.append((r.reset_ts, [r]))
    return groups


def _reset_word(rates) -> str:
    """Verb agrees with the group: "5h resets in", "wk · Fab reset in"."""
    return "resets in" if len(rates) == 1 else "reset in"


# ---------- renderers ----------
def _metric_values(r, now_ms: int):
    # Runway past the reset never happens, so only a projected cap is shown.
    ms = runway_ms(r)
    runway = "⚠ " + fmt_dur(ms) if ms is not None else "—"
    return (
        f"{r.per_min:.2f}".rstrip("0").rstrip("."),
        fmt_num(r.per_hour),
        fmt_num(r.per_8h),
        fmt_num(r.per_day),
        runway,
    )


def _mark(r, marks) -> str:
    key = accounts.agent_account(r.window)
    return (marks or {}).get(key, "") if key else ""


def render_section(r, now_ms: int, col: int, mark: str = "") -> str:
    """One window as a block: heading + used%, full-width bar, metric strip.

    Mirrors the Plasma widget's popup (plasmoid/contents/ui/main.qml).
    """
    code = _util_code(r.util)
    width = col * len(METRIC_LABELS)

    name = config.label(r.window) + (f" {mark}" if mark else "") + (" ·stale" if r.stale else "")
    used = f"{fmt_num(r.util)}%"
    warn = "⚠ hits cap before reset" if r.will_exhaust_before_reset else ""
    # pad on the plain text, colour afterwards, so the escapes never shift columns
    right = f"{warn}  {used}" if warn else used
    gap = " " * max(1, width - len(name) - len(right))
    head = _c("1", name) + gap + (_c("31;1", warn) + "  " if warn else "") + _c(f"{code};1", used)

    labels = "".join(label.center(col) for label in METRIC_LABELS)
    cells = [v.center(col) for v in _metric_values(r, now_ms)]
    if runway_ms(r) is not None:
        cells[4] = _c(_runway_code(r, now_ms), cells[4])

    # blank line under the bar, mirroring the widget's spacing
    return "\n".join([head, _c(code, bar(r.util, width)), "", _c("2", labels), "".join(cells)])


def render_table(rlist, now_ms: int, marks=None) -> str:
    rlist = shown(rlist)
    if not rlist:
        return "no usage yet. Run Claude Code, or check `systemctl --user status alimit.timer`."
    col = _col_width()
    width = col * len(METRIC_LABELS)
    blocks = []
    for reset_ts, rates in group_by_reset(rlist):
        title = f"{_reset_word(rates)} {fmt_dur(reset_ts - now_ms)} " if reset_ts else "no reset "
        blocks.append(_c("2", title + "─" * max(0, width - len(title))))
        blocks.append("\n\n".join(render_section(r, now_ms, col, _mark(r, marks)) for r in rates))
    return "\n\n".join(blocks)


# Nerd Font glyphs; all have ink wider than one cell so kitty (non-Mono font) spaces them alike.
# nf-md-restore, nf-md-clock_alert_outline: time to window reset, projected time to cap.
RESET_GLYPH, ENDS_GLYPH = "\U000F099B ", "\U000F05CE "
# nf-md-folder, nf-md-git
DIR_GLYPH, BRANCH_GLYPH = "\U000F024B ", "\U000F02A2 "
# (glyph, colour): nf-md-network_strength_off / _1.._4, nf-md-lightning_bolt_circle; cool to hot as effort rises
EFFORT_GLYPHS = {"off": ("\U000F08FC", "2"), "low": ("\U000F08F4", "32"), "medium": ("\U000F08F6", "33"),
                 "high": ("\U000F08F8", "38;5;208"), "xhigh": ("\U000F08FA", "31"), "max": ("\U000F0820", "31;1")}
SEP, RULE = " \u2502 ", "\u2500"
# rule junction by (separator above, separator below)
JOINTS = {(True, True): "\u253c", (True, False): "\u2534", (False, True): "\u252c", (False, False): RULE}


def pie(pct: float) -> str:
    """nf-md-circle_slice_1..8 filled in 12.5% steps."""
    return chr(0xF0A9E + min(7, max(0, math.ceil(pct / 12.5) - 1)))


def render_statusline(rlist, now_ms: int, color: bool | None = None) -> str:
    """Compact one-line summary, e.g. `5h 31% 2.1/h 󰔟 1h17m 󰦛 1h25m | wk 74% · opus 12% 󰦛 2d4h`."""
    rlist = shown(rlist)
    if not rlist:
        return "alimit: no usage"
    groups = []
    for reset_ts, rates in group_by_reset(rlist):
        groups.append(_c("2", " · ", color).join(_statusline_segment(r, color, now_ms=now_ms) for r in rates))
        if reset_ts:
            groups[-1] += " " + _c("2", RESET_GLYPH + fmt_dur(reset_ts - now_ms), color)
    return _c("2", SEP, color).join(groups)


_ANSI = re.compile(r"\x1b\[[0-9;]*m")


def _width(s: str) -> int:
    return len(_ANSI.sub("", s))


def _table(rows, color: bool | None = None, title: str | None = None) -> str:
    """Bordered table with a rule between rows; a cell is a str, or (str, span) covering `span` columns.

    Columns widen so a spanning cell fits, extra width shared evenly."""
    rows = [[c if isinstance(c, tuple) else (c, 1) for c in row] for row in rows]
    ncols = max(sum(span for _, span in row) for row in rows)
    rows = [row + [("", ncols - n)] if (n := sum(span for _, span in row)) < ncols else row for row in rows]
    widths = [0] * ncols
    for row in rows:
        col = 0
        for text, span in row:
            if span == 1:
                widths[col] = max(widths[col], _width(text))
            col += span
    for row in rows:
        col = 0
        for text, span in row:
            need = _width(text) - (sum(widths[col:col + span]) + 3 * (span - 1))
            for k in range(span):
                widths[col + k] += max(0, need // span + (k < need % span))
            col += span

    if title:
        interior = sum(widths) + 3 * ncols - 1
        need = _width(title) + 4 - interior
        if need > 0:
            widths[-1] += need

    def _raw_rule(left, right, above, below):
        segs = [RULE * (w + 2) for w in widths]
        return left + "".join(seg + JOINTS[(k in above, k in below)]
                              for k, seg in enumerate(segs, 1))[:-1] + right

    def rule(left, right, above, below):
        return _c("2", _raw_rule(left, right, above, below), color)

    lines, prev = [], set()
    for row in rows:
        col, cells, joints = 0, [], set()
        for text, span in row:
            width = sum(widths[col:col + span]) + 3 * (span - 1)
            cells.append(" " + text + " " * (width - _width(text)) + " ")
            col += span
            joints.add(col)
        joints.discard(ncols)
        if not lines:
            if title:
                raw = _raw_rule("\u250c", "\u2510", prev, joints)
                start_col = _width(title) + 4
                remainder = raw[start_col:]
                lines.append(_c("2", "\u250c\u2500 ", color) + _c("1", title, color) + _c("2", " " + remainder, color))
            else:
                lines.append(rule("\u250c", "\u2510", prev, joints))
        else:
            lines.append(rule("\u251c", "\u2524", prev, joints))
        bar = _c("2", "\u2502", color)
        lines.append(bar + bar.join(cells) + bar)
        prev = joints
    lines.append(rule("\u2514", "\u2518", prev, set()))
    return "\n".join(lines)


def _bar_label(window: str, single: bool, strip_tag: bool = False) -> str:
    """short_label, minus the provider prefix on a bar showing one provider only."""
    if strip_tag:
        label = config._base_short_label(config.split_account(window)[0])
    else:
        label = config.short_label(window)
    if single and config.provider_of(window) != "claude":
        return label.partition(" ")[2] or label
    return label


def _statusline_segment(r, color, label_width: int = 0, single: bool = False, now_ms: int | None = None,
                        strip_tag: bool = False, limiting: bool = False) -> str:
    label = _bar_label(r.window, single, strip_tag=strip_tag).rjust(label_width)
    # a runway already marks a window that caps before reset, so no separate alert
    seg = [_c(f"{ORANGE};1", label, color) if limiting else label,
           _c(f"{_util_code(r.util)};1", f"{fmt_num(r.util)}%", color)]
    if r.per_hour >= 0.1:
        seg.append(_c("2", f"{fmt_num(r.per_hour)}/h", color))
    if (ms := runway_ms(r)) is not None:
        seg.append(_c(_runway_code(r, now_ms), ENDS_GLYPH + fmt_dur(ms), color))
    if r.exchange:
        seg.append(_c("2", f"1%={fmt_num(r.exchange)}% 5h", color))
    return " ".join(seg)


# p10k theme colours (grey context/vcs, purple dir, cyan ahead/behind), plus Claude orange for the model.
GREY, PURPLE, CYAN, ORANGE = "38;5;242", "38;2;145;65;172", "38;2;33;144;164", "38;2;217;119;87"


def _git(cwd: str):
    """(branch, dirty, behind, ahead) for cwd, or None outside a work tree."""
    try:
        proc = subprocess.run(
            ["git", "--no-optional-locks", "-C", cwd, "status", "--porcelain=v2", "--branch"],
            capture_output=True, text=True, timeout=1, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode:
        return None
    oid, branch, dirty, ahead, behind = "", "", False, 0, 0
    for line in proc.stdout.splitlines():
        if line.startswith("# branch.oid "):
            oid = line.split()[2]
        elif line.startswith("# branch.head "):
            branch = line.split(maxsplit=2)[2]
        elif line.startswith("# branch.ab "):
            a, b = line.split()[2:4]
            ahead, behind = int(a), -int(b)
        elif not line.startswith("#"):
            dirty = True
    if branch == "(detached)":
        branch = "@" + oid[:8]
    return branch, dirty, behind, ahead


def _auto_compact_window() -> int | None:
    try:
        v = _json.loads(config.SETTINGS_PATH.read_text()).get("autoCompactWindow")
    except (OSError, ValueError, AttributeError):
        return None
    return v if isinstance(v, int) and v > 0 else None


def context_pct(payload, compact_window: int | None = None) -> float | None:
    """Context window fill from the status line payload, or None before the first response.

    Measured against min(model window, autoCompactWindow) so 100% means compaction."""
    ctx = payload.get("context_window") or {}
    usage, size = ctx.get("current_usage") or {}, ctx.get("context_window_size")
    pct = ctx.get("used_percentage")
    if usage:
        used = sum(usage.get(k) or 0 for k in
                   ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
    elif isinstance(pct, (int, float)) and size:
        used = pct * size / 100
    elif isinstance(pct, (int, float)):
        return float(pct)
    else:
        return None
    limits = [w for w in (size, compact_window) if w]
    return 100.0 * used / min(limits) if limits else None


_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def _plain_name(value):
    if not isinstance(value, str):
        return None
    text = _ANSI_ESCAPE.sub("", value)
    text = _CONTROL.sub(" ", text)
    text = " ".join(text.split())
    return text or None


def _model_level(payload, model):
    if (payload.get("thinking") or {}).get("enabled") is False:
        return "off"
    level = (payload.get("effort") or {}).get("level")
    if not level and isinstance(model.get("effort"), str):
        return model["effort"].lower()
    return level


def model_name(payload) -> str | None:
    """The plain model name, without status-line colour, glyphs or agy's effort suffix."""
    payload = payload if isinstance(payload, dict) else {}
    model = payload.get("model") or {}
    if not isinstance(model, dict):
        return None
    name = _plain_name(model.get("display_name") or model.get("id"))
    if not name:
        return None
    raw_level = (payload.get("effort") or {}).get("level")
    thinking_off = (payload.get("thinking") or {}).get("enabled") is False
    if not thinking_off and not raw_level and isinstance(model.get("effort"), str):
        # Antigravity: model.effort, and the display name repeats it ("Gemini 3.8 Flash (High)")
        level = model["effort"].lower()
        name = re.sub(r"\s*\(" + re.escape(level) + r"\)$", "", name, flags=re.IGNORECASE).strip()
    return name or None


def model_label(payload) -> str | None:
    """Thinking level glyph from EFFORT_GLYPHS, then the model name, e.g. "󰣺 Opus 5.5"."""
    payload = payload if isinstance(payload, dict) else {}
    model = payload.get("model") or {}
    name = model_name(payload)
    if not name:
        return None
    level = _model_level(payload, model) if isinstance(model, dict) else None
    name = _c(ORANGE, name, True)
    if level in EFFORT_GLYPHS:
        glyph, code = EFFORT_GLYPHS[level]
        return _c(code, glyph, True) + " " + name
    # an unknown level name stays as text after the name
    return name + (" " + _c(GREY, level, True) if level else "")


def _short_path(cwd: str, project: str | None) -> str:
    """cwd relative to the session's project dir (named by its basename), else ~-shortened.

    Deep paths keep the first and last two parts: `proj/…/alimit/src`."""
    project = (project or "").rstrip("/")
    home = str(config.HOME)
    if project and (cwd == project or cwd.startswith(project + "/")):
        path = os.path.basename(project) + cwd[len(project):]
    elif cwd == home or cwd.startswith(home + "/"):
        path = "~" + cwd[len(home):]
    else:
        path = cwd
    parts = path.split("/")
    return path if len(parts) <= 3 else "/".join([parts[0], "\u2026", *parts[-2:]])


def limiting_window(payload, agent: str) -> str | None:
    """The window that limits the current model: agy 1.6.5+ names its bucket in model.quota_bucket."""
    model = payload.get("model")
    bucket = model.get("quota_bucket") if isinstance(model, dict) else None
    return agent + config.PROVIDER_SEP + bucket if isinstance(bucket, str) and bucket else None


def render_bar(rlist, now_ms: int, color: bool | None = True, limiting: str | None = None) -> str:
    """Bordered table with one cell per usage window, then the resets, one per group sharing one.

    The `limiting` window's label takes the model name's colour."""
    active = shown(rlist)
    tags = {config.split_account(r.window)[1] for r in active}
    title = None
    if len(tags) == 1:
        tag = next(iter(tags))
        if tag != "default":
            agent, dot, name = tag.partition(".")
            title = name if dot and agent in config.MULTI_PROVIDER_AGENTS else tag
    strip_tag = title is not None
    single = len({config.provider_of(r.window) for r in active}) == 1
    label_width = max((len(_bar_label(r.window, single, strip_tag=strip_tag)) for r in active), default=0)
    usage, resets = [], []
    c_on = True if color is None else color
    for reset_ts, rates in group_by_reset(active):
        usage += [_statusline_segment(r, c_on, label_width, single, now_ms=now_ms, strip_tag=strip_tag,
                                      limiting=config.split_account(r.window)[0] == limiting) for r in rates]
        resets.append((_c("2", RESET_GLYPH + fmt_dur(reset_ts - now_ms), c_on) if reset_ts else "", len(rates)))
    rows = [usage or ["alimit: no usage"]]
    if any(text for text, _ in resets):
        rows.append(resets)
    return _table(rows, color=color, title=title)


def render_prompt(payload, rlist, now_ms: int, agent: str = "claude") -> str:
    """Agent status line: a title (dir, git, model, context, tok/s) over render_bar's table."""
    payload = payload if isinstance(payload, dict) else {}
    workspace = payload.get("workspace") or {}
    cwd = workspace.get("current_dir") or payload.get("cwd") or os.getcwd()
    where = _c(PURPLE, DIR_GLYPH + _short_path(cwd, workspace.get("project_dir")), True)
    git = _git(cwd)
    if git is None and (vcs := payload.get("vcs") or {}).get("branch"):
        git = (vcs["branch"], bool(vcs.get("dirty")), 0, 0)
    if git:
        branch, dirty, behind, ahead = git
        arrows = ("⇣" if behind else "") + ("⇡" if ahead else "")
        where += " " + _c(GREY, BRANCH_GLYPH + branch, True) + (_c("33", "*", True) if dirty else "") \
            + (_c(CYAN, arrows, True) if arrows else "")
    head = [where]
    if model := model_label(payload):
        head.append(model)
    # autoCompactWindow is a Claude Code setting
    compact = _auto_compact_window() if agent == "claude" else None
    if (ctx := context_pct(payload, compact)) is not None:
        head.append(_c(_util_code(ctx), f"{pie(ctx)} {fmt_num(ctx)}%", True))
    if rate := speed.render(payload.get("transcript_path")):
        last, sep, avg = rate.partition(" · ")
        head.append(_c(CYAN, last, True) + (_c("2", sep, True) + _c(GREY, avg, True) if avg else ""))
    if seg := relay.segment():
        head.append(_c(CYAN, seg, True))
    return "  ".join(head) + "\n" + render_bar(rlist, now_ms, limiting=limiting_window(payload, agent))


def cross_metrics(rlist):
    """Exchange rate between each 5h window and its weekly one (rates.exchange).

    Both windows rise from the same usage, so (5h rise / weekly rise) is a fairly
    stable "how much of the session does 1% of weekly cost" number.
    """
    by = {r.window: r for r in rlist}
    out = []
    for fh in rlist:
        wk = next((by[k] for k in config.weekly_of(fh.window) if k in by), None)
        if not wk or not wk.exchange:
            continue
        ratio = wk.exchange
        out.append({
            "window": wk.window,
            "session_pct_per_weekly_pct": ratio,
            "weekly_pct_until_session_caps": (100.0 - fh.util) / ratio,
        })
    return out


def cross_metric(rlist):
    """Claude's own pair, else the first one; the widget shows one."""
    found = cross_metrics(rlist)
    return next((c for c in found if c["window"] == "seven_day"), found[0] if found else None)


def render_cross(rlist) -> str | None:
    lines = []
    for c in cross_metrics(rlist):
        line = f"{config.label(c['window'])}: 1% ≈ {fmt_num(c['session_pct_per_weekly_pct'])}% of 5-hour usage"
        line += f"  ·  ~{c['weekly_pct_until_session_caps']:.0f}% more weekly usage before 5-hour usage caps"
        lines.append(_c("2", line))
    return "\n".join(lines) or None


def render_json(rlist, now_ms: int, marks=None) -> str:
    cross = cross_metric(rlist)
    rlist = shown(rlist)
    group_of = {r.window: i for i, (_, rates) in enumerate(group_by_reset(rlist)) for r in rates}
    single = len({config.provider_of(r.window) for r in rlist}) == 1
    return _json.dumps(
        {
            "now_ms": now_ms,
            "windows": [
                {
                    **dataclasses.asdict(r),
                    "label": config.label(r.window),
                    "short_label": config.short_label(r.window),
                    "bar_label": _bar_label(r.window, single),
                    "reset_group": group_of[r.window],
                    "account": config.split_account(r.window)[1],
                    "mark": _mark(r, marks),
                }
                for r in rlist
            ],
            "cross": cross,
            "crosses": cross_metrics(rlist),
        },
        indent=2,
    )


# ---------- commands ----------
def cmd_status(args) -> int:
    con = store.connect()
    now = _now_ms()
    rlist = collect(con, now, lookback=args.lookback, providers=_providers(args))
    marks = accounts.marks(con, now)
    if args.json:
        print(render_json(rlist, now, marks=marks))
    elif args.statusline:
        print(render_statusline(rlist, now))
    else:
        print(render_table(rlist, now, marks=marks))
        cross = render_cross(rlist)
        if cross:
            print()
            print(cross)
    return 0


def cmd_watch(args) -> int:
    con = store.connect()
    refresh = max(2, args.refresh)
    try:
        while True:
            now = _now_ms()
            rlist = collect(con, now, lookback=args.lookback)
            marks = accounts.marks(con, now)
            sys.stdout.write("\033[2J\033[H")
            print(_c("2", f"{time.strftime('%H:%M:%S')}   "
                          f"(refresh {refresh}s · Ctrl-C to quit)\n"))
            print(render_table(rlist, now, marks=marks))
            cross = render_cross(rlist)
            if cross:
                print()
                print(cross)
            time.sleep(refresh)
    except KeyboardInterrupt:
        print()
        return 0


def _read_payload():
    if sys.stdin.isatty():
        return {}
    try:
        payload = _json.load(sys.stdin)
    except ValueError:
        return {}
    return payload if isinstance(payload, dict) else {}


def _tag_account(tag: str) -> str:
    """Account name inside a tag: "<agent>.<name>" for multi-provider agents, else the tag."""
    agent, dot, name = tag.partition(".")
    return name if dot and agent in config.MULTI_PROVIDER_AGENTS else tag


def _record_payload(con, agent: str, payload, now: int, source: str = "statusline") -> None:
    """Store the usage windows an agent's status line payload carries."""
    from . import providers

    if agent == "claude":
        windows = sources.parse_statusline(payload)
    else:
        windows = providers.PAYLOAD_PARSERS[agent](payload, now)
    # An idle session keeps its last windows; once one has reset it is history.
    windows = {k: w for k, w in windows.items() if (to_ms(w["resets_at"]) or now + 1) > now}
    tags = accounts.env_tags() or {}
    # The payload names the account that produced it; a mismatch means another account's tag
    # is active on this terminal, so filing these numbers under that tag would mix accounts.
    quota_account = payload.get("quota_account") if isinstance(payload, dict) else None
    if not isinstance(quota_account, str):
        quota_account = None
    stored, dropped = {}, []
    for k, w in windows.items():
        tag = tags.get(config.provider_of(k), "default")
        if quota_account is not None and quota_account != _tag_account(tag):
            dropped.append(tag)
            continue
        stored[config.with_account(k, tag)] = w
    if dropped:
        print(f"alimit: ignoring {agent} payload for account {quota_account!r}: "
              f"tagged {dropped[0]!r}", file=sys.stderr)
    if stored:
        store.record(con, now, stored, source)


# Agents whose status line payload alimit reads; each bar shows its own provider by default.
PAYLOAD_AGENTS = ("claude", "antigravity")


def _providers(args, default=None):
    """--provider values ("all" = every provider), else the default set."""
    chosen = [p for v in (args.provider or []) for p in v.split(",") if p]
    if "all" in chosen:
        return None
    return set(chosen) if chosen else default


def cmd_statusline(args) -> int:
    payload = _read_payload()
    now = _now_ms()
    con = store.connect()
    _record_payload(con, args.agent, payload, now)
    rlist = collect(con, now, providers=_providers(args, {args.agent}), tags=accounts.env_tags())
    try:
        relay.write_live({**payload, "provider": args.agent})
    except Exception:
        pass
    print(render_prompt(payload, rlist, now, agent=args.agent))
    return 0


def cmd_bar(args) -> int:
    now = _now_ms()
    print(render_bar(collect(store.connect(), now, providers=_providers(args), tags=accounts.env_tags()), now))
    return 0


def cmd_record(args) -> int:
    now = _now_ms()
    # Only fresh quota fetches are piped here, so a drop is a real credit, not an idle redraw.
    _record_payload(store.connect(), args.agent, _read_payload(), now, source="poll")
    return 0


def cmd_poll(args) -> int:
    con = store.connect()
    results = poller.poll_all(con)
    for name, (status, n) in results.items():
        print(f"{name}: {status} (+{n} rows)")
    if not args.no_alerts:
        from . import notify

        now = _now_ms()
        style = notify.AlertStyle(
            urgency=args.alert_urgency,
            timeout=args.alert_timeout,
            transient=args.alert_transient,
        )
        notify.check(con, collect(con, now), now, style)
    return 1 if any(s.startswith("error") for s, _ in results.values()) else 0


def cmd_contrib(args) -> int:
    from . import contrib

    root = accounts.state_dir() / "claude" / args.account / "projects" if args.account else None
    acc = contrib.analyze(hours=args.hours, root=root)
    print(contrib.to_json(acc, args.hours) if args.json else contrib.render(acc, args.hours))
    return 0


def cmd_headroom(args) -> int:
    con = store.connect()
    now = _now_ms()
    names = [n for n in args.eligible.split(",") if n]
    rows = accounts.headroom(con, args.agent, names, now)
    print(_json.dumps({
        "agent": args.agent,
        "pick": accounts.rank(rows, args.threshold, names),
        "accounts": [dataclasses.asdict(r) for r in rows],
    }))
    return 0


PROVIDER_HELP = "limit to a provider: claude, " + ", ".join(config.PROVIDERS) + " or all; repeatable"


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="alimit",
        description="Track AI usage limits + burn rate (Claude, Antigravity, OpenCode Go, Ollama, OpenRouter). "
                    "Bare invocation runs the live dashboard.",
    )
    p.add_argument("--version", action="version", version=f"alimit {__version__}")
    sub = p.add_subparsers(dest="cmd")

    st = sub.add_parser("status", help="print current usage + rates once and exit")
    st.add_argument("--lookback", type=int, default=60, help="rate window in minutes")
    st.add_argument("--json", action="store_true", help="machine-readable output")
    st.add_argument("--statusline", action="store_true", help="one-line output for bars/tmux")
    st.add_argument("--provider", action="append", help=PROVIDER_HELP)

    sl = sub.add_parser(
        "statusline",
        help="agent status line: records the usage windows piped on stdin, prints the line",
    )
    sl.add_argument("--agent", choices=PAYLOAD_AGENTS, default="claude", help="whose payload is on stdin")
    sl.add_argument("--provider", action="append",
                    help=PROVIDER_HELP + " (default: the agent's own)")

    br = sub.add_parser("bar", help="just the usage table, for agents without a status line payload")
    br.add_argument("--provider", action="append", help=PROVIDER_HELP)

    rc = sub.add_parser("record", help="store freshly fetched usage windows, as a status line payload on stdin")
    rc.add_argument("agent", choices=PAYLOAD_AGENTS)

    pl = sub.add_parser("poll", help="fetch every provider's usage once (rate-limit safe), then alert")
    pl.add_argument("--no-alerts", action="store_true", help="disable notify-send alerts")
    pl.add_argument("--alert-urgency", choices=("low", "normal", "critical"), default="normal",
                    help="alert urgency; critical never auto-expires on Plasma")
    pl.add_argument("--alert-timeout", type=int, default=10,
                    help="seconds an alert stays on screen (0 = until dismissed)")
    pl.add_argument("--alert-transient", action="store_true",
                    help="don't keep alerts in the notification history")

    cb = sub.add_parser("contrib", help="what's contributing to your usage (local, approximate)")
    cb.add_argument("--hours", type=int, default=24, help="lookback window in hours (default 24)")
    cb.add_argument("--json", action="store_true", help="machine-readable output")
    cb.add_argument("--account", help="an ai-accounts Claude account (default: the real ~/.claude)")

    hr = sub.add_parser("headroom", help="per-account usage for ai-account's auto-pick, as JSON")
    hr.add_argument("--agent", required=True, choices=sorted(config.AGENT_PROVIDERS))
    hr.add_argument("--threshold", type=float, default=90)
    hr.add_argument("--eligible", default="default", help="comma list of logged-in accounts, in preference order")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if args.cmd is None:  # bare `alimit` → live watch dashboard
        args.cmd = "watch"
        args.lookback = 60
        args.refresh = 10
    return {
        "status": cmd_status,
        "watch": cmd_watch,
        "statusline": cmd_statusline,
        "bar": cmd_bar,
        "record": cmd_record,
        "poll": cmd_poll,
        "contrib": cmd_contrib,
        "headroom": cmd_headroom,
    }[args.cmd](args) or 0


if __name__ == "__main__":
    sys.exit(main())