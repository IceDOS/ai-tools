# IceDOS MCP Server

An [MCP](https://modelcontextprotocol.io) server that exposes the IceDOS ecosystem —
configuration, modules, options, and system operations — to AI agents. Built on
[FastMCP](https://github.com/jlowin/fastmcp).

## Running

Packaged as an IceDOS module (`icedos.nix`). Once the system is rebuilt it is
available as a toolset command:

```sh
icedos mcp serve      # start the server over stdio
icedos mcp serve --live   # tools without sandbox= edit the real config
```

The command sets `ICEDOS_CONFIG_DIR` to the active configuration root before
launching. Run directly for development:

```sh
ICEDOS_CONFIG_DIR=/path/to/config icedos-mcp-server
```

The server starts in sandbox mode. Every config, module, query, repo explorer, state,
`nix_eval`, `get_diff` and `rebuild` call, and every resource, runs on a temp copy of
the config (see Sandboxes below), and `rollback` and `gc` only accept `dry`. Only `--live` or `ICEDOS_MCP_LIVE=1` lets
calls reach the real config. No tool argument can switch modes. In sandbox mode nothing can write the live
`flake.nix` or `flake.lock`, core overrides included; a live server can override core alone (see `sandbox_override_repo`).

### Config discovery

The server locates the IceDOS config root by honoring `ICEDOS_CONFIG_DIR`, then
falling back to walking up from the working directory for a `flake.nix` root
(`config.toml` is **optional** — a root may be all `configs/*.toml` + `modules/`; the
walk-up also requires one of `config.toml`/`configs/`/`modules/` to skip unrelated flakes).
Config edits use `tomlkit` for round-trip preservation, and new tables are spaced with one
blank line between blocks to match the hand-written style.

## Capabilities

### Tools (52)

**Config**. The user config is the merged set of `config.toml` and every `*.toml` under `icedos.system.extraConfigs` (default `configs/`), recursively and sorted by top-level `order` (default 1000, lower first) then path, like core. Hidden `configs/.*.toml` load too but are gitignored. A file opts out with top-level `enable = false`. The server merges like core: tables recurse, arrays concatenate, and a scalar set in two files is an error. A broken TOML file is an error, not skipped. Every `extraConfigs` entry must be a relative dir inside the config root.

Paths read the merged view. A write lands in the file that declares the key, and a new key goes next to its nearest existing parent, else `config.toml`. `[N]` counts items across every file that adds to the array and edits the file holding item N. A final `[]` appends to the last file holding the array. Keys with dots go in quotes, e.g. `environment.etc."foo.conf".text`. A `file=` argument forces one file, and indices are then local to it.

Every write runs under a per-root lock and re-reads the merged config. On any failure, including a failed or crashed `validate` eval, the server restores every config file it touched and removes files it created.
- `get_config`: the merged config (whole or by `section`); `file=` reads one file
- `get_config_value`: one value by dotted path; `resolved=true` returns the effective option value and type from the index
- `set_config_value`, `delete_config_value`: `validate` (default on) evals the generated flake. Delete takes `path|value` to drop the first matching array item, searching files in load order, and removes a key from every file that declares it
- `list_repositories`: one row per repo, folded over all its entries by base url like core, with the files that list it, modules, fetch flags, patches, input-patches and any sandbox override. Core has no entry of its own, so its row (`files: ["flake.nix"]`) appears only while its flake input is overridden
- `add_repository`: appends an entry (`override_url`, `patches`, `input_patches`, `fetch_deps`, `fetch_optional_deps`); refuses a repo any file already lists, refs ignored
- `edit_user`: sets keys of `[icedos.users.<name>]`, each in the file that declares it
- `list_config_files`: every config file in load order with whether core loads it
- `set_config_file_enabled`: writes or removes a file's top-level `enable = false`
- `validate_config`: evaluates every option and module without building, like `icedos configuration validate`, and refreshes the search index
- Writes to a file with `enable = false` succeed with a warning, since core ignores that file

**Modules**
- `enable_module`, `disable_module`: match repo entries by base url (`github:o/r/ref` and `github:o/r` are one repo). Enable appends to the first entry unless any entry lists the module already. Disable removes it from every entry, and refuses a module that is only enabled as a dependency. Without `repo`, the owning repo comes from the index, and a name found in several repos is an error
- `module_graph`: forward deps and reverse dependents for a module

**Query and discovery**
- `search_options`, `search_modules`: relevance-ranked, paginated (`{total,count,offset,truncated,results}` with `limit`/`offset`)
- `get_option`: full option details and a paste-ready TOML snippet
- `get_module`, `list_modules`: module details or list (markers: ● explicit, ◐ dependency, ○ available)
- `nix_eval`: evaluates a Nix expression with the `icedos repl` bindings (`config`, `options`, `declared`, `pkgs`, `lib`, `icedosLib`, `inputs`; see `core/lib/repl-context.nix`). The eval is impure and unsandboxed and reads the generated `.state` flake, so `config` in a new sandbox is the live system's until its first full `rebuild` (`--dry` and `--genflake-only` keep nothing); `declared` shows sandbox edits at once

**Sandboxes**. A sandbox is a copy of the config root under `$TMPDIR/icedos-sandboxes-<uid>/<name>` (set `ICEDOS_SANDBOX_DIR` to move it). The base dir must be a 0700 dir owned by the server's user, not a symlink. The copy leaves out `.git` and the live `.state`, except `flake.nix`, `flake.lock` (so builds use the live pins) and the search index. A pristine copy of the config taken at creation, kept in `<base>/.meta/`, is the left side of every sandbox diff, so later edits to the live config never show as reverse hunks; the diff notes which live files changed since.

The config, module, query, repo explorer, state, input, `nix_eval`, `format_nix`, `get_diff` and `rebuild` tools take `sandbox=<name>`. Without it they use the server's default sandbox, which the server creates on first use and deletes on exit (also on SIGTERM and SIGHUP) when it has no changes. If something else deletes the default sandbox, the next call fails once with that news instead of quietly starting over. Resources read the same root as a call without `sandbox=`. In live mode, a call without `sandbox=` uses the real config. The sandbox choice applies per call, so agents sharing one server can each use their own sandbox.
- `sandbox_create`: copies the live config into a new sandbox, with a random name unless you pass `name`
- `sandbox_list`: the server mode, its default sandbox and every sandbox with path, source, creation time and repo overrides (core's included)
- `sandbox_diff`: unified diff of the sandbox's edits (`a/` as copied, `b/` the sandbox), ready to review or apply
- `sandbox_inputs_diff`: flake input revs that differ between the sandbox and the live config, in `flake.lock` and `.state/flake.lock`
- `sandbox_delete`: removes a sandbox and its snapshot; `gc` frees the store paths its builds made
- `sandbox_override_repo`: builds a configured repo, or core itself, from a local checkout inside a sandbox (`repo` url or name, `path` to the checkout, empty `path` clears). A repo override goes to `configs/.icedos-mcp-overrides.toml` in the sandbox, one entry per exact url the config uses for that repo. Core loads that file like any other config, while `sandbox_diff` and every config write skip it. An `overrideUrl` for the same url in a file that loads earlier still wins, and the result warns about it. Repos the config does not list are refused. Core is the config flake's `inputs.icedos.url`, so `repo: "core"` rewrites that line in the sandbox's `flake.nix` and snapshots the original `flake.nix` and `flake.lock` as bytes in the sandbox meta. Clearing writes both back, since a switch re-locks the whole `icedos` subtree and re-locking `github:icedos/core` later would take HEAD. A lock change made while overridden is discarded with the restore, and `sandbox_diff` shows neither file change. On a live server the same tool overrides core only (a repo override still needs a sandbox), which is the user's call: it rewrites the live `flake.nix` and keeps the originals in `$XDG_STATE_HOME/icedos-mcp/core-override/<hash of the config root>`, outside the config repo and its `.state` (rebuilds regenerate that). A `path:` url set by hand is saved as the original, and clearing with no saved override changes nothing
- `vm_build`: builds a test VM from the sandbox config and returns a tool-agnostic launch command (`script`, `launch` with argv/env/cwd, `ssh` port and ephemeral key, `login` credentials, `disk_dir`, and next-step `hint` for configured desktop tools). Allocates secondary SSD disk space via `storage_pick`, injects VM-only credentials and autologin into `configs/.icedos-mcp-vm.toml` (skipped by `sandbox_diff`), and runs `icedos rebuild --build-vm`. `user` picks the login user (default: first normal user), `ssh` enables port forwarding on 127.0.0.1, `gl` enables Virgl GPU acceleration. Does not launch the VM
- `vm_cleanup`: stops a test VM (kills its QEMU PID only after verifying cmdline and disk dir), deletes its disk directory and qcow2 from secondary storage, unlinks build GC roots, and removes `.icedos-mcp-vm.toml`. Idempotent

**System**
- `rebuild`: `icedos rebuild --build`, which never switches; inside a sandbox it adds `--dir <sandbox>`, which skips hooks and generation records. Flags go through an allowlist: `--dry`/`-n`/`--dry-run`, `--genflake-only`, `--update*`, `--update-repos-select`, `--update-state-inputs`, `--update-except`, `--lock-only` (no `--build` added), `--build-vm`, `--github-token-path`. Live mode only: `--boot`, `--builder` (nh copies the result back, which needs a trusted remote user), `--target`, `--update-hooks`, `--nh-args`, `--build-args`. Refused: `--dir`, `--run-vm`, `--ask`, `--github-token`. `logs=true` returns the full log with `--show-trace`. A successful build reports its store path. The build dir under `/tmp/icedos-build-*` keeps a `result` GC root until `icedos gc`
- `get_diff`: in a sandbox, its diff like `sandbox_diff`; live, how the config differs from the one that built the running system
- `rollback`: roll back to a previous generation (`dry` for a plan-only run; live mode only otherwise)
- `gc`: free disk: Nix store, home-manager profiles, temp build dirs and `.state/.cache` snapshots (`days`/`generations` retention overrides, `dry` preview); live mode only unless `dry`
- `doctor`: `icedos status`, the dashboard and health checks
- `list_inputs`: inputs pinned in `.state/flake.lock` with rev and age
- `diff_generations`: config diff between two generations
- `config_history`: `icedos configuration history`, the generation table as JSON, or one generation's config diff against the live config

**Packages**
- `list_packages`: installed packages
- `run_package`: `icedos pkgs run`, with `args` for the binary and `insecure` (blocking; `timeout` configurable)
- `pkgs_build`: `icedos pkgs build --path <package.nix>`, returning the store path, or the output of `run=<binary>` with `args`
- `format_nix`: `icedos nixf` on a file or dir; in sandbox mode it refuses paths inside the live config

**Builds and storage**. Hosts come from `icedos.ai-tools.mcp-server.build.hosts` (ssh destinations in priority order, `"local"` placing this PC, first when absent), with `minFreeGb` and `pressureLimit` as thresholds. Drives come from `icedos.ai-tools.mcp-server.storage.drives` (mount = `random` or `sequential`), ordered by `storage.priority` (mounts and `"host"` for the host store, host first when absent, unlisted mounts last), with `reserveGb`, `largeGb` and `maxFlakeCopyMb`. The module writes both sections to one JSON file and passes its path in `ICEDOS_MCP_SETTINGS`. Hosts publish `/etc/icedos/mcp-settings.json` when the `mcp-server` module is enabled there; without it a host uses only its host store. The remote users need not be trusted. The server creates and deletes files only under `<mount>/ai-dump/`, and on hosts under `<mount>/ai-dump/` or `/tmp/icedos-mcp-<user>/` when `build.remoteExec` is on.
- `build_hosts`: probes this PC (`nproc`, `/proc/loadavg`, `df /nix/store`, `/proc/pressure/{cpu,io}`) and each host over ssh with the same fixed command, then picks `local` or a host. This PC is busy when its 1 minute load exceeds its cores or a `some avg10` exceeds `pressureLimit`, and qualifies when it is not. A host qualifies when its load is below half its cores and it has `minFreeGb` plus `need_gb` free on `/nix/store` (or a qualifying random drive with room). Among qualifying machines the one with the fewest running builds from any of this user's servers wins (lease files under `<sandbox dir>/.builds/`), then the earliest in `build.hosts`. This PC never gets a lease count, since its load shows its builds
- `nix_build`: `nix build --no-link --json <installable>`, locally, in a drive store (`--store <mount>/ai-dump/nix-store`) or with `--eval-store auto --store ssh-ng://<host>` (or `ssh-ng://<host>?remote-store=<dir>`). `host` is `auto`, `local` or a configured host; other hosts are refused. `store` is `auto`, `host` or a configured mount, here or on the host. `auto` takes the first fit in `storage.priority`. The host store fits when `need_gb` is under `largeGb` and leaves the store filesystem (`/` or remote `/nix/store`) above `reserveGb`; an SSD fits when it has room, and among SSDs of one rank the one that already has a store wins, else the one with the most room. With no SSD room, the host store takes any build `/` has room for. Outputs of a remote build stay on the host, and the server records every path the log shows arriving there (copied or substituted paths, built `.drv` files and their outputs), never paths the host already had. In a drive store it also records the result's own paths, and the result gives each output's on-disk path and a `nix shell --store` command. A local flake goes through `flake_preflight` first and is refused over `maxFlakeCopyMb` unless `allow_copy=true`; its source copy (from `nix flake metadata --json`) is recorded in the eval store, the drive store or the host store
- `shell_run`: runs `command` with `nix-shell <drv> --run`. The `.drv` comes from `nix-instantiate` of a `mkShell` over `packages` (`<nixpkgs>`, unfree allowed, `insecure` optional) or `nix path-info --derivation` of a `flake` devShell (`#devShells.<system>.default` without a fragment, after `flake_preflight`), always evaluated here. `host` is `auto`, `local` or a configured host; a host needs `build.remoteExec`, and without it `auto` stays local. Locally it runs in `cwd`; `need_gb > 0` adds a `storage_pick` dir `<mount>/ai-dump/shell-run-<key>` as `$ICEDOS_SCRATCH` with `TMPDIR` inside. On a host it uses `<mount>/ai-dump/shell-run-<key>` on the host's drives (falling back to `/tmp/icedos-mcp-<user>/<key>`) with `{src,tmp,scratch}` (`<key>` hashes `cwd`) and refuses when that has less than `need_gb` free, `nix copy`s the `.drv` closure and this PC's rsync there (`--substitute-on-destination`, recording what it sent), rsyncs `cwd` into `src` with `--delete`, `.gitignore` filters and no `.git` or result links, then runs `setsid -w` over ssh with the pid file in the work dir. A timeout or cancel kills that process group. `fetch` rsyncs paths back into `cwd` after a successful run
- `build_cleanup`: `nix store delete --store <store>` on the recorded paths of one host (`target=<host>` cleans its host and drive stores), one drive, `host` (flake source copies in the host store) or all of them, in rounds so a path goes after everything in the set that references it. For a host or all targets it also deletes the `shell_run` work dirs. A path still alive stays recorded for a later call. `gc=true` also runs `nix store gc` on the drive stores; it counts paths that running programs use from the host `/nix/store` as alive, because a drive store shares their names. The server also runs the delete on exit
- `storage_pick`: the drive with `need_gb` free above `reserveGb` (takes `host=` for a build host's drives), preferring the asked `io` kind, then `storage.priority`, then the most room; `project` creates `<mount>/ai-dump/<project>/`
- `storage_status`: free space on the host store and every drive (takes `host=` for a build host), and `du` of each `ai-dump` entry
- `flake_preflight`: what evaluating a local flake copies into the store. A `path:` flake, or a dir outside git, copies the whole dir (`du --apparent-size` of its entries, symlinks skipped), and the result lists the largest and heavy entries (`node_modules`, `.direnv`, disk images, archives). A git flake copies the tracked files of the whole repo (`git ls-files`), and the result lists untracked files the flake cannot see. `verdict` is `refuse` over `maxFlakeCopyMb` or without a `flake.nix`
- `gc_roots`: `nix-store --gc --print-roots` without `/proc`, `/run`, `/nix/var`, `/root`, profile, home-manager and `.cache/nix` roots, each with `kind` (`result`, `temp`, `direnv`, `other`), the closure size, and `removable` (only under home, `/tmp` or an `ai-dump` dir)
- `nix_cleanup`: unlinks roots that `gc_roots` lists as removable, then runs `nix store delete` on targets no other root holds. `collect=true` runs `nix store gc` on the host store. It never deletes generations

**Repo explorer** (follows the active root's `path:` overrides, sandbox overrides and core's `flake.nix` input included; `core` is a valid `repo`)
- `explore_repo`: inspect a module repo (local override first, else a Nix-store fetch, then GitHub API)
- `explore_local_repo`: inspect a local repo checkout
  Both evaluate each module's `meta` (sibling TOML defaults, nothing loaded) so `meta = { ... }`,
  `lib.optionals cfg…` and `loaded:`-gated deps resolve to real lists; per-entry `evalMode` says
  `defaults, unconfigured` or `text-fallback`
- `list_repo_tree`: every file path in a repo, local or online
- `read_repo_file`: raw source of one repo file; `offset`/`limit` for a line slice

**System info**
- `get_system_info_tool`: hostname, kernel, uptime, generation, store space
- `get_generations_tool`: generations with dates and the config snapshot that built each
- `list_state_files`: files and dirs under `.state/` (`subdir` to narrow)
- `read_state_file`: raw contents of one `.state/` file; `offset`/`limit` for a line slice

### Resources (7)

`icedos://config`, `icedos://config/files`, `icedos://options`, `icedos://modules`,
`icedos://generations`, `icedos://system-info`, and the templated
`icedos://repo/{url}` (URL is percent-encoded, e.g. `icedos://repo/github%3Aicedos%2Fapps`).

### Prompts (4)

`configure_module`, `troubleshoot`, `add_application`, `icedos_overview`.

## Layout

```
mcp-server/
  flake.nix          # IceDOS module scan entry point
  icedos.nix         # packages the server, wires the `icedos mcp serve` command
  src/
    pyproject.toml   # hatchling build; package = icedos_mcp
    icedos_mcp/
      server.py      # tool/resource/prompt definitions (FastMCP)
      config.py      # config read/edit across config.toml + configs/*.toml (tomlkit round-trip)
      config_files.py # config file-set enumeration, strict merge, path location (mirrors core)
      config_path.py  # dotted-path tokenizer ([N], [], quoted keys)
      cli.py         # subprocess wrappers for the icedos CLI
      build_hosts.py # Nix builds on remote hosts or drive stores: pick, build, clean up
      storage.py     # secondary drives: pick one, drive stores, ai-dump sizes
      settings.py    # build and storage settings from ICEDOS_MCP_SETTINGS
      modules.py     # repo/module exploration
      sandbox.py     # throwaway config copies for isolated edits and builds
      system.py      # system info & generations
      prompts.py     # prompt templates
```

## Development

```sh
cd src
python -m build --wheel --no-isolation   # build a wheel (hatchling)
python -m py_compile icedos_mcp/*.py      # quick syntax check
```

Run the test suite from the repo root (requires a Python with `tomlkit`; e.g. a venv):

```sh
PYTHONPATH=src python -m unittest tests.test_cli tests.test_sandbox tests.test_config -v
```

After editing any `.nix` file, format the tree from the IceDOS root with `icedos nixf .`.
