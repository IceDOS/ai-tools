{ icedosLib, lib, ... }:

let
  inherit (lib) attrNames head importTOML;

  inherit (icedosLib)
    mkAttrsOfOption
    mkBoolOption
    mkEnumOption
    mkIntBetweenOption
    mkStrListOption
    mkStrOption
    mkSubmoduleAttrsOption
    mkSubmoduleListOption
    ;

  claudeDefaults = (importTOML ./config.toml).icedos.ai-tools.agents.claude-code;
  gcDefaults = claudeDefaults;
  terminalTitleDefaults = claudeDefaults.terminal-title;

  marketplaceTemplate = head (importTOML ./config.toml)
    .icedos.ai-tools.agents.claude-code.users.username.marketplaces;

  # Option path prefix shared by validation messages (source + path checks).
  mpOptPath = "icedos.ai-tools.agents.claude-code.users.<name>.marketplaces";

  # Fields each source consumes; unused fields are never forwarded. The enum
  # below derives from this, so adding a source without its fields is caught.
  requiredFor = {
    fetchFromGitHub = [
      "owner"
      "repo"
      "rev"
    ];
    fetchFromGitLab = [
      "owner"
      "repo"
      "rev"
    ];
    fetchgit = [
      "url"
      "rev"
    ];
    path = [ "path" ];
  };
in
{
  options.icedos.ai-tools.agents.claude-code = {
    # Whether `icedos gc` prunes stale claude session data (unshade-style).
    includeInIcedosGc = mkBoolOption { default = gcDefaults.includeInIcedosGc; };

    # Whether Claude Code loads MCP servers from the claude.ai account.
    claudeAiMcpServers = mkBoolOption { default = claudeDefaults.claudeAiMcpServers; };

    # Retain session transcripts/history newer than this many days on GC.
    sessionRetentionDays = mkIntBetweenOption {
      path = "icedos.ai-tools.agents.claude-code.sessionRetentionDays";
      source = ./config.toml;
      default = gcDefaults.sessionRetentionDays;
    } 1 3650;

    # Whether the launcher installs a desktop entry opening in the default terminal.
    desktopEntry = mkBoolOption { default = gcDefaults.desktopEntry; };

    extraArgs = mkStrListOption { default = gcDefaults.extraArgs; };

    # Custom skills specific to Claude Code (name = SKILL.md content).
    skills = mkAttrsOfOption { default = { }; } lib.types.lines;

    # Shared skills Claude Code skips, e.g. ones an installed plugin already ships.
    excludeSkills = mkStrListOption { default = gcDefaults.excludeSkills; };

    # Terminal title "<glyph> <title>"; animated ticker driven by hooks.
    terminal-title = {
      enable = mkBoolOption { default = terminalTitleDefaults.enable; };
      idleGlyph = mkStrOption { default = terminalTitleDefaults.idleGlyph; };
      workingGlyphs = mkStrListOption { default = terminalTitleDefaults.workingGlyphs; };
    };

    users = mkSubmoduleAttrsOption { default = { }; } {
      marketplaces = mkSubmoduleListOption { default = [ ]; } {
        name = mkStrOption { default = marketplaceTemplate.name; };

        # source names the pkgs fetcher attr (fetchFromGitHub/fetchFromGitLab/
        # fetchgit) or "path" for a local dir. Empty default aborts until set.
        source = mkEnumOption {
          path = "${mpOptPath}.source";
          source = ./config.toml;
          default = marketplaceTemplate.source;
        } (attrNames requiredFor);

        owner = mkStrOption { default = marketplaceTemplate.owner; };
        repo = mkStrOption { default = marketplaceTemplate.repo; };
        url = mkStrOption { default = marketplaceTemplate.url; };

        # Absolute path required once set; "" is the unused default.
        path =
          let
            check =
              v:
              v == ""
              || icedosLib.validate.str {
                regex = "/.+";
              } "${mpOptPath}.path" ./config.toml v;
          in
          lib.mkOption {
            type = lib.types.addCheck lib.types.str check;
            default = marketplaceTemplate.path;
          };

        domain = mkStrOption { default = marketplaceTemplate.domain; };
        rev = mkStrOption { default = marketplaceTemplate.rev; };
        hash = mkStrOption { default = marketplaceTemplate.hash; };
      };
    };
  };

  outputs.nixosModules =
    { repoUrl, ... }:
    [
      (
        {
          config,
          lib,
          pkgs,
          icedosLib,
          ...
        }:

        let
          inherit (lib)
            all
            attrNames
            attrValues
            concatLists
            concatStringsSep
            filter
            findFirst
            listToAttrs
            mapAttrsToList
            mkIf
            optionalAttrs
            unique
            ;

          hasAccounts = import ../../integrations/ai-accounts/lib/has-accounts.nix { inherit lib; } config;
          wrapAccounts = import ../../integrations/ai-accounts/lib/wrap.nix { inherit lib pkgs; };
          aiAccountsOn = icedosLib.hasModule {
            inherit config repoUrl;
            name = "ai-accounts";
          };

          claudeUsers = config.icedos.ai-tools.agents.claude-code.users;

          # Servers the mcp.servers entries scope to claude-code; the shared registry never carries them.
          scopedMcpServers = config.icedos.ai-tools.mcp.servers-for.claude-code;
          gcDays = config.icedos.ai-tools.agents.claude-code.sessionRetentionDays;
          desktopEntry = config.icedos.ai-tools.agents.claude-code.desktopEntry;
          claudeExtraArgs = config.icedos.ai-tools.agents.claude-code.extraArgs;
          claudeAiMcpServers = config.icedos.ai-tools.agents.claude-code.claudeAiMcpServers;
          titleCfg = config.icedos.ai-tools.agents.claude-code.terminal-title;
          inherit (config.icedos.ai-tools) rules;

          claudeViewSkills = config.icedos.ai-tools.agents.views.claude-code.skills;
          claudeGlobalPlugins = config.icedos.ai-tools.agents.pool.claude-code.globalPlugins;
          claudePerAgentPlugins = config.icedos.ai-tools.agents.pool.claude-code.plugins;

          # Prune stale claude session data during `icedos gc` in nh clean style.
          claudeGcHook = ''
            C="''${HOME}/.claude"
            [ -d "''${C}" ] || exit 0

            gc_section "''${C}" "path"
            gc_note "Keeping paths newer than ''${DIM_GREEN}${toString gcDays}''${NC}d"

            gc_by_age ${toString gcDays} "''${C}/projects" -mindepth 2 -type f -name '*.jsonl'

            # A session subdir stays with a recent transcript, else until nothing in it is recent.
            shopt -s nullglob
            for d in "''${C}"/projects/*/*/; do
              d="''${d%/}"
              case "$d" in */memory) continue ;; esac
              if [ -f "$d.jsonl" ] && ! find "$d.jsonl" -mtime "+${toString gcDays}" -print -quit | grep -q .; then
                gc_ok "$d"
              elif find "$d" -type f -newermt "@$(( $(date +%s) - ${toString gcDays}*86400 ))" -print -quit | grep -q .; then
                gc_ok "$d"
              else
                gc_del "$d"
              fi
            done
            shopt -u nullglob

            gc_by_age ${toString gcDays} "''${C}/plans" -maxdepth 1 -type f -name '*.md'
            gc_by_age ${toString gcDays} "''${C}/session-env" -mindepth 1 -maxdepth 1 -type d
            gc_by_age ${toString gcDays} "''${C}/file-history" -type f
            gc_by_age ${toString gcDays} "''${C}/shell-snapshots" -type f

            gc_commit
            if [ -d "''${C}/file-history" ]; then
              find "''${C}/file-history" -mindepth 1 -type d -empty -delete 2>/dev/null || true
            fi
            exit 0
          '';

          # tool_timer.py imports the shared title modules, so they share one directory.
          claudeTitleScripts = pkgs.runCommand "claude-code-title-scripts" { } ''
            mkdir -p $out
            cp ${../lib/terminal-title/terminal_title.py} $out/terminal_title.py
            cp ${../lib/terminal-title/tool_state.py} $out/tool_state.py
            ${lib.optionalString (
              pkgs ? agent-title
            ) "cp ${pkgs.agent-title}/lib/agent-title/agent_title.py $out/agent_title.py"}
            cp ${./tool_timer.py} $out/tool_timer.py
          '';

          titleHook = event: [
            {
              type = "command";
              command = "${pkgs.python3}/bin/python3 ${claudeTitleScripts}/tool_timer.py ${event} --idle-glyph ${lib.escapeShellArg titleCfg.idleGlyph} --working-glyphs ${lib.escapeShellArg (lib.concatStringsSep " " titleCfg.workingGlyphs)} --fallback ${lib.escapeShellArg "Claude Code"} --comm-names ${lib.escapeShellArg "claude .claude-wrapped"}";
            }
          ];

          # Fetcher attr named by source value; "path" copies into store at eval time (pure eval forbids host paths).
          fetchMarketplace =
            m:
            {
              fetchFromGitHub = pkgs.fetchFromGitHub {
                inherit (m)
                  owner
                  repo
                  rev
                  hash
                  ;
              };

              fetchFromGitLab = pkgs.fetchFromGitLab (
                {
                  inherit (m)
                    owner
                    repo
                    rev
                    hash
                    ;
                }
                // optionalAttrs (m.domain != "") {
                  inherit (m) domain;
                }
              );

              fetchgit = pkgs.fetchgit {
                inherit (m) url rev hash;
              };

              path = /. + m.path;
            }
            .${m.source};

          # Fetch at build time; programs.claude-code.marketplaces installs it
          # and records it in settings.extraKnownMarketplaces + known_marketplaces.json.
          renderMarketplaces =
            userCfg:
            listToAttrs (
              map (m: {
                name = m.name;
                value = fetchMarketplace m;
              }) userCfg.marketplaces
            );

          # Plugin sources must pin a sha so fetchGit stays pure.
          fetchPluginGit =
            id: url: src:
            fetchGit {
              inherit url;
              rev = src.sha or (throw "claude-code: plugin '${id}' has no pinned sha in its marketplace entry");
              allRefs = true;
            };

          # Builds one enabledPlugins id (`name@marketplace`) from its pinned catalog
          # entry. The entry is merged into plugin.json because `strict = false`
          # entries (e.g. the LSP plugins) carry their whole manifest there.
          buildPlugin =
            marketplaces: id:
            let
              name = head (lib.splitString "@" id);
              marketplace = marketplaces.${lib.last (lib.splitString "@" id)};
              catalog = lib.importJSON "${marketplace}/.claude-plugin/marketplace.json";
              entry = findFirst (
                p: p.name == name
              ) (throw "claude-code: plugin '${id}' is not in its marketplace catalog") catalog.plugins;
              src = entry.source;
              root =
                if builtins.isString src then
                  "${marketplace}/${src}"
                else if src.source == "url" then
                  fetchPluginGit id src.url src
                else if src.source == "github" then
                  fetchPluginGit id "https://github.com/${src.repo}.git" src
                else if src.source == "git-subdir" then
                  "${fetchPluginGit id src.url src}/${src.path}"
                else
                  throw "claude-code: plugin '${id}' uses unsupported source '${src.source}'";
              entryManifest = pkgs.writeText "${name}-entry.json" (
                builtins.toJSON (
                  removeAttrs entry [
                    "source"
                    "strict"
                    "category"
                    "tags"
                  ]
                )
              );
              # jq `*`: the right side wins, so plugin.json wins unless strict = false.
              mergeOrder = if entry.strict or true then "$entry $manifest" else "$manifest $entry";
            in
            pkgs.runCommand "claude-plugin-${name}" { nativeBuildInputs = [ pkgs.jq ]; } ''
              cp -r ${root} $out
              chmod -R u+w $out
              mkdir -p $out/.claude-plugin
              manifest=$out/.claude-plugin/plugin.json
              entry=${entryManifest}
              [ -f "$manifest" ] || echo '{}' > "$manifest"
              jq -s '.[0] * .[1]' ${mergeOrder} > plugin.json
              mv plugin.json "$manifest"
            '';

          # Enabled plugins from icedos-managed marketplaces become Nix-built
          # personal plugins; Claude Code never installs them from a store marketplace.
          renderPlugins =
            userCfg: enabledPlugins:
            let
              marketplaces = renderMarketplaces userCfg;
              ids = filter (
                id: enabledPlugins.${id} == true && marketplaces ? ${lib.last (lib.splitString "@" id)}
              ) (attrNames enabledPlugins);
            in
            listToAttrs (
              map (id: {
                name = head (lib.splitString "@" id);
                value = buildPlugin marketplaces id;
              }) ids
            );

        in
        {
          # Rule 1 (core/AGENTS.md): fill every normal user so marketplaces get their defaults.
          icedos.ai-tools.agents.claude-code.users = icedosLib.users.genDefaults {
            inherit (config.icedos) users;
          };

          icedos.ai-tools.agents.pool.claude-code = {
            excludeSkills = config.icedos.ai-tools.agents.claude-code.excludeSkills;
            skills = config.icedos.ai-tools.agents.claude-code.skills;
          };

          icedos.ai-tools.integrations.agent-launch.agents.claude = {
            command = lib.mkDefault [ "claude" ];
            resumeArgs = lib.mkDefault [
              "--resume"
              "{id}"
            ];
            locator = lib.mkDefault "claude";
            label = lib.mkDefault "Claude Code";
          };

          # `icedos gc` prunes stale claude session data per user (unshade-style).
          icedos.system.gc.hooks.postGc = mkIf config.icedos.ai-tools.agents.claude-code.includeInIcedosGc [
            claudeGcHook
          ];

          assertions =
            let
              # (user, marketplace) pairs so failures name the user too.
              entries = concatLists (
                mapAttrsToList (u: ms: map (m: { inherit u m; }) ms.marketplaces) claudeUsers
              );
              names = map (e: e.m.name) entries;
              missingFor = m: filter (f: m.${f} == "") (requiredFor.${m.source} or [ ]);
              findEntry = p: findFirst (e: p e) null entries;
              dupNames =
                cfg:
                let
                  ns = map (m: m.name) cfg.marketplaces;
                in
                ns != unique ns;
            in
            [
              {
                assertion = all (n: n != "") names;
                message =
                  let
                    offender = findEntry (e: e.m.name == "");
                  in
                  "claude-code: marketplace for user '${if offender == null then "?" else offender.u}'"
                  + " is missing a name.";
              }
              # Per user — renderMarketplaces builds one attrset per user, so two
              # users may share a marketplace name.
              {
                assertion = all (u: !dupNames u) (attrValues claudeUsers);
                message =
                  "claude-code: marketplace names must be unique per user"
                  + " ('${findFirst (u: dupNames claudeUsers.${u}) "" (attrNames claudeUsers)}').";
              }
            ]
            ++ map (
              e:
              let
                missing = missingFor e.m;
              in
              {
                assertion = missing == [ ];
                message =
                  "claude-code: marketplace '${e.m.name}' for user '${e.u}' (source"
                  + " ${e.m.source}) is missing: ${concatStringsSep ", " missing}";
              }
            ) (filter (e: e.m.name != "") entries);

          home-manager.sharedModules = [
            (
              { config, ... }:

              let
                userCfg = claudeUsers.${config.home.username} or null;
              in
              mkIf (userCfg != null) {
                programs.claude-code.marketplaces = renderMarketplaces userCfg;
                programs.claude-code.plugins = renderPlugins userCfg (
                  config.programs.claude-code.settings.enabledPlugins or { }
                );
              }
            )
            (
              { config, lib, ... }:

              let
                claudePlugins =
                  (lib.genAttrs claudeGlobalPlugins (
                    name: "${config.xdg.dataHome}/icedos/agents/global/plugins/${name}"
                  ))
                  // (lib.mapAttrs (
                    name: _: "${config.xdg.dataHome}/icedos/agents/per-agent/claude-code/plugins/${name}"
                  ) claudePerAgentPlugins);

                claudeSkills = lib.genAttrs claudeViewSkills (
                  name: "${config.xdg.dataHome}/icedos/agents/view/claude-code/skills/${name}"
                );

                userHMEntries =
                  (lib.attrNames (config.programs.claude-code.skills or { }))
                  ++ (lib.attrNames (config.programs.claude-code.plugins or { }));

                claudeSkillDirEntries = removeAttrs (claudeSkills // claudePlugins) userHMEntries;
              in
              {
                options.icedos.managed-settings.claude = icedosLib.mkAttrsOption {
                  default = config.programs.claude-code.settings;
                };

                config = {
                  programs.claude-code = {
                    package =
                      let
                        base =
                          if aiAccountsOn && hasAccounts "claude" then
                            wrapAccounts {
                              agent = "claude";
                              package = pkgs.claude-code;
                              bin = "claude";
                            }
                          else
                            pkgs.claude-code;
                      in
                      lib.mkIf (claudeExtraArgs != [ ] || (aiAccountsOn && hasAccounts "claude")) (
                        if claudeExtraArgs == [ ] then
                          base
                        else
                          pkgs.symlinkJoin {
                            name = "claude-code-extra-args";
                            version = pkgs.claude-code.version;
                            paths = [ base ];
                            nativeBuildInputs = [ pkgs.makeWrapper ];
                            postBuild = ''
                              rm "$out/bin/claude"
                              makeWrapper ${base}/bin/claude "$out/bin/claude" \
                                --add-flags ${lib.escapeShellArg (lib.concatStringsSep " " claudeExtraArgs)}
                            '';
                            meta.mainProgram = "claude";
                          }
                      );
                    enable = lib.mkDefault true;
                    enableMcpIntegration = true;
                    # Servers scoped to claude-code; mkDefault lets a user's own mcpServers entry win.
                    mcpServers = lib.mapAttrs (_: lib.mkDefault) scopedMcpServers;
                    # Shared icedos.ai-tools entries; mkDefault lets a same-named programs.claude-code entry win.
                    rules = lib.mapAttrs (_: lib.mkDefault) rules;
                    settings = {
                      remoteControlAtStartup = lib.mkDefault false;
                      autoCompactWindow = lib.mkDefault 300000;
                      promptSuggestionEnabled = lib.mkDefault false;
                      awaySummaryEnabled = lib.mkDefault false;
                      autoDreamEnabled = lib.mkDefault false;
                      precomputeCompactionEnabled = lib.mkDefault false;
                      attribution = lib.mkDefault {
                        commit = "";
                        pr = "";
                      };
                      env = {
                        ENABLE_CLAUDEAI_MCP_SERVERS = lib.boolToString claudeAiMcpServers;
                      }
                      // (lib.optionalAttrs titleCfg.enable {
                        # Our hooks own the title; Claude's own writer would fight the ticker.
                        CLAUDE_CODE_DISABLE_TERMINAL_TITLE = "1";
                      });
                      hooks = lib.mkIf titleCfg.enable {
                        SessionStart = [ { hooks = titleHook "SessionStart"; } ];
                        UserPromptSubmit = [ { hooks = titleHook "UserPromptSubmit"; } ];
                        PreToolUse = [
                          {
                            matcher = "*";
                            hooks = titleHook "PreToolUse";
                          }
                        ];
                        PostToolUse = [
                          {
                            matcher = "*";
                            hooks = titleHook "PostToolUse";
                          }
                        ];
                        PostToolUseFailure = [
                          {
                            matcher = "*";
                            hooks = titleHook "PostToolUseFailure";
                          }
                        ];
                        Stop = [ { hooks = titleHook "Stop"; } ];
                        Interrupt = [ { hooks = titleHook "Interrupt"; } ];
                        SessionEnd = [ { hooks = titleHook "SessionEnd"; } ];
                      };
                    };
                  };

                  home.file = lib.mapAttrs' (
                    name: target:
                    lib.nameValuePair "${config.programs.claude-code.configDir}/skills/${name}" {
                      source = config.lib.file.mkOutOfStoreSymlink target;
                    }
                  ) claudeSkillDirEntries;

                  home.activation.icedosClaudeCodeSkillsLayout = lib.hm.dag.entryBefore [ "checkLinkTargets" ] ''
                    CLAUDE_SKILLS="${config.programs.claude-code.configDir}/skills"
                    if [ -d "$CLAUDE_SKILLS" ]; then
                      find "$CLAUDE_SKILLS" -type l -print0 | while IFS= read -r -d "" link; do
                        target=$(readlink "$link" || true)
                        case "$target" in
                          /nix/store/*-home-manager-files/*)
                            run rm "$link"
                            ;;
                        esac
                      done
                      find "$CLAUDE_SKILLS" -mindepth 1 -maxdepth 1 -type d -empty -delete 2>/dev/null || true
                    fi
                  '';

                  # Terminal=true: the desktop environment launches the user's default terminal.
                  xdg.desktopEntries."claude-code" = lib.mkIf (desktopEntry && config.programs.claude-code.enable) {
                    name = "Claude Code";
                    comment = "AI coding assistant (terminal UI)";
                    icon = "utilities-terminal";
                    exec = "claude";
                    terminal = true;
                    categories = [
                      "Development"
                      "Utility"
                    ];
                  };
                };
              }
            )
          ];
        }
      )
    ];

  meta = {
    name = "claude-code";
    dependencies = [ { modules = [ "agent-launch" ]; } ];
  };
}
