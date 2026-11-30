"""Module discovery: evaluated module metadata from local checkouts or fetched repos.

Dependencies come from evaluating each module's `meta` with the same base
arguments core passes it (`config`, `cfg`, `icedosLib`, `lib`), so `meta = { ... }`,
`lib.optionals cfg...` and `loaded: ...` forms all collapse to a plain list.
Text scraping is only a fallback for when Nix cannot run.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import subprocess
from pathlib import Path
from typing import Any

import httpx
import tomllib

from . import cli, config_files, core_override

logger = logging.getLogger("icedos-mcp.modules")

_repo_cache: dict[str, list[dict[str, Any]]] = {}


def _parse_github_url(url: str) -> tuple[str, str, str | None]:
    """Parse a flake-style github URL into (owner, repo, ref)."""
    rest = url.removeprefix("github:")
    parts = rest.split("/", 2)
    if len(parts) < 2:
        raise ValueError(f"Invalid GitHub URL: {url}")
    return parts[0], parts[1], parts[2] if len(parts) > 2 else None


def _defaults_from_text(content: str, name: str) -> dict[str, Any]:
    """`icedos` defaults for module `name` from a config.toml text (whole root when unlisted)."""
    try:
        icedos = tomllib.loads(content).get("icedos", {})
    except Exception:
        return {}
    # The module's own table under any category (applications, gaming, ...).
    for table in icedos.values():
        if isinstance(table, dict) and isinstance(table.get(name), dict):
            return table[name]
    return icedos


def _defaults_from_file(path: Path, name: str) -> dict[str, Any]:
    try:
        return _defaults_from_text(path.read_text(), name)
    except Exception:
        return {}


def _parse_meta_from_icedos_nix(content: str) -> dict[str, Any]:
    """Best-effort meta.* fields from icedos.nix text (fallback when Nix cannot run)."""
    result: dict[str, Any] = {}

    m = re.search(r'meta\.name\s*=\s*"([^"]*)"', content)
    if m:
        result["name"] = m.group(1)

    m = re.search(r'meta\.description\s*=\s*"([^"]*)"', content)
    if m:
        result["description"] = m.group(1)

    for field in ("meta.dependencies", "meta.optionalDependencies"):
        key = field.split(".")[-1]
        deps = _extract_dependency_list(content, field)
        if deps:
            result[key] = deps

    return result


def _extract_dependency_list(content: str, field: str) -> list[dict[str, Any]]:
    """Extract a dependency list from icedos.nix content."""
    pattern = rf'{re.escape(field)}\s*=\s*\['
    m = re.search(pattern, content)
    if not m:
        return []

    start = m.end()
    depth = 1
    i = start
    while i < len(content) and depth > 0:
        if content[i] == "[":
            depth += 1
        elif content[i] == "]":
            depth -= 1
        i += 1

    block = content[start : i - 1]
    deps = []
    for entry_match in re.finditer(r"\{([^}]*)\}", block):
        entry_text = entry_match.group(1)
        dep: dict[str, Any] = {}

        url_match = re.search(r'url\s*=\s*"([^"]*)"', entry_text)
        if url_match:
            dep["url"] = url_match.group(1)

        modules_match = re.search(r'modules\s*=\s*\[([^\]]*)\]', entry_text)
        if modules_match:
            dep["modules"] = re.findall(r'"([^"]*)"', modules_match.group(1))

        if dep:
            deps.append(dep)

    return deps


# Evaluated metadata: one `nix eval` for a whole repo. `@FLAKE@` is the flake that
# supplies core and nixpkgs (the repo's sibling core, or the generated .state flake);
# `@CORE@` is set when core comes from that path instead of the flake's icedos-core input.
_EVAL_EXPR = """\
let
  inherit (builtins) fromJSON isFunction;
  files = fromJSON @FILES@;
  flake = builtins.getFlake ("path:" + @FLAKE@);
  core = if @CORE@ != "" then @CORE@ else toString flake.inputs.icedos-core;
  pkgs = import flake.inputs.nixpkgs { system = builtins.currentSystem; };
  inherit (pkgs) lib;
  icedosLib = import (core + "/lib") {
    inherit lib pkgs;
    config = { };
    enableLogging = false;
    self = core;
    inputs = flake.inputs;
  };
  # Older cores have no per-module cfg yet; then `cfg` is empty, not a hard error.
  hasModuleConfig = builtins.pathExists (core + "/lib/config/module-config.nix");
  moduleConfig = import (core + "/lib/config/module-config.nix");
  # Unconfigured repo: no module is loaded, so `loaded:`-gated deps stay off.
  loaded = { };
  deps = d: map (e: { url = e.url or null; modules = e.modules or [ ]; }) (if isFunction d then d loaded else d);
  metaOf = m: if isFunction m then m loaded else m;
  one = file:
    let
      cfg = if hasModuleConfig then moduleConfig { config = { }; inherit lib; file = file; } else { };
      mod = import file { config = { }; inherit lib icedosLib cfg; inputs = flake.inputs; pkgs = pkgs; };
      meta = metaOf mod.meta;
      name = meta.name or null;
      description = meta.description or null;
    in {
      ok = true;
      name = if builtins.isString name then name else null;
      description = if builtins.isString description then description else null;
      dependencies = deps (meta.dependencies or [ ]);
      optionalDependencies = deps (meta.optionalDependencies or [ ]);
      conditional = isFunction (meta.dependencies or [ ]) || isFunction (meta.optionalDependencies or [ ]);
    };
  safe = file: let r = builtins.tryEval (one file); in if r.success then r.value else { ok = false; };
in
map safe files
"""

EVAL_MODE = "defaults, unconfigured"
TEXT_MODE = "text-fallback"


def _config_root() -> Path | None:
    try:
        from .config import find_config_root

        return find_config_root()
    except Exception:
        return None


def _find_core_root(anchor: Path) -> Path | None:
    """A core checkout to evaluate against: the repo itself, a sibling `core`, or
    the `core` next to a sibling/config-root config (the dev workspace layout)."""
    candidates = [anchor, anchor.parent / "core"]
    for root in (_config_root(), anchor.parent / "config"):
        if root is not None:
            candidates.append(root.parent / "core")
    for candidate in candidates:
        if core_override.looks_like_core(candidate):
            return candidate
    return None


def _state_flake() -> Path | None:
    """The generated `.state` flake, whose `icedos-core` input is the core in use.

    Same source `nix_eval` uses (cli._nix_eval_prelude), so an install without a
    core checkout still evaluates against the core its config was built from.
    """
    root = _config_root()
    if root is None:
        return None
    state = root / ".state"
    return state if (state / "flake.nix").is_file() else None


def _eval_module_meta(files: list[Path], anchor: Path) -> dict[str, dict[str, Any]]:
    """Evaluate `meta` for each module file with base args; keyed by file path.

    Raises when no core can be found or the eval itself fails, so callers can
    fall back to text scraping with an honest label.
    """
    core = _find_core_root(anchor)
    state = None if core is not None else _state_flake()
    if core is None and state is None:
        raise RuntimeError("no core checkout or generated .state flake found")
    expr = (
        _EVAL_EXPR.replace("@FILES@", cli._nix_string(json.dumps([str(f) for f in files])))
        .replace("@FLAKE@", cli._nix_string(str(core or state)))
        .replace("@CORE@", cli._nix_string(str(core) if core else ""))
    )
    proc = subprocess.run(
        ["nix", "eval", "--impure", "--json", "--expr", expr],
        capture_output=True,
        text=True,
        timeout=180,
        env=cli._nix_env(),
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout).strip()[-500:])
    evaluated = json.loads(proc.stdout)
    return {
        str(path): entry
        for path, entry in zip(files, evaluated)
        if isinstance(entry, dict)
    }


def _clean_deps(raw: Any) -> list[dict[str, Any]]:
    """Keep the schema the text parser produced: {url?, modules:[...]}."""
    deps: list[dict[str, Any]] = []
    for entry in raw if isinstance(raw, list) else []:
        if not isinstance(entry, dict):
            continue
        dep: dict[str, Any] = {}
        if isinstance(entry.get("url"), str):
            dep["url"] = entry["url"]
        modules = entry.get("modules")
        if isinstance(modules, list):
            dep["modules"] = [m for m in modules if isinstance(m, str)]
        if dep:
            deps.append(dep)
    return deps


async def _fetch_raw_file(
    client: httpx.AsyncClient, owner: str, repo: str, branch: str, path: str
) -> str | None:
    """Fetch a single file's raw content from GitHub."""
    url = f"https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{path}"
    resp = await client.get(url, timeout=15)
    return resp.text if resp.status_code == 200 else None


def _core_url(repo: str) -> str:
    """A bare `core` becomes the github url, so every repo reader handles it the same."""
    return core_override.CORE_URL if ":" not in repo and core_override.is_core(repo) else repo


def _resolve_override_path(url: str) -> str | None:
    """Local checkout for `url` when the active config (sandbox or live) overrides it with path:.

    Core is the config flake's `inputs.icedos.url`, so it comes from flake.nix;
    other repos take the first overrideUrl like core.
    """
    try:
        from .config import find_config_root

        root = find_config_root()
        want = config_files.base_url(url)
        if want == core_override.CORE_URL:
            local = core_override.checkout(root)
            if local:
                logger.info("Resolved %s -> local path %s", url, local)
            return local
        for f in config_files.list_config_files(root):
            for repo_entry in config_files._read(f).get("icedos", {}).get("repositories", []) or []:
                override = repo_entry.get("overrideUrl", "")
                if config_files.base_url(repo_entry.get("url", "")) != want or not override:
                    continue
                if not override.startswith("path:"):
                    return None
                path = override[5:]
                if Path(path).exists():
                    logger.info("Resolved %s -> local path %s", url, path)
                    return path
                logger.warning("Override path %s does not exist, falling back to GitHub", path)
                return None
        return None
    except Exception as e:
        logger.debug("Could not resolve override for %s: %s", url, e)
        return None


_SKIP_DIRS = {".git", "__pycache__"}


def _module_files(root: Path) -> list[Path]:
    """Every `icedos.nix` under `modules/`, matching core's recursive scanModules."""
    modules_dir = root / "modules"
    if not modules_dir.is_dir():
        return []
    return sorted(
        path
        for path in modules_dir.rglob("icedos.nix")
        if not _SKIP_DIRS & set(path.relative_to(root).parts)
    )


def _scan_repo(root: Path, repo_label: str) -> list[dict[str, Any]]:
    """One entry per module dir plus the repo-root module, deps from evaluation."""
    entries: list[tuple[str, str, Path, Path | None]] = []
    for icedos_nix in _module_files(root):
        config_toml = icedos_nix.parent / "config.toml"
        entries.append(
            (
                str(icedos_nix.parent.relative_to(root)),
                icedos_nix.parent.name,
                icedos_nix,
                config_toml if config_toml.exists() else None,
            )
        )
    root_nix = root / "icedos.nix"
    if root_nix.exists():
        entries.insert(0, ("_root", root.name, root_nix, None))

    evaluated: dict[str, dict[str, Any]] = {}
    if entries:
        try:
            evaluated = _eval_module_meta([nix for _, _, nix, _ in entries], root)
        except Exception as e:
            logger.warning("Falling back to text meta for %s: %s", repo_label, e)

    modules: list[dict[str, Any]] = []
    for dir_path, name, icedos_nix, config_toml in entries:
        module_info: dict[str, Any] = {
            "repo": repo_label,
            "dir": dir_path,
            "name": name,
            "description": "",
            "dependencies": [],
            "optionalDependencies": [],
            "defaults": {},
            "conditional": False,
        }
        result = evaluated.get(str(icedos_nix))
        if result and result.get("ok"):
            module_info["evalMode"] = EVAL_MODE
            module_info["name"] = result.get("name") or name
            module_info["description"] = result.get("description") or ""
            module_info["dependencies"] = _clean_deps(result.get("dependencies"))
            module_info["optionalDependencies"] = _clean_deps(result.get("optionalDependencies"))
            module_info["conditional"] = bool(result.get("conditional"))
        else:
            module_info["evalMode"] = TEXT_MODE
            try:
                module_info.update(_parse_meta_from_icedos_nix(icedos_nix.read_text()))
            except Exception:
                pass
        # After meta: the TOML table is keyed by meta.name (mcp/icedos -> mcp-server).
        if config_toml is not None:
            module_info["defaults"] = _defaults_from_file(config_toml, module_info["name"])

        modules.append(module_info)

    return modules


async def explore_github_repo(url: str) -> list[dict[str, Any]]:
    """Explore an IceDOS module repo (local override, fetched tree, or GitHub API).

    A `path:` override wins; otherwise the tree is fetched into the Nix store so
    `meta` can be evaluated like a local checkout. Only when that fails does it
    fall back to the GitHub API and text scraping.
    """
    # Overrides differ per sandbox, so check them before the GitHub cache.
    url = _core_url(url)
    local_path = _resolve_override_path(url)
    if local_path:
        return await asyncio.to_thread(explore_local_repo, local_path)
    if url in _repo_cache:
        return _repo_cache[url]

    owner, repo, ref = _parse_github_url(url)
    branch = ref or "main"

    fetched = await asyncio.to_thread(_fetch_repo_tree, owner, repo, branch)
    if fetched:
        modules = await asyncio.to_thread(_scan_repo, Path(fetched), url)
        if modules:
            _repo_cache[url] = modules
            return modules

    api_base = f"https://api.github.com/repos/{owner}/{repo}"

    async with httpx.AsyncClient(timeout=30) as client:
        tree_resp = await client.get(
            f"{api_base}/git/trees/{branch}",
            params={"recursive": "1"},
            headers={"Accept": "application/vnd.github.v3+json"},
        )

        if tree_resp.status_code != 200:
            return await _explore_github_raw_fallback(client, owner, repo, branch, url)

        tree = tree_resp.json()
        module_dirs: dict[str, list[str]] = {}

        for item in tree.get("tree", []):
            path = item["path"]
            m = re.match(r"^(?:modules/)?([^/]+)/((?:icedos\.nix|config\.toml))$", path)
            if m:
                d, f = m.group(1), m.group(2)
                module_dirs.setdefault(d, []).append(f)
            elif path in ("icedos.nix", "config.toml"):
                module_dirs.setdefault("_root", []).append(path)

        modules = []
        for dir_path, files in module_dirs.items():
            module_info: dict[str, Any] = {
                "repo": url,
                "dir": dir_path,
                "name": dir_path if dir_path != "_root" else "default",
                "description": "",
                "dependencies": [],
                "optionalDependencies": [],
                "defaults": {},
                "conditional": False,
                "evalMode": TEXT_MODE,
            }

            prefix = f"modules/{dir_path}" if dir_path != "_root" else ""

            if "config.toml" in files:
                try:
                    raw = await _fetch_raw_file(
                        client, owner, repo, branch,
                        f"{prefix}/config.toml" if prefix else "config.toml",
                    )
                    if raw:
                        module_info["defaults"] = _defaults_from_text(raw, module_info["name"])
                except Exception:
                    pass

            if "icedos.nix" in files:
                try:
                    raw = await _fetch_raw_file(
                        client, owner, repo, branch,
                        f"{prefix}/icedos.nix" if prefix else "icedos.nix",
                    )
                    if raw:
                        module_info.update(_parse_meta_from_icedos_nix(raw))
                except Exception:
                    pass

            modules.append(module_info)

    _repo_cache[url] = modules
    return modules


def _fetch_repo_tree(owner: str, repo: str, branch: str) -> str | None:
    """Fetch a GitHub repo into the Nix store; None when Nix or the network fails."""
    expr = (
        '(builtins.fetchTree { type = "github"; owner = %s; repo = %s; ref = %s; }).outPath'
        % (cli._nix_string(owner), cli._nix_string(repo), cli._nix_string(branch))
    )
    try:
        proc = subprocess.run(
            ["nix", "eval", "--impure", "--raw", "--expr", expr],
            capture_output=True,
            text=True,
            timeout=180,
            env=cli._nix_env(),
        )
    except Exception as e:
        logger.warning("Could not fetch %s/%s via nix: %s", owner, repo, e)
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        logger.warning("Could not fetch %s/%s via nix: %s", owner, repo, proc.stderr.strip()[-300:])
        return None
    return proc.stdout.strip()


async def _explore_github_raw_fallback(
    client: httpx.AsyncClient, owner: str, repo: str, branch: str, url: str
) -> list[dict[str, Any]]:
    """Fallback: try well-known module names via raw content API."""
    known = [
        "btop", "steam", "me3", "sunshine", "firefox", "discord",
        "radeon", "nvidia", "intel", "pipewire", "bluetooth", "kernel", "zram",
        "gdm", "stylix", "displays", "plm",
    ]

    modules = []
    for name in known:
        try:
            config_raw = await _fetch_raw_file(client, owner, repo, branch, f"modules/{name}/config.toml")
            icedos_raw = await _fetch_raw_file(client, owner, repo, branch, f"modules/{name}/icedos.nix")
        except Exception:
            continue

        if config_raw is None and icedos_raw is None:
            continue

        module_info: dict[str, Any] = {
            "repo": url, "dir": f"modules/{name}", "name": name,
            "description": "", "dependencies": [], "optionalDependencies": [], "defaults": {},
            "conditional": False, "evalMode": TEXT_MODE,
        }

        if config_raw:
            module_info["defaults"] = _defaults_from_text(config_raw, name)

        if icedos_raw:
            module_info.update(_parse_meta_from_icedos_nix(icedos_raw))

        modules.append(module_info)

    if modules:
        _repo_cache[url] = modules
    return modules


def explore_local_repo(repo_path: str) -> list[dict[str, Any]]:
    """Explore a local IceDOS module repo checkout — metadata only.

    Dependencies are evaluated (`defaults, unconfigured`: sibling TOML defaults,
    nothing loaded) rather than scraped; `evalMode` says which path was taken.
    """
    root = Path(repo_path)
    if not root.exists():
        raise FileNotFoundError(f"Local repo path not found: {repo_path}")
    return _scan_repo(root, f"path:{root}")


# --- Raw file access — actual source, not just metadata ---

def _resolve_repo_local_root(repo: str) -> str | None:
    """Local filesystem root for a `repo` arg, or None if it's an online GitHub ref.

    Accepts an absolute/relative local path, a 'path:...' prefix, or a 'github:' URL
    that has a `path:` override (core's is its flake input), which wins over GitHub.
    """
    if repo.startswith("path:"):
        p = repo[len("path:") :]
        return p if Path(p).exists() else None
    if repo.startswith("github:"):
        return _resolve_override_path(repo)
    return repo if Path(repo).exists() else None


def _safe_join(root: str, rel: str) -> Path:
    """Join `rel` under `root`, refusing paths that escape the repo root."""
    base = Path(root).resolve()
    target = (base / rel).resolve()
    if base != target and base not in target.parents:
        raise ValueError(f"path escapes repo root: {rel}")
    return target


def _path_candidates(path: str) -> list[str]:
    """Try `path` as given, then under `modules/`.

    Module `source`/`declaredAt` from the option index are module-root-relative
    (e.g. 'btop/icedos.nix') because the scanned store copy drops the source repo's
    `modules/` wrapper, while a source checkout has 'modules/btop/icedos.nix'. Accept
    either so those pointers are directly usable.
    """
    return [path] if path.startswith("modules/") else [path, f"modules/{path}"]


async def read_repo_file(repo: str, path: str) -> str:
    """Return the raw text of a single file in an IceDOS repo (local or online).

    Local/override repos are read from disk; a bare 'github:' ref is fetched from
    raw.githubusercontent.com. `path` may be repo-relative ('modules/btop/icedos.nix')
    or module-root-relative ('btop/icedos.nix'). Raises FileNotFoundError if absent.
    """
    local_root = _resolve_repo_local_root(_core_url(repo))
    if local_root is not None:
        for cand in _path_candidates(path):
            target = _safe_join(local_root, cand)
            if target.is_file():
                return target.read_text()
        raise FileNotFoundError(f"'{path}' not found in {repo}")

    owner, repo_name, ref = _parse_github_url(repo)
    branch = ref or "main"
    async with httpx.AsyncClient(timeout=30) as client:
        for cand in _path_candidates(path):
            content = await _fetch_raw_file(client, owner, repo_name, branch, cand)
            if content is not None:
                return content
    raise FileNotFoundError(f"'{path}' not found in {repo} (branch {branch})")


async def list_repo_tree(repo: str, subdir: str = "") -> list[str]:
    """List every file path in an IceDOS repo (local or online), optionally under `subdir`.

    Local/override repos are walked on disk (skipping .git); a bare 'github:' ref uses
    the GitHub trees API (recursive). Returns repo-relative paths, sorted.
    """
    local_root = _resolve_repo_local_root(_core_url(repo))
    if local_root is not None:
        base = Path(local_root).resolve()
        start = _safe_join(local_root, subdir) if subdir else base
        if not start.exists():
            raise FileNotFoundError(f"'{subdir}' not found in {repo}")
        skip = {".git", "__pycache__"}
        return sorted(
            str(rel)
            for p in start.rglob("*")
            if p.is_file() and not (skip & set((rel := p.relative_to(base)).parts))
        )

    owner, repo_name, ref = _parse_github_url(repo)
    branch = ref or "main"
    async with httpx.AsyncClient(timeout=30) as client:
        resp = await client.get(
            f"https://api.github.com/repos/{owner}/{repo_name}/git/trees/{branch}",
            params={"recursive": "1"},
            headers={"Accept": "application/vnd.github.v3+json"},
        )
    if resp.status_code != 200:
        raise FileNotFoundError(f"could not list {repo} (branch {branch}): HTTP {resp.status_code}")
    files = [item["path"] for item in resp.json().get("tree", []) if item.get("type") == "blob"]
    if subdir:
        pref = subdir.strip("/")
        files = [f for f in files if f == pref or f.startswith(pref + "/")]
    return sorted(files)


