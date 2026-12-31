# AGENTS.md — IceDOS **ai-tools**

> Utilizes the **IceDOS** framework. The full bible — module structure, config flow,
> the `icedos rebuild --build` test loop, `validate.*` helpers, dep loading — lives in
> **core**: <https://github.com/IceDOS/core/blob/main/AGENTS.md> — this file only
> covers what is specific to **ai-tools**.

## Non-negotiable rules (full detail in core)
- Build/test only via the `icedos` CLI — **never `sudo nixos-rebuild`**.
- **Never** `git commit/stash/reset/pull` — the user manages git.
- Every option uses a `validate.*`/`mk*Option` helper; **no untyped options**.
- Option-path segments that hold other options are **kebab-case** (`agent-bridge`); only leaf value keys are camelCase (`remoteLookup`).
- A module's `config.toml` defaults must mirror its `icedos.nix` defaults.
- Format with `icedos nixf .` after editing any `.nix`.

## Purpose
AI agents, local model servers and their glue: `claude-code`, `antigravity`, `pi-agent`, `opencode`, `freebuff`
(agents), `llamacpp`, `ollama` (model servers),
`mcp-server` (`icedos mcp serve`), one module per MCP server (`aws-mcp`, `basic-memory-mcp`,
`chrome-devtools-mcp`, `context7-mcp`, `ddev-mcp`, `kwin-mcp`, `nixos-mcp`, `opencart-mcp`, `pagespeed-insights-mcp`, `plesk-mcp`, `rea-mcp`,
`signal-mcp`), `mcp-gateway` (one local HTTP server in front of the shared MCP servers),
`alimit` (usage limits for every agent and provider),
`ai-accounts` (several accounts per agent), `agent-launch` (fzf agent picker) and
`code-intelligence` (per-language LSP skills).

## Namespace
Every option here lives under `icedos.ai-tools`, grouped by kind: `mcp.*` (the gateway and the MCP
servers), `agents.*` (the four agent modules plus the shared `agents.pool`/`agents.views`), and
`integrations.*`, next to the shared `rules`, `skills.pool` and `plugins.pool`. Each module owns one
attrset (`icedos.ai-tools.mcp.rea`, `icedos.ai-tools.agents.pi-agent`, `icedos.ai-tools.integrations.alimit`, ...).

## Layout
`modules/<category>/<name>/{icedos.nix,config.toml}`; `flake.nix` exposes them via
`icedosLib.scanModules { path = ./modules; filename = "icedos.nix"; }`, which recurses, and
`meta.name` (not the folder) names the module. The categories are `agents` (antigravity,
claude-code, pi-agent, opencode, freebuff), `models` (llamacpp, ollama), `mcp` (one folder per MCP server: icedos-mcp, whose module name is `mcp-server`, and
aws, basic-memory, chrome-devtools, context7, ddev, kwin, nixos, opencart, pagespeed-insights, plesk, rea, signal, each named
`<folder>-mcp` except `kwin-mcp`; gateway, whose module name is `mcp-gateway`; `mcp/lib` holds their
shared Nix helpers) and `integrations` (agent-launch, ai-accounts, alimit, code-intelligence).
`modules/default` loads whenever the repo is listed and owns the shared options.

## Shared options (`icedos.ai-tools.*`)
- `icedos.ai-tools.rules` — name = markdown. pi-agent writes them all to
  `<dataDir>/APPEND_SYSTEM.md`, which pi appends to every system prompt,
  antigravity writes `~/.config/gemini/rules/<name>.md`, `claude-code` sets
  `programs.claude-code.rules` (mkDefault per entry), and opencode concatenates them into
  `programs.opencode.context`.
- `icedos.ai-tools.skills.pool` — name = full SKILL.md. Lands in the shared on-disk tree at
  `${config.xdg.dataHome}/icedos/agents` (`~/.local/share/icedos/agents`) containing `global/`,
  `per-agent/<agent>/` and `view/<agent>/skills/` (merged global + per-agent, per-agent wins,
  minus that agent's `excludeSkills`). The whole root is one store derivation (`agents.dir`)
  linked by one Home Manager `xdg.dataFile."icedos/agents"` entry, so rebuilds swap it
  atomically and removed entries vanish. Fan-out: antigravity, Claude Code and opencode link
  per entry into `view/<agent>/skills/<name>` (never a whole-dir link; user-installed skills
  live in `~/.claude/skills`), while pi-agent lists `view/pi-agent/skills` in `settings.json`.
  Claude marketplace plugins stay per user in HM scope.
- `icedos.ai-tools.plugins.pool` — name = store path. Global plugin storage, not auto-loaded;
  agents load only the global plugins listed in `agents.pool.<agent>.globalPlugins`.
- `icedos.ai-tools.agents.pool.<agent>` — `{ skills, plugins, globalPlugins, excludeSkills }`
  for `claude-code`, `antigravity`, `opencode`, and `pi-agent`. The declared defaults are empty;
  each agent module publishes its own from its options
  (`claude-code.{skills,excludeSkills}`, `antigravity.{skills,excludeSkills}`,
  `opencode.{skills,excludeSkills}`, `pi-agent.skills.{extra-builtin,exclude}`), so set those,
  not the pool. Skill modules
  (`superpowers`, `ponytail`, `unslop`) pin upstream release tags in `source.json` via an
  `update.sh` updater, and set `agents.pool.<agent>.{globalPlugins,excludeSkills}` under
  `lib.mkIf (has ...)` inside one `agents.pool` attrset (a shallow `//` across agents drops all but
  the last). `icedos.ai-tools.agents.views.<agent>.skills` (internal read-only) exposes the computed
  list of view skill names for agent modules to link per entry.
- `icedos.ai-tools.llm-agents.agents` — agents (`claude-code`, `antigravity`, `opencode`, `pi-agent`, `freebuff`), or
  `"all"` for every enabled one, whose package comes from `github:numtide/llm-agents.nix`; default `[]`, and the `llm-agents` input exists only while it is not empty.
  `modules/default/llm-agents.nix` overlays them under the nixpkgs names and fixes their shape: agy keeps `agy` as its
  process name, and pi is built for Node with the `pi-monorepo` layout, since the pi patches cannot edit a Bun binary.
- State ledgers: pi-agent tracks `.icedos-settings-paths.json` (drops removed settings paths) and
  `.icedos-packages.json` (uninstalls removed npm packages `--offline`); opencode tracks
  `.icedos-npm-plugins.json` (prunes removed npm cache dirs). User-added entries are never touched,
  and the first run deletes nothing.
- Non-agent modules (`llamacpp`, `ollama` and the `mcp` modules) have a `skills`
  option that adds to `icedos.ai-tools.skills.pool`, so a skill ships with the module it documents.
- `icedos.ai-tools.mcp.servers` — name = `programs.mcp.servers` entry. `default` gives every hm
  user these servers (mkDefault per entry, so a same-named `programs.mcp.servers` entry wins),
  which every agent module reads, and writes `/etc/mcp/servers.json` (`{"mcpServers": ...}`,
  remote ones with `type = "http"`) for agents outside Home Manager.

## MCP modules
- Each one packages its server as a real derivation, puts it on the system PATH, registers it
  in `mcp.servers` under the server name agents already use (`basic-memory`, `chrome-devtools`,
  `aws-mcp`, `context7`, `ddev`, `icedos`, `kwin-mcp`, `nixos`, `opencart`, `pagespeed-insights`, `rea`, `signal-mcp`) and ships
  its skills. `plesk-mcp` instead registers one `plesk-<name>` entry per `servers.<name>`, and its
  wrapper sources the credentials from `PLESK_ENV_FILE`, so they stay out of the store.
  `opencart-mcp` sources `OPENCART_ENV_FILE` (`envFile`) the same way, and
  `pagespeed-insights-mcp` reads `GOOGLE_API_KEY` from `GOOGLE_API_KEY_FILE` (`apiKeyFile`).
- Every module with a local process also declares `gatewayMode` (`global`, `per-agent` or `stdio`) in its
  own `config.toml`, with a one-line reason, and mirrors it to
  `icedos.ai-tools.mcp.gateway.modes.<server>` (as a `lib.mkDefault`, so a user value wins) where it
  registers the `mcp.servers` entry. `context7-mcp` is a remote url, so it has none; `plesk-mcp` applies
  one mode to every `plesk-<name>` it registers.
- A `mcp.servers` entry may carry `agents = [ ... ]`. A non-empty list scopes it: it stays out of
  `programs.mcp.servers` and `/etc/mcp/servers.json`, and only those agents pick it up, from
  `mcp.servers-for.<agent>` (read-only, internal, gateway url already resolved). Empty means every
  agent, and an agent name that does not exist asserts at eval.
- Skills that upstream ships come from the package source: `upstreamSkills` lists the names,
  `lib/upstream-skills.nix` reads `SKILL.md` and appends `references/*.md`. They read
  `${package.src}` (`pkgs.context7-mcp.src` for context7), an IFD that only needs the fetch,
  so skills always match the packaged version. basic-memory builds from its GitHub release
  for this, since its wheel leaves out `skills/`. The module's own `skills`
  replaces an upstream skill of the same name. `opencart-mcp` has no upstream skills; its
  `shippedSkills` reads the same layout from its own `skills/` folder (`opencart-extension`).
- `aws-mcp` runs the AWS proxy from `github:aws/mcp-proxy-for-aws` as the shared `aws-mcp` server and installs
  the plugins in `plugins` from `github:aws/agent-toolkit-for-aws` for Claude Code only, since their skills ship
  scripts that the text-only shared `skills` pool would lose. `package.nix` removes each plugin's uvx `aws-mcp`
  entry and points its hooks at a store Python.
- `lib/python.nix` is Python 3 with the MCP Python SDK 2.x from pinned wheels, used by
  `kwin-mcp`, `basic-memory-mcp` and `aws-mcp`; `basic-memory-mcp` adds the FastMCP release it pins on top.
  `aws-mcp` bumps nixpkgs' FastMCP to 4.x and the deps whose floors nixpkgs trails, each only while
  nixpkgs is older, and `check-deps.py` fails its build on any unmet requirement in the closure.
  `lib/python-mcp1.nix` pins the SDK back to 1.x for `mcp-server`, `opencart-mcp`, `plesk-mcp`
  and `signal-mcp`. nixpkgs ships SDK 2.x, which marks its FastMCP 3.x broken.
  `lib/python-bin.nix` runs an entry point through `python.withPackages`, since kwin-mcp
  re-runs `sys.executable -m kwin_mcp.*` and needs its packages in the child.
- `rea-mcp`, `ddev-mcp` and `pagespeed-insights-mcp` build the npm tarball with `package-lock.json` generated from the trimmed
  `package.json` their `postPatch` writes (rea drops frida, ddev drops its build tools). Each `update.sh` regenerates the lock
  with the same jq trim, so keep the two filters identical.
- Pins not in nixpkgs live in JSON next to the package: `source.json` per server and
  `lib/python-sdk.json` for the SDK wheels. Each has an `update.sh` (`lib/update-python-sdk.sh`
  for the SDK) and an `update-<module>.yml` workflow over `module-update.yml`. kwin-mcp, opencart-mcp and
  signal-mcp track upstream `main`, which runs ahead of their tags; basic-memory follows its
  latest release and the exact FastMCP version its `pyproject.toml` pins.

- `mcp-gateway` serves the stdio servers over streamable HTTP from one per-user service
  (`systemd.user.services.icedos-mcp-gateway`, `graphical-session.target`), so agents connect instead of
  each starting a copy. It names no servers itself: it reads `icedos.ai-tools.mcp.gateway.modes`, which
  each MCP module fills in from its `gatewayMode`. `global` keeps one child for every agent, `per-agent`
  one child per MCP session, and `stdio` (the default, and the only choice for remote-url servers)
  leaves the entry alone. `default` turns each routed registry entry into `{ type = "http"; url = ...; }` from
  `icedos.ai-tools.mcp.endpoints` (mkDefault per entry, port `7800`, alias `icedos-mcps` added to
  `networking.hosts` for 127.0.0.1), and the daemon spawns the registry's own `command`/`args`/`env`,
  so routing never touches a module. `mcp.gateway.modes` is a normal option, and a module's value is only
  a default, so a user config routes its own server — or flips a shipped one — without a module:
  ```toml
  [icedos.ai-tools.mcp.servers.my-server]
  command = "my-server"
  args = [ "serve" ]

  [icedos.ai-tools.mcp.gateway.modes]
  my-server = "per-agent"
  rea = "per-agent" # ships as stdio
  ```
  Only what `mcp.servers` registers is routed: entries added straight to `programs.mcp.servers` (per hm
  user) stay outside the gateway.
  A mode naming a server nothing registers (a module name like `rea-mcp` instead of `rea`, say), or a
  non-`stdio` mode on a url entry, fails the build with an assertion instead of being dropped silently.

## Agent registry
`agent-launch` owns `icedos.ai-tools.integrations.agent-launch.agents.<name>` (`command`, `label`,
`resumeArgs`, `locator`) and the `agent-launch` fzf picker. Every agent module lists it in
`meta.dependencies` and registers itself there. Don't set `zed.terminalInitCommand` from an
agent module: zed's agent bridge extends agent-launch and reads this registry.
With `relayIds`, it injects a fresh `AGENT_RELAY_ID` and prints a startup banner; it skips the banner on resume flags (`-r`, `--resume`, `-c`, `--continue`, `--conversation`, `--session`).

## Cross-repo checks
`zed` stays in `apps`, so `hasModule` calls for it pass `url = "github:icedos/apps"`
instead of `repoUrl`.

## Test a change to this repo
Point this repo's `overrideUrl` at the local checkout in the config root
(`path:/home/ice/Projects/icedos/ai-tools`), then `icedos rebuild --build`.

## Notable modules / gotchas
- `freebuff`: the prebuilt binary that the `freebuff` npm launcher downloads from codebuff.com, pinned in
  `source.json` from the launcher's `binaryChecksums` (`update.sh`), so it never self-updates. A store
  `rg` sits beside the binary, which otherwise unpacks its own into the user's cache. It registers itself in
  agent-launch. State stays in `~/.config/manicode`. It has no hooks or turn-end signal, so `title_proxy.py`
  reads prompts from its `Freebuff: <prompt>` title and tells work from idle by redraws that no input explains.
- `pi-agent`: upstream pi (`pkgs.pi-coding-agent`) wrapped to use `$XDG_CONFIG_HOME/pi-agent`
  (`settings.dataDir`) and to refuse `pi update`. Nix owns `mcp.json` (from `programs.mcp.servers`,
  `timeout = settings.mcpCallTimeout`) and `APPEND_SYSTEM.md`, so `pi mcp add` cannot write there;
  add servers to `icedos.ai-tools.mcp.servers` instead. Activation (`lib/seed.sh`) merges the managed
  keys into pi's `settings.json` and replaces each `settings.providers` entry in `models.json`, keeping
  everything else pi wrote. `auth.json` is never written; sign in with `/login`.
  Extensions are store paths listed in the managed `settings.json` `extensions` key, in order:
  `extensions.builtin` (pi's examples, by name), the shipped cost-footer (behind `meters.cost`), context-cap
  (behind `context-window-cap.enable`), rate-limit-hook (when `hooks.rateLimit` or `vpn-rotate` is set), opencode-free (behind `extensions.opencodeFree`), view-image (behind `extensions.viewImage`), vpn-row (with the `vpn-rotate` module, which also adds a `hooks.rateLimit` entry) and terminal-title (behind `terminal-title.enable`), then `extensions.inline` by name. terminal-title owns the terminal title, so `patches/pi-terminal-title-noop.mjs` blanks pi's own `updateTerminalTitle` in the package (there is no setting for it) and the extension writes only on change.
  The shipped ones live in `per-agent/pi-agent/plugins/pi-agent-extensions` and `settings.json` lists
  those by stable path: they import each other by relative path, so a per-file store path would break them.
  `lib/extensions.nix` holds the `bundleScript`/`bundlePaths` helpers that build and address the directory; an
  entry with `load = false` is copied but left out of `settings.json`. `extensions/free-models.ts`, which
  the others import, is such an entry.
  `extensions/free-models.ts` is the single manifest for opencode Zen's free models: the provider
  table, the cost-footer's rate-limit pools, and the parser/cache the runtime resolves through, so the
  provider list and the pools cannot drift apart. Nothing is compiled in: there is no seed table, so at
  launch opencode-free registers only what the last successful fetch cached in
  `<dataDir>/opencode-free/models.json`, and registers nothing at all when that cache is missing or
  unreadable. It then resolves `https://opencode.ai/inference/openai/v1/models` (the public catalog,
  filtered by `parseServedModels`; a nix build cannot fetch it) and publishes the result, announcing a
  changed table with a warning. A failed resolve is never silent: the error goes to stderr and to a
  `notify(..., "error")` queued for the first session, the cached table stays if there was one, and if
  there was not, the picker simply has no free models until a later session retries and succeeds.
  `PI_OPENCODE_FREE_CATALOG=off` disables the catalog entirely, `PI_OPENCODE_FREE_CATALOG_TTL_MS`
  (12h) bounds when a launch resolves again, and `PI_OPENCODE_FREE_MODELS_URL` points the resolve at
  another endpoint. `stalePools()` warns when a pooled model is no longer served, so a retired model
  cannot sit in a bucket nothing burns. Requests copy opencode's wire shape (header names and
  order, body key order, a per-prompt trace; compared with 2.7.0), but sessions, the project hash and traces stay per
  process and change on every rotation, and OpenCode's title request inside the session is not copied (terminal-title
  sends its own, under its own session), so nothing links requests across rotations. Bodies are gzipped in the bun
  child and tools carry `strict: false`, both as opencode sends them. llamacpp
  adds `inline.llamacpp-lifecycle` and alimit adds `inline.alimit` with `mkDefault`. pi-clm's other
  `PI_CLM_*` env goes into the wrapper as `--set-default`. Check sources with `tests/typecheck.sh`.
  `packages` entries go into settings.json `packages` and pi installs them, with `npmCommand` set to
  a store npm; activation keeps `pi install` entries and drops only those listed in
  `<dataDir>/.icedos-packages.json`. pi-ghost-text-x (`extensions.ghost-text`), rpiv-ask-user-question
  (`extensions.ask-user-question`), rpiv-todo (`extensions.todo`, which drops `todo` from
  `extensions.builtin`) pi-markdown-preview
  (`extensions.markdown-preview`) and pi-web-access (`extensions.web-access`), all on by default, pi-clm (`extensions.context-language-models`) and
  pi-rlm (`extensions.recursive-language-models`) are such packages, appended after `packages` and unpinned unless their
  `version` is set. New default packages get an `enable` and `version` option and an `optionPackages` entry. pi loads the `extensions` list first, then packages, then its built-in extensions (codemode, MCP). With `steering = ""`
  the wrapper points `PI_CLM_STEERING` at the brief inside pi's npm dir, and pi-rlm gets
  `PI_RLM_PYTHON`, `PI_RLM_MAX_DEPTH` and `PI_RLM_MAX_PARALLEL`. The wrapper and its npm shim patch the installed pi-clm and pi-rlm
  through `lib/apply-patch.sh`, which applies a patch whole or not at all and warns at every start while one does not fit:
  `patches/pi-rlm-child-extensions.patch` loads `PI_RLM_EXTENSIONS` into `rlm()` children, and
  `patches/pi-rlm-mode.patch` reads `--rlm` at session start, starts in RLM mode when `PI_RLM_AUTOLOAD=1` (`recursive-language-models.autoload`), and in RLM mode swaps only pi's built-in coding tools for ipython, keeping extension and MCP tools, their guidelines, pi-clm's guidance and pi's skills list (pi drops it when read and bash are inactive).
  When bumping its `vN` marker, add a comment line for the new one and keep the older ones (one marker per line): wrappers of still-running
  sessions share the npm dir and re-patch or delete a copy without their own marker.
  Both this patch and `patches/pi-clm-prompt-section.patch` edit `event.systemPromptOptions` and never return `systemPrompt`: a returned
  prompt replaces the whole one, so `APPEND_SYSTEM.md`, AGENTS.md files and the MCP server list never reach the model. `rlm()` children
  (depth > 0) get only what the parent passes.
  `patches/pi-rlm-child-log.patch` (after the child-extensions one) appends each `rlm()` child's JSONL stream, framed by
  `rlm_child_start`/`rlm_child_end` records, to `$PI_RLM_CHILD_LOG_DIR/<id>.jsonl`; nested children inherit the dir and record
  their parent through `PI_RLM_CHILD_ID`. The shipped `rlm-children.ts` (`recursive-language-models.childViewer`) sets that dir
  to `<dataDir>/pi-rlm/children/<session id>`, shows running children below the editor and opens transcripts with `/rlm-children`.
  `patches/pi-rlm-batch.patch` adds `rlm_batch(prompts)` to the kernel: one `rlm_batch_request` that `kernel.ts` fans out to
  at most `recursive-language-models.maxParallel` children at once (upstream `rlm()` stays serial), the same call agy and opencode get.
  Bump each patch's `v<N>` marker on every change; the wrapper removes an older patched copy so pi reinstalls it.
  The shipped `view-image.ts` (`extensions.viewImage`, on by default) adds a `view_image` tool that runs pi's read on image
  files only. RLM mode drops only pi's built-in tools, and `rlmCoreExtensions` passes the tool to `rlm()` children, so vision
  models can view local images in every mode; it rejects text files so RLM mode still reads them through ipython. Prefer an upstream pi package in `packages` over a new
  shipped extension; ship code here only when no package does the job.
  `hooks.rateLimit` entries run their `command` when a listed provider's error has one of their
  `errorKinds` (`usage_limit` covers pi's non-retryable account limits). At most one hook runs per
  prompt, and on exit 0 `rate-limit-hook.ts` rewrites the error so pi's own retry fires.
  With the `vpn-rotate` module enabled, a rate-limit hook runs `vpn-rotate` for the providers in
  `extensions.vpn-rotate.providers`, only opencode-free's bun child rides the tunnel (from `mode`/`proxy` in
  `$XDG_RUNTIME_DIR/vpn-rotate.json`), and pi-agent adds `PI_CODING_AGENT_DIR` to the daemon unit so its
  probe finds the cached catalog. `extensions.vpn-rotate.maxRetries` sets the retries per prompt for
  rate-limit hooks; 0, the default, means no limit. When every matching hook fails, the hook switches to the next of
  `extensions.vpn-rotate.fallbackModels` (empty: no switch, the error stands), skipping models this prompt already
  tried, and pi retries on it; `fallbackReturn` (`prompt`, `stay` or a duration) decides when it switches back, and only while
  the session is still on the fallback.
  `skills.codeReview` ships `skills/code-review` when pi-rlm is on, and `skills.opencodeFreeReview` adds
  `skills/opencode-free-review` when code-review and opencode-free are on too. `meters.speed` adds the tok/s readout to the cost
  footer. `includeInIcedosGc` prunes `sessions/*/*.jsonl`, pi-rlm snapshots and child logs older than `sessionRetentionDays`, and skips
  the run while any pi of the user is running, since resuming a session does not touch its mtime.
  With kde's `vigor` module, unset `meters.power` values come from vigor's tariff, `gpuIdleWatts` and `windows`.
  `agent-launch` registers locator `pi-agent`, which zed's bridge resolves from pi's per-cwd session dirs.
- `antigravity`: owns `icedos.ai-tools.agents.antigravity.users.<name>`. Its package's `agy` runs `agy.sh`, which passes agy's hidden `--gemini_dir` flag so the data dir is `~/.local/share/gemini` and no `~/.gemini` appears; an ai-accounts account (`AI_ACCOUNT_ANTIGRAVITY` set, own `HOME`) keeps its own `.gemini`. The script exports `ICEDOS_GEMINI_DIR`, which the status line and title scripts read through `tool_state.gemini_dir()`. Always start agy through this package, since the raw binary falls back to `~/.gemini`. The old launcher's symlink farm (`~/.local/state/icedos/antigravity/home`) is emptied on activation except its `.gemini` link, which saved conversations still name. Code outside agy reads `~/.local/share/gemini` directly, and ai-accounts gets it as `dataDir`. The `rlm` plugin (`modules/agents/antigravity/plugins/rlm/`, powered by the shared server in `modules/mcp/rlm/`, enabled via `extensions.recursive-language-models.enable`) ports pi-rlm to agy. It packages the unmodified `rlm_kernel.py` pinned from `@florianguyonnet/pi-rlm` alongside the `rlm_mcp` server and links `~/.config/gemini/plugins/rlm`. When `extensions.recursive-language-models.autoload` is true, the `agy` wrapper appends `--agent rlm`. Child agents run headless via `agy -p --agent rlm --output-format stream-json`; the kernel preamble adds `rlm_batch(prompts)`, one `rlm_batch_request` that the host fans out over a thread pool of `maxParallel` children per call (shared with opencode, since both use `modules/mcp/rlm/`; upstream `rlm()` stays serial). Children are logged to `<dataDir>/children/<session>/<id>.jsonl`. The CLI and server exchange metadata through `sessions/<pid>.json`. Kernel data variables are pickled after each cell and restored when a conversation resumes; the postGc hook prunes old snapshots, child logs and harness notes. The `/refine` harness records persistent prompt and memory notes injected during session start. Running children show live in the terminal title (`· 3 rlm d1:2 d2:1`, per depth from each start record, counted by `tool_state.py` from the child logs via `ANTIGRAVITY_RLM_DATA_DIR`) and as a status-bar snapshot, since agy never redraws the bar during a tool call, and the timer names an MCP call `<ServerName>/<ToolName>` (`rlm_kernel/ipython`) instead of `call_mcp_tool`; a log whose start-record `pid` (the rlm server) is gone counts as ended. `/rlm-children` is answered by the plugin's PreInvocation hook with an `errorMessage` plus `terminate`, so it costs no model turn; `/rlm-children <id>` (or `#seq` or a unique prefix) posts a child transcript; plugin skills arrive namespaced (`/rlm:rlm-children`); agy (checked up to 1.6.6) accepts `systemMessage.metadata.user_markdown` but never shows it in the TUI, so the answer stays an `errorMessage`. `/agents` switches to rlm by forking the conversation. In agy RLM mode, `run_workflow` fans out agents using tools or MCP with `type_name="worker"`; the plugin ships the `worker` subagent.
- `opencode`: built on Home Manager's `programs.opencode`. Declarative settings land in
  `~/.config/opencode/opencode.json` (`settings`) and client TUI configuration (`cli`)
  in the wrapper's `OPENCODE_CLI_CONFIG_CONTENT`, which OpenCode merges over `~/.config/opencode/cli.json`: that file stays the TUI's own,
  a declared key wins over it, and lists such as `plugins` replace each other whole. Rules from `rules` and `opencode.rules` are concatenated
  sorted by name into `programs.opencode.context` (`~/.config/opencode/AGENTS.md`). Skills from
  `skills.pool` and `opencode.skills` map to `programs.opencode.skills`, with `excludeSkills`
  filtering out skills provided by plugins. The `ponytail` skills module adds its upstream opencode
  plugin to `opencode.plugins` and lists its skills in `excludeSkills`. Server plugins pass via
  `plugins` (`settings.plugins`). TUI plugin `icedos-status` runs via `cli.plugins` to handle terminal
  title (`cli.terminal.title = false`, managed via `terminal-title.{enable,idleGlyph,workingGlyphs}`),
  status banners (`turnEndMessage`), and tool timers (`toolTimer`; names the nested tool `kernel.ipython` during `execute`). When `alimit.users.<name>.statusLine`
  is true, an OpenCode TUI plugin (`alimit/opencode/tui.tsx`) renders usage in slot `app` via
  `cli.plugins`. CLM extension `extensions.context-language-models` (`opencode/clm/module.nix`) adds
  `opencode-clm[@version]` through opencode's npm installer (pinning a version disables auto-update),
  with the non-empty fields as plugin options; `compaction = "off"` also sets `compaction.auto = false`. CLM 0.6.0 mirrors each session into `<project>/.opencode/clm/` unless `mirrorDir` is set. Its own `compaction` option works on OpenCode 2 for `auto` (asks the model to edit near OpenCode's threshold) and `on` (doesn't ask), so those are passed; `off` only logs a warning, so it isn't. It ignores `guard`.
  RLM extension `extensions.recursive-language-models` (`opencode/rlm/module.nix`, powered by `modules/mcp/rlm/`)
  registers MCP server `kernel` and the `opencode-rlm` server plugin; `autoload` sets `default_agent = "rlm"`.
  Agent `rlm` denies every tool except `execute`, `skill`, `kernel_*`, and dynamically generated allow rules for configured MCP servers (`<server>_*`), reached from `execute` as `tools.<server>["<tool>"]` (opencode permissions are last-match). Children run headless
  via `opencode run --format json --agent rlm --auto --standalone`; `icedos-status` renders an opencode RLM children footer row. Data lives in
  `${XDG_STATE_HOME:-~/.local/state}/icedos/rlm`, shared with antigravity's rlm (disjoint session ids).
  `/rlm-children` lists children and `/rlm-children <id>` (or `#seq` or a unique prefix) posts a child transcript, as plugin commands (`session.synthetic` with `resume: false`, so no model turn; the TUI shows only its `description`), and `/refine` harness notes are injected through the `context` hook.
  `codeReview` ships the `code-review` skill (needs RLM) and `freeReview` its loop on `opencode/*-free`
  children started with `opencode run --agent build`. npm extension `power` (`npmExtensions` in
  `icedos.nix`) takes `{enable,version,options}`; TUI-only packages go to `cli.plugins`, the rest to
  `settings.plugins` (tok/s is native: `cli.session.tps`). OpenCode (checked up to 2.7.0) accepts an `lsp` key but has no LSP client, so the module sets none.
  With the `vpn-rotate` module enabled, the `plugins/vpn-rotate` server plugin runs
  `vpn-rotate` from the `session.retry` hook on `provider.rate-limit`/`provider.free-limit` errors of provider
  `opencode` and retries at once on exit 0. While the state file says `tunnel`, its `model.request` hook points that
  provider's base URL at a loopback `Bun.serve` forwarder that fetches through the tunnel proxy, so other providers
  stay direct. When a rotation fails (not when cancelled), the retry hook moves the request to the next model in
  `extensions.vpn-rotate.fallbackModels` (empty means no switch), skipping models that
  failed during the same prompt. It calls `session.switchModel` so the input bar shows the fallback, and its
  `experimental.model.resolve` hook covers the retry that may start before the switch lands. `fallbackReturn` picks
  when the original selection (variant included) comes back: `prompt` (next prompt), `stay` (never) or a duration
  such as `15m` (`s`/`m`/`h`); it only switches back while the session still uses the fallback. `icedos-status` shows the state as a footer row (`vpnRow`), and with agent-relay enabled the session's relay ID next to it. The module also turns off Stylix's
  opencode target, which only writes the `tui.json` OpenCode 2 ignores.
  Interactive invocations prepend `launchWrapper` and append `extraArgs`; `desktopEntry` installs a
  `.desktop` file for the launcher. The package wrapper sets `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1`
  so opencode skips `~/.claude/skills`. Background web service `web.{enable,extraArgs}` runs `opencode serve`
  under a systemd user unit. `ai-accounts` isolates credentials and session history under
  `~/.local/state/icedos/ai-accounts/opencode/<account>/` (`OPENCODE_CONFIG_DIR` seeded with
  `opencode.json` and `cli.json`, `OPENCODE_DB` pointing to `opencode.db`, and an own `service.json` with `disabled: true`, because the shared background service ignores both variables and would use the account it was started with); provider `opencode-go`, login
  `opencode auth login`, logged-in check reads the `credential` table read-only. `includeInIcedosGc`
  prunes `~/.local/share/opencode/log/` and deletes root sessions older than `sessionRetentionDays`
  (read from `opencode.db` read-only) via `opencode --standalone session delete`, so the background
  service is never started. It also drops `snapshot/<project>` once no session in the user's own or any account's database has that
  project and nothing in it changed within the retention (accounts share the snapshot dir), and old title topics. `instruction_blob`
  rows stay: OpenCode writes one before anything references it, and a session with a missing blob dies. `agent-launch` registers locator `opencode` (`--session {id}`), which zed's
  bridge resolves from `opencode.db` (`session_v2`, read-only), the accounts' databases included. The title is idle while a permission
  or question waits and working while any subagent of the session runs; topics persist in `~/.local/state/icedos/opencode/topics/`.
- `claude-code` — owns `icedos.ai-tools.agents.claude-code.users.<name>` (`mkSubmoduleAttrsOption`,
  filled per normal user via `genDefaults`) and enables `programs.claude-code` for every hm user
  (`enable = lib.mkDefault true`, `enableMcpIntegration = true`). It feeds the shared
  `icedos.ai-tools.{rules,skills}` into `programs.claude-code.{rules,skills}` with mkDefault
  per entry. `settings` and per-user skills go through the raw passthrough
  (`[home-manager.users.<name>.programs.claude-code.*]`). MCP servers come from the shared
  `programs.mcp.servers` registry.
  - `marketplaces` — fetcher results are not TOML-expressible, so list them under
    `[[icedos.ai-tools.agents.claude-code.users.<name>.marketplaces]]` with a `source` enum
    (`fetchFromGitHub`/`fetchFromGitLab`/`fetchgit`/`path`) and that source's fields.
    `path` is copied into the store at eval time, and pure eval forbids host paths there.
  - `claudeAiMcpServers` controls `ENABLE_CLAUDEAI_MCP_SERVERS` (default false); sets default settings (`remoteControlAtStartup`, `autoCompactWindow`, `promptSuggestionEnabled`, `awaySummaryEnabled`, `autoDreamEnabled`, `precomputeCompactionEnabled`, `attribution`) via mkDefault.
  - `sessionRetentionDays` sets Claude's own `cleanupPeriodDays`, which prunes old session files during a session.
    There is no `icedos gc` hook for Claude.
  - `terminal-title` (on by default) sets `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` and owns the title through
    `tool_timer.py` hooks (SessionStart, UserPromptSubmit, Pre/PostToolUse(Failure), Stop, StopFailure,
    Interrupt, SessionEnd): `"<glyph> <title>"` with a working spinner and tool timer. An API error fires
    `StopFailure` in place of `Stop`, so both must end the spinner. The text is a `/rename`
    (`custom-title` in the transcript), else the topic from `agent-title` when that package exists. The
    variable also stops Claude's own title request, so `ai-title` only shows up in transcripts from
    sessions that ran without it.
- `ai-accounts` — **standalone** module that owns `icedos.ai-tools.integrations.ai-accounts.users.<name>`
  (self-materialised via `genDefaults`). `ai-account exec <agent> --` picks an account (flag,
  `AI_ACCOUNT_<AGENT>`, sticky, alimit headroom, `default`) and execs the real binary with
  per-account env. Agent modules wrap their package through `lib/wrap.nix` only when
  `lib/has-accounts.nix` finds declared accounts.
  - State lives in `~/.local/state/icedos/ai-accounts/<agent>/<account>/`. Shared mode links the real dir
    except `adapters.*_PRIVATE` (never linked) and `adapters.*_SEED` (copied once, then owned by the
    account, because agents rewrite those files by renaming over the target).
  - A logged-out account fails with exit 3 when stdin is not a tty. On a tty the launch signs in
    first: ollama prompts for the key, and the other agents start and show their own sign-in.
  - alimit keys for non-default accounts are `<provider>@<tag>/<window>`. Status lines read
    `AI_ACCOUNT_TAGS`, and `alimit headroom` feeds auto-pick.
  - Per-account `settings` merge over the agent module's `icedos.managed-settings.<agent>` into the
    account's own settings file on each launch, recorded in `.ai-account-settings.json` so removing
    an override restores the value it replaced.
  - Antigravity shares one `settings.json` across accounts (the newest copy wins at launch), so a
    per-account `settings` override can reach other accounts until their next launch re-applies theirs.
  - Antigravity accounts run behind `xdg-dbus-proxy`, which hides `org.freedesktop.secrets` so agy
    stores its token in the account's `~/.gemini`. `antigravity.busTalk` lists the reachable names.
- `alimit` — **standalone** module that owns `icedos.ai-tools.integrations.alimit.users.<name>`
  (self-materialised via `genDefaults`). One SQLite DB at `~/.local/share/alimit/usage.db`
  holds usage windows keyed `<provider>/<window>` (Claude keeps bare keys). Status lines
  record samples while agents run, and a user timer polls the providers in `providers`
  (claude, opencode-go, ollama, openrouter) for idle periods. Antigravity has no quota API,
  so only its status line records it.
  - Every bar shows only its own agent's usage: Claude Code's status line shows claude,
    antigravity's shows antigravity and pi-agent's footer shows the provider of the current
    model. Antigravity's colours the label of the window limiting the current model like the model
    name (`model.quota_bucket`, agy 1.6.5+; older versions and custom models get no highlight).
  - Weekly and monthly windows (`config.period_of`) project their end from the average burn since
    the window opened (reset minus 7 days, or one calendar month), blended with the previous
    period's for its first 2/7 (`rates.paced`). A backtest on a week of samples put it closest to
    the final weekly usage; the last hour's rate and a 5h-derived rate did worse. Antigravity opens
    its week at first use, so its reset only drifts while usage is 0%. 5h and daily windows keep
    the last hour's rate.
  - Every weekly window paired with a 5h one (`config.weekly_of`; Claude, Antigravity families,
    opencode-go `rolling`) carries `exchange`, the 5h percent per 1% weekly (`rates.exchange`):
    rises both report at the same instants, polls only when any exist, idle-session redraws
    skipped, and a missing `resets_at` (an idle 5h window) counts as a reset. Agent bars print it
    as `1%=X% 5h`, the dashboard one line per pair. Ollama's `session`
    is unpaired: its length is undocumented, and current Ollama plans only have a monthly allowance.
  - `alimit contrib` reads subagent usage from `<session>/subagents/**/agent-*.jsonl`, not from `toolUseResult`, and
    counts each message id once.
  - `alimit headroom` ranks accounts by each window's peak (`rates.compute`), not its last row.
  - API keys come from env, then pi-agent's `auth.json`, then opencode's; alimit never
    refreshes Claude Code's OAuth token.
  - `icedos ai limits` opens the full dashboard. `widget` installs the Plasma applet
    `org.icedos.alimit`.
- `vpn-rotate` — **standalone** module that owns `icedos.ai-tools.integrations.vpn-rotate` and the
  `vpn-rotate` user unit that pi-agent and opencode share. Enabling it turns on both agents' hooks;
  each agent keeps only `extensions.vpn-rotate.maxRetries` (pi also `providers`, opencode also the `fallback*` model options).
  - The daemon (`vpn-rotate-service`) listens on a Unix socket and persists server strikes and flags
    in `$XDG_STATE_HOME/vpn-rotate/state.json`. Each pass tries one random server in each random country;
    a failure is a strike, and 3 strikes in 15 min flag the server (15 min, 5 min if unreachable). A probe 429 that carries `Retry-After` flags the server and its IP at once, until that reset (opencode free limits report about 24h); the probe logs the 429 body and `Retry-After`.
    429 strikes and flags count per server and model; unreachable ones cover every model. It never touches the host network: once the
    host IP is rate-limited it starts a private `wireproxy` tunnel (HTTP proxy on `127.0.0.1:proxyPort`),
    rotates Proton servers inside it, and goes direct again after `directRetrySeconds`. Clients reach it through the
    daemon's own relay on `proxyPort`, which forwards to wireproxy on a free port. Only one tunnel runs: a rotation holds new
    connections in the relay, waits up to `DRAIN_CAP_S` (60s) for open ones to finish, then restarts wireproxy and releases
    them (closes them if the rotation fails); a switch to direct drains the same way. opencode's forwarder fetches with
    `keepalive: false` and pi uses a bun process per request, so an open relay connection is a request in flight. The key comes from
    the `protonvpn signin` session in the keyring (`proton-keyring-linux`).
  - `vpn-rotate` is the socket client (`status`, `cancel`, `clear`), exposed only as `pkgs.vpn-rotate`, not on PATH.
    Both agents wrap it as `/vpn-rotate [status|cancel|clear]` (pi's `vpn-row.ts`, opencode's `plugins/vpn-rotate`).
    `cancel` stops a running rotation before its next server; `clear` cancels first, then drops all flags.
    opencode's plugin cancels by itself when the rotating session's next primary request uses another model.
  - The probe imports pi-agent's `extensions/free-models.ts` (`VPN_ROTATE_OPENCODE_FREE_MODULE`) for opencode
    Zen's URL, user-agent and cached models, probes the request's free model, and skips when it has none.
    It sends the same Zen key as pi (`PI_OPENCODE_FREE_API_KEY`, then the unit's `PI_OPENCODE_FREE_API_KEY_FILE`
    from `extensions.opencodeFreeApiKeyFile`, then `opencode auth login`'s key in `opencode.db`), else `public`.
  - `cooldownSeconds` and `maxPerHour` treat 0 as no limit.
- `agent-relay` — owns `icedos.ai-tools.integrations.agent-relay`; the command is `icedos ai relay`. Core pins at `${XDG_STATE_HOME:-~/.local/state}/icedos/agent-relay/pins/<kind>/<session>.txt` keep an agent's relay ID across restarts, keyed by `CLAUDE_CODE_SESSION_ID` (Claude), `getSessionId()` (pi), `rootSessionID` (opencode), and `conversationId` (Antigravity, from `/proc/<pid>/fd` presence lock at MCP start with hook fallback); a pin beats launcher `AGENT_RELAY_ID`. A conversation switch inside one process (Claude or pi `/resume`, agy changing conversation) re-registers under the resumed conversation's pinned ID and group; Claude reports it through a `SessionStart` (`resume`) hook and `session_id` in `UserPromptSubmit`, and the MCP server and agy watcher follow the new ID. Groups live in the state dir (`groups/<gid>.json`), kept across restarts and reboots; legacy runtime groups are moved on first start. A session holds `groups: string[]` (the old single `group` field is folded in on read) and may be in several at once. A group carries an optional `name` (1-32 chars, unique case-insensitively, never shaped like a gid), `created`, `createdBy`; anywhere a gid is accepted its name works too. `link` never merges groups: a shared group is a no-op, otherwise the side that is in exactly one group joins the other's, and an ambiguous side is an error listing the candidates. `relay_group create|join|leave|rename|add|list` and `icedos ai relay group ...` manage them; a group someone created survives being empty (it is pruned only after 30 days empty) so the user can spawn into it, while a link-made group still disappears below two members.
  - `opencode`: the plugin dir `$out/lib/agent-relay/opencode` (via `icedos.ai-tools.agents.opencode.plugins`), and `agent-relay-mcp opencode` via `opencode.extra-mcp-servers`. opencode runs one shared server for all windows, so identity is per ROOT session: each root session registers lazily with scope = `rootSessionID`, and its ID is pinned in core pins across resumes. The MCP server resolves the caller from `_meta["ai.opencode/sessionID"]`; subagents map to their root via `opencode/roots/<id>.json`, and an unmapped caller gets an error. Delivery uses `ctx.session.synthetic` steer after tool calls and on `experimental.idle`. The relay ID is injected into the system prompt. `session.deleted` retires the ID. Limit: agent-launch's `AGENT_RELAY_ID` can't choose the opencode relay ID.
  - A group has `#all` (implicit, every member) plus channels: `relay_channel create|join|leave|list [--group <gid|name>]`, one `channels/<gid>/<name>.json` each; `relay_send to="#name"` posts to a channel you are in, and resolves in your only group. In several groups, `#name@<gid|name>` picks one and a bare `#name` (or `to="all"`) is an error naming the choices. `to` also takes a comma-separated list of peers and/or `"human"`, one inbox copy and one history line each.
  - The user posts from the web UI (which lists the group's DM threads) and is answered with `to="human"`; a user DM is the thread `dm-<id>-human`, an agent DM `dm-a-b[-c]`, both kept group-independently in `history/dm/dm-*.jsonl` (per-group `history/<gid>/dm-*.jsonl` files are moved in once on start), channel posts in `history/<gid>/ch-<name>.jsonl` (one JSON line per message, pruned hourly to `historyDays`, 30d). `relay_peers` lists every group with its name, each one's channels and peers gone recently; `relay_status` gives the delivery state of what you sent.
  - Moderation: `icedos ai relay pause|resume|kick|ban|unban|delete <id> [--channel <name>] [--group <gid|name>]`. Pause holds delivery to a session and blocks its sends (`moderation.json`), kick drops it from the group or one channel, ban also keeps it out of later links, and delete unregisters, drops its pin and SIGTERMs it only when the recorded process start time still matches. A join appends a `#all` history line; a leave also queues one unread notice per live member and is remembered in `gone.json` for 24h.
  - Antigravity runs under `agy_pty.py`, which sets a fresh `ANTIGRAVITY_SERVER_CSRF_TOKEN` per launch (environment, never argv: every local user can read argv in `/proc`). `agy-watch.ts` uses it to deliver through agy's loopback `SendAgentMessage` (`agy-api.ts`), which works over a typed draft or an open dialog. Before the call it writes `wakeIds`/`wakeAt` to the record, so a PreInvocation hook that runs meanwhile neither repeats the batch nor counts it as a human prompt. The target must be the conversation whose presence lock agy holds and match the record's session, because a message to any other one runs unseen.
  - Without a token, port or matching conversation (right after `/new`), or when the call fails, the watcher pastes into the prompt instead. The paste needs a prompt quiet for 3s and is never made while agy's OSC 7501 state (`AGY_CLI_OSC7501=on`) is `blocked`. Either way a live turn's mail is left to the PreInvocation hook until the state is `idle`/`done`/`error` or the busy flag is 60s old; the paste then also needs 30s of silence.
  - `web.{enable,port}` (7810, loopback) installs an `agent-relay-web` user service with no `WantedBy`: core starts it on the first link or join (once per group per minute, `AGENT_RELAY_NO_WEB=1` skips it), `icedos ai relay web` starts it on demand and prints the URL, and it exits 60s after the last group with 2+ live members or any explicit group. `icedos ai relay spawn --agent <a> --group <gid|name> [--cwd <dir>] [--prompt <text>] [--name <n>]` preassigns an id, writes `pending/<id>.json` (10 min expiry) and starts a detached `tmux -L agent-relay ar-<id>`; `register()` applies the pending groups, name and join notices, and `delete` also kills that tmux session. Every `agent-relay*` binary is a bun-wrapped `.ts` (the agy pty is python); `package.nix` builds the Vite UI and ships its dist.
  - Agent cards: `relay_rename` takes an optional `about` (one line, up to 120 characters; empty clears it; cleared when a known session changes), shown by `relay_peers` and on `groupsPayload` members with `busy`. `GET /api/agents/<id>/card` returns the live card (about, status, groups, parent, tool, waiting, model, context, limits, attach) or a minimal gone card; bad IDs are 400 and unknown 404. Model/provider/context live in `<relay root>-live/<id>.json`, a sibling of the watched root and state dirs, written by status lines and agent plugins in the `LiveRecord` format and removed with the session. Tool records reuse terminal-title's `<title state dir>/tools/<session>.json` (`agents/lib/terminal-title/tool_state.py` format), so a running tool depends on the terminal-title module. The web unit gets `AGENT_RELAY_ALIMIT` (absolute alimit path) only when `has "alimit"`; `alimit status --json` is cached 30s, times out at 5s and never blocks the route.
- `skills` category (`ponytail`, `superpowers`, `unslop`, options at `icedos.ai-tools.skills.<name>`) — each fetches a GitHub repo (`owner`/`repo`/`rev`/`hash`)
  and reads the `skills` it lists from the repo's `skills/` dir into the shared pool through
  `mcp/lib/upstream-skills.nix`. Each name in `autoload` adds a `<name>-autoload` rule telling agents
  to load that skill at session start. Both repos are also Claude Code plugins, which bring their hooks
  and slash commands. unslop sets `programs.claude-code.plugins.unslop` to the fetched repo. ponytail
  sets `CLAUDE_CODE_PLUGIN_DIRS` in Claude's settings env instead: older versions refused a plugin's manifest hook
  files and hooks modules behind a skills-dir symlink into the store. 2.1.358 loads them either way.
  ponytail is a pi package too, so it adds the repo's store path to `pi-agent.packages`. Each agent that
  gets the plugin or package lists the module's skills in its exclude option (`claude-code.excludeSkills`,
  `pi-agent.skills.exclude`), so they don't also load from the pool. Claude Code also drops a shared
  skill whose name matches a managed plugin, since home-manager rejects the clash. Neither repo ships
  an Antigravity plugin with hooks, so agy gets only the pooled skills.
- `code-intelligence` — ships one `code-intelligence-<lang>` skill per folder listed in
  `icedos.ai-tools.integrations.code-intelligence.languages`, plus a `code-intelligence` rule pointing agents
  at them. Both land in the shared `skills` and `rules` with mkDefault.
