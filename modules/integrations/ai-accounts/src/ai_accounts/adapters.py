"""Per-agent environment, private entries, login and logged-in checks."""
import os
from dataclasses import dataclass
from pathlib import Path

from . import config, dbusproxy, mirror, settings
from .config import Account, Config

CLAUDE_PRIVATE = frozenset({".credentials.json", ".claude.json"})
PI_PRIVATE = frozenset({"auth.json"})
# agy keeps per account: the token file plus its project and onboarding cache (probe 2026-10-10).
AGY_PRIVATE: frozenset = frozenset({
    "antigravity-cli/antigravity-oauth-token",
    "antigravity-cli/cache/default_project_id.txt",
    "antigravity-cli/cache/onboarding.json",
    "antigravity-cli/cache/quota_cache.json",
    "antigravity-cli/cache/quota_fetch.lock",
    "antigravity-cli/cli.log",
    "antigravity-cli/log",
})
AGY_CREDS: tuple = ("antigravity-cli/antigravity-oauth-token",)

CLAUDE_SEED = frozenset({"settings.json"})
PI_SEED = frozenset({"settings.json"})
OPENCODE_PRIVATE = frozenset({"service.json"})
# The TUI saves cli.json with rename-over-save; the declared part comes from the wrapper's env.
OPENCODE_SEED = frozenset({"opencode.json", "cli.json"})
# agy rewrites these with rename-over-save, so a symlink would not survive (2026-10-11, Step 1 of Task 16).
# agy also replaces builtin with a real dir when its checksum differs after an upgrade.
AGY_SEED = frozenset({"antigravity-cli/settings.json", "antigravity-cli/cache",
                        "antigravity-cli/jetbox_summaries_proto.pb", "antigravity-cli/builtin"})
SETTINGS_FILE = {
    "claude": "settings.json",
    "pi-agent": "settings.json",
    "antigravity": "home/.gemini/antigravity-cli/settings.json",
    "opencode": "opencode.json",
}
LEDGER = ".ai-account-settings.json"

CREDS = {
    "claude": (".credentials.json",),
    "pi-agent": ("auth.json",),
    "ollama": ("key",),
    "opencode": ("opencode.db",),
}


class AdapterError(Exception):
    pass


class NotLoggedIn(Exception):
    pass


@dataclass
class Launch:
    env: dict
    args: list
    keep_fds: tuple = ()


def agy_data(cfg: Config) -> Path:
    """agy's real .gemini; its launcher keeps it outside the home it mirrors."""
    return Path(cfg.data_dirs.get("antigravity") or Path(cfg.real_dirs["antigravity"]) / ".gemini")


def _mirrored(acct: Account, real: str, private, seed=frozenset()) -> None:
    if acct.mode == "isolated":
        acct.dir.mkdir(parents=True, exist_ok=True)
        return
    with mirror.locked(f"{acct.agent}-{acct.name}"):
        mirror.sync(Path(real), acct.dir, private, seed=seed)


def _claude(acct, cfg):
    _mirrored(acct, cfg.real_dirs["claude"], CLAUDE_PRIVATE, CLAUDE_SEED)
    return Launch({"CLAUDE_CONFIG_DIR": str(acct.dir)}, [])


def _pi_agent(acct, cfg):
    _mirrored(acct, cfg.real_dirs["pi-agent"], PI_PRIVATE, PI_SEED)
    return Launch({"PI_CODING_AGENT_DIR": str(acct.dir)}, [])


def _antigravity(acct, cfg):
    if acct.mode == "shared" and not AGY_PRIVATE:
        raise AdapterError('antigravity shared mode needs the token file name; set mode = "isolated" for now')
    real_home = Path(cfg.real_dirs["antigravity"])
    home = acct.dir / "home"
    with mirror.locked(f"antigravity-{acct.name}"):
        mirror.sync(real_home, home, skip={".gemini"})
        if acct.mode == "shared":
            mirror.sync(agy_data(cfg), home / ".gemini", AGY_PRIVATE, seed=AGY_SEED)
        else:
            (home / ".gemini").mkdir(parents=True, exist_ok=True)
    if acct.mode == "shared":
        _sync_antigravity_settings(acct, cfg)
    sock = config.runtime_dir() / f"antigravity-{acct.name}.bus"
    fd = dbusproxy.start(os.environ["DBUS_SESSION_BUS_ADDRESS"], sock, cfg.bus_talk)
    return Launch({"HOME": str(home), "DBUS_SESSION_BUS_ADDRESS": f"unix:path={sock}"}, [], (fd,))


def _opencode(acct, cfg):
    _mirrored(acct, cfg.real_dirs["opencode"], OPENCODE_PRIVATE, OPENCODE_SEED)
    # A shared background service keeps the config and DB it started with, so accounts run their own server.
    (acct.dir / "service.json").write_text('{"disabled": true}\n')
    return Launch({
        "OPENCODE_CONFIG_DIR": str(acct.dir),
        "OPENCODE_DB": str(acct.dir / "opencode.db"),
    }, [])


def _ollama(acct, cfg):
    key = acct.dir / "key"
    if not logged_in(acct):
        raise NotLoggedIn(f"ollama/{acct.name}: no key; run ai-account login ollama {acct.name}")
    return Launch({"OLLAMA_API_KEY": key.read_text().strip()}, [])


PREPARE = {
    "claude": _claude,
    "pi-agent": _pi_agent,
    "antigravity": _antigravity,
    "opencode": _opencode,
    "ollama": _ollama,
}


def _sync_antigravity_settings(acct: Account, cfg: Config) -> None:
    if not cfg.real_dirs.get("antigravity"):
        return
    real = agy_data(cfg) / "antigravity-cli" / "settings.json"
    state = config.state_dir() / "antigravity"
    copies = list(state.glob("*/home/.gemini/antigravity-cli/settings.json"))
    dst = real if acct.is_default else (acct.dir / "home" / ".gemini" / "antigravity-cli" / "settings.json")
    with mirror.locked("antigravity-settings"):
        mirror.share_newest(real, copies, dst)


def prepare(acct: Account, cfg: Config) -> Launch:
    if acct.is_default:
        if acct.agent == "antigravity":
            _sync_antigravity_settings(acct, cfg)
        return Launch({}, [])
    launch = PREPARE[acct.agent](acct, cfg)
    _apply_settings(acct, cfg)
    return launch


def _apply_settings(acct: Account, cfg: Config) -> None:
    rel = SETTINGS_FILE.get(acct.agent)
    ledger = acct.dir / LEDGER
    desired = settings.merge(cfg.managed.get(acct.agent, {}), acct.settings)
    if rel is None or (not desired and not ledger.exists()):
        return
    settings.apply(acct.dir / rel, desired, ledger)


def creds_paths(acct: Account) -> list:
    if acct.agent == "antigravity":
        return [acct.dir / "home" / ".gemini" / p for p in AGY_CREDS]
    return [acct.dir / p for p in CREDS[acct.agent]]


def logged_in(acct: Account) -> bool:
    if acct.is_default:
        return True
    if acct.agent == "antigravity" and not AGY_CREDS:
        return (acct.dir / "home" / ".gemini" / "antigravity-cli").is_dir()
    if acct.agent == "opencode":
        db = acct.dir / "opencode.db"
        if not db.is_file() or db.stat().st_size == 0:
            return False
        try:
            import sqlite3
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
            row = con.execute("SELECT count(*) FROM credential WHERE active = 1 OR active IS NULL").fetchone()
            con.close()
            return bool(row and row[0] > 0)
        except Exception:
            return False
    paths = creds_paths(acct)
    return bool(paths) and all(p.is_file() and p.stat().st_size > 0 for p in paths)


def login_plan(acct: Account, cfg: Config):
    agent, bin_ = acct.agent, cfg.bins.get(acct.agent, "")
    if agent == "ollama":
        return None, {}, "paste the ollama.com API key for this account"
    if agent == "antigravity":
        return [bin_], {}, "sign in when agy asks, then quit agy"
    if agent == "opencode":
        return [bin_, "auth", "login"], {}, "choose an integration and sign in, then quit"
    return [bin_], {}, "run /login inside the agent, then quit it"
