{ icedosLib, lib, ... }:

let
  inherit (lib) importTOML;
  inherit (icedosLib)
    mkAttrsOfOption
    mkBoolOption
    mkIntBetweenOption
    mkListOption
    mkStrListOption
    mkStrOption
    ;

  defaults = (importTOML ./config.toml).icedos.ai-tools.agents.opencode;

  clm = import ./clm/module.nix {
    inherit icedosLib lib;
    defaults = defaults.extensions.context-language-models;
  };

  rlm = import ./rlm/module.nix {
    inherit icedosLib lib;
    defaults = defaults.extensions.recursive-language-models;
  };

  # npm plugin extensions; TUI-only packages go to cli.json, the rest to opencode.json.
  npmExtensions = {
    power = {
      package = "@log0u7/opencode-watt";
      tui = false;
    };
  };

  npmExtensionOptions =
    name:
    let
      d = defaults.extensions.${name};
    in
    {
      enable = mkBoolOption { default = d.enable; };
      version = mkStrOption { default = d.version; };
      options = mkAttrsOfOption { default = d.options; } lib.types.anything;
    };
in
{
  options.icedos.ai-tools.agents.opencode = {
    desktopEntry = mkBoolOption { default = defaults.desktopEntry; };
    enableMcpIntegration = mkBoolOption { default = defaults.enableMcpIntegration; };
    extra-mcp-servers = mkAttrsOfOption { default = defaults.extra-mcp-servers; } lib.types.anything;
    launchWrapper = mkStrListOption { default = defaults.launchWrapper; };
    extraArgs = mkStrListOption { default = defaults.extraArgs; };
    rules = mkAttrsOfOption { default = defaults.rules; } lib.types.lines;
    skills = mkAttrsOfOption { default = defaults.skills; } lib.types.lines;
    excludeSkills = mkStrListOption { default = defaults.excludeSkills; };
    plugins = mkListOption { default = defaults.plugins; } (
      lib.types.either lib.types.str lib.types.attrs
    );
    settings = mkAttrsOfOption { default = defaults.settings; } lib.types.anything;
    cli = mkAttrsOfOption { default = defaults.cli; } lib.types.anything;

    terminal-title = {
      enable = mkBoolOption { default = defaults.terminal-title.enable; };
      idleGlyph = mkStrOption { default = defaults.terminal-title.idleGlyph; };
      workingGlyphs = mkStrListOption { default = defaults.terminal-title.workingGlyphs; };
    };

    turnEndMessage = mkBoolOption { default = defaults.turnEndMessage; };
    toolTimer = mkBoolOption { default = defaults.toolTimer; };

    codeReview = mkBoolOption { default = defaults.codeReview; };
    freeReview = mkBoolOption { default = defaults.freeReview; };

    includeInIcedosGc = mkBoolOption { default = defaults.includeInIcedosGc; };
    sessionRetentionDays = mkIntBetweenOption {
      path = "icedos.ai-tools.agents.opencode.sessionRetentionDays";
      source = ./config.toml;
      default = defaults.sessionRetentionDays;
    } 1 3650;

    web = {
      enable = mkBoolOption { default = defaults.web.enable; };
      extraArgs = mkStrListOption { default = defaults.web.extraArgs; };
    };

    extensions = {
      context-language-models = clm.options;
      recursive-language-models = rlm.options;

      # Used when the vpn-rotate module is enabled; it owns the daemon and its options.
      vpn-rotate = {
        maxRetries = mkIntBetweenOption {
          path = "icedos.ai-tools.agents.opencode.extensions.vpn-rotate.maxRetries";
          source = ./config.toml;
          default = defaults.extensions.vpn-rotate.maxRetries;
        } 0 100;
        fallbackModels = mkStrListOption { default = defaults.extensions.vpn-rotate.fallbackModels; };
        # "prompt", "stay" or a duration such as "15m"; the plugin parses it.
        fallbackReturn = lib.mkOption {
          type = lib.types.strMatching "prompt|stay|[0-9]+[smh]";
          default = defaults.extensions.vpn-rotate.fallbackReturn;
        };
      };
    }
    // lib.mapAttrs (name: _: npmExtensionOptions name) npmExtensions;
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
            attrNames
            concatStringsSep
            mkDefault
            mkIf
            optional
            optionalAttrs
            sort
            ;

          hasAccounts = import ../../integrations/ai-accounts/lib/has-accounts.nix { inherit lib; } config;
          wrapAccounts = import ../../integrations/ai-accounts/lib/wrap.nix { inherit lib pkgs; };
          aiAccountsOn = icedosLib.hasModule {
            inherit config repoUrl;
            name = "ai-accounts";
          };

          cfg = config.icedos.ai-tools.agents.opencode;

          # Servers the mcp.servers entries scope to opencode; the shared registry never carries them.
          scopedMcpServers = config.icedos.ai-tools.mcp.servers-for.opencode;
          gcDays = cfg.sessionRetentionDays;

          vpn = {
            enable = icedosLib.hasModule {
              inherit config repoUrl;
              name = "vpn-rotate";
            };
          }
          // cfg.extensions.vpn-rotate;

          # Concatenate shared and per-agent rules sorted by name into AGENTS.md context
          allRules =
            config.icedos.ai-tools.rules
            // optionalAttrs vpn.enable {
              vpn-rotate = "When the opencode provider rate-limits a request, a background service retries it through a private userspace tunnel of its own and may change servers inside that tunnel. Do not run protonvpn connect or disconnect yourself: the host network must stay as it is.";
            }
            // cfg.rules;
          sortedRuleNames = sort (a: b: a < b) (attrNames allRules);
          renderedContext = concatStringsSep "

" (map (name: allRules.${name}) sortedRuleNames);

          # The bundled review drives rlm() children, so it needs the RLM extension.
          reviewOn = cfg.extensions.recursive-language-models.enable && cfg.codeReview;
          perAgentSkills =
            optionalAttrs reviewOn { code-review = builtins.readFile ./skills/code-review/SKILL.md; }
            // optionalAttrs (reviewOn && cfg.freeReview) {
              free-review = builtins.readFile ./skills/free-review/SKILL.md;
            }
            // cfg.skills
            // (rlm.skills cfg.extensions.recursive-language-models);

          opencodeCommand = cfg.launchWrapper ++ [ "opencode" ];

          opencodeViewSkills = config.icedos.ai-tools.agents.views.opencode.skills;
          opencodeGlobalPlugins = config.icedos.ai-tools.agents.pool.opencode.globalPlugins;

          opencodeGcHook = ''
            O="''${HOME}/.local/share/opencode"
            [ -d "''${O}" ] || exit 0

            gc_section "''${O}" "item"
            gc_note "Keeping paths newer than ''${DIM_GREEN}${toString gcDays}''${NC}d"

            if [ -d "''${O}/log" ]; then
              gc_by_age ${toString gcDays} "''${O}/log" -type f
            fi

            sessions() { ${pkgs.sqlite}/bin/sqlite3 -readonly "$1" "SELECT $2;" 2>/dev/null; }

            # Accounts share the snapshot dir, so a project is unused only when no database has a session for it.
            used=" "
            for db in "''${O}"/opencode*.db "''${XDG_STATE_HOME:-''${HOME}/.local/state}/icedos/ai-accounts"/opencode/*/opencode.db; do
              [ -f "''${db}" ] || continue
              if ! projects=$(sessions "''${db}" "DISTINCT project_id FROM session_v2"); then
                used=""
                break
              fi
              used+="''${projects//$'\n'/ } "
            done
            for snap in "''${O}"/snapshot/*/; do
              snap="''${snap%/}"
              if [ ! -d "''${snap}" ] || [ -z "''${used}" ] || [[ "''${used}" == *" ''${snap##*/} "* ]]; then
                continue
              fi
              [ -n "$(find "''${snap}" -mtime -${toString (gcDays + 1)} -print -quit)" ] || gc_del "''${snap}"
            done

            gc_by_age ${toString gcDays} "''${XDG_STATE_HOME:-''${HOME}/.local/state}/icedos/opencode/topics" -type f

            # Old sessions in ai-accounts databases are out of scope; only the user's own database is pruned.
            if [ -f "''${O}/opencode.db" ]; then
              cutoff_ms=$(( ($(date +%s) - ${toString gcDays}*86400) * 1000 ))
              for s in $(sessions "''${O}/opencode.db" "id FROM session_v2 WHERE parent_id IS NULL AND time_updated < $cutoff_ms"); do
                if ${pkgs.opencode}/bin/opencode --standalone session delete "$s" >/dev/null 2>&1; then
                  gc_del_entry "session $s"
                else
                  gc_skip "session $s" "could not delete"
                fi
              done
            fi

            gc_commit
            exit 0
          '';
          npmEntries =
            tui:
            lib.concatLists (
              lib.mapAttrsToList (
                name: ext:
                let
                  e = cfg.extensions.${name};
                  pkg = ext.package + lib.optionalString (e.version != "") "@${e.version}";
                in
                optional (e.enable && ext.tui == tui) (
                  if e.options == { } then
                    pkg
                  else
                    {
                      package = pkg;
                      inherit (e) options;
                    }
                )
              ) npmExtensions
            );

        in
        {
          icedos.ai-tools.agents.pool.opencode = {
            skills = perAgentSkills;
            plugins = {
              vpn-rotate = ./plugins/vpn-rotate;
              icedos-status = ./plugins/icedos-status;
              rlm = ./rlm/plugin;
            };
            excludeSkills = cfg.excludeSkills;
          };

          icedos.ai-tools.integrations.agent-launch.agents.opencode = {
            command = mkDefault opencodeCommand;
            resumeArgs = mkDefault [
              "--session"
              "{id}"
            ];
            locator = mkDefault "opencode";
            label = mkDefault "OpenCode";
          };

          icedos.system.gc.hooks.postGc =
            optional cfg.includeInIcedosGc opencodeGcHook
            ++ rlm.postGc cfg.extensions.recursive-language-models;

          home-manager.sharedModules = [
            (
              {
                config,
                lib,
                options,
                pkgs,
                ...
              }:

              let
                basePackage =
                  if aiAccountsOn && hasAccounts "opencode" then
                    wrapAccounts {
                      agent = "opencode";
                      package = pkgs.opencode;
                      bin = "opencode";
                    }
                  else
                    pkgs.opencode;

                # OpenCode layers this over cli.json, so the TUI can save its own settings there.
                inherit (config.programs.opencode) cli;

                wrappedPackage = pkgs.symlinkJoin {
                  name = "opencode-wrapped";
                  version = basePackage.version;
                  paths = [ basePackage ];
                  nativeBuildInputs = [ pkgs.makeWrapper ];
                  postBuild = ''
                    rm "$out/bin/opencode"
                    makeWrapper ${basePackage}/bin/opencode "$out/bin/opencode" \
                      --set OPENCODE_DISABLE_CLAUDE_CODE_SKILLS 1 \
                      ${
                        lib.optionalString (
                          cli != { }
                        ) "--set OPENCODE_CLI_CONFIG_CONTENT ${lib.escapeShellArg (builtins.toJSON cli)}"
                      } \
                      ${lib.optionalString (
                        cfg.extraArgs != [ ]
                      ) "--add-flags ${lib.escapeShellArg (lib.concatStringsSep " " cfg.extraArgs)}"}
                  '';
                  meta.mainProgram = "opencode";
                };

                globalPlugins = map (
                  name: "${config.xdg.dataHome}/icedos/agents/global/plugins/${name}"
                ) opencodeGlobalPlugins;

                vpnPlugin = optional vpn.enable {
                  package = "${config.xdg.dataHome}/icedos/agents/per-agent/opencode/plugins/vpn-rotate";
                  options = {
                    command = [ "${pkgs.vpn-rotate}/bin/vpn-rotate" ];
                    inherit (vpn)
                      maxRetries
                      fallbackModels
                      fallbackReturn
                      ;
                  };
                };

                tuiPlugins =
                  optional
                    (
                      cfg.terminal-title.enable
                      || cfg.turnEndMessage
                      || cfg.toolTimer
                      || vpn.enable
                      || cfg.extensions.recursive-language-models.enable
                    )
                    {
                      package = "${config.xdg.dataHome}/icedos/agents/per-agent/opencode/plugins/icedos-status";
                      options = {
                        inherit (cfg.terminal-title) idleGlyph workingGlyphs;
                        terminalTitle = cfg.terminal-title.enable;
                        turnEnd = cfg.turnEndMessage;
                        inherit (cfg) toolTimer;
                        vpnRow = vpn.enable;
                        rlmRow = cfg.extensions.recursive-language-models.enable;
                      }
                      # agent-title exists only with pi-agent's opencode-free; without it no topics are requested.
                      // optionalAttrs (pkgs ? agent-title) { titleCommand = "${pkgs.agent-title}/bin/agent-title"; };
                    };

                mergedPlugins =
                  globalPlugins
                  ++ cfg.plugins
                  ++ vpnPlugin
                  ++ npmEntries false
                  ++ (clm.pluginEntry cfg.extensions.context-language-models)
                  ++ (rlm.pluginEntry cfg.extensions.recursive-language-models pkgs config.xdg.dataHome)
                  ++ (cfg.settings.plugins or [ ]);
                # Scoped servers first, so extra-mcp-servers and settings.mcp still win.
                mergedMcp = scopedMcpServers // cfg.extra-mcp-servers // (cfg.settings.mcp or { });

                mergedCliPlugins = tuiPlugins ++ npmEntries true ++ (cfg.cli.plugins or [ ]);
                cliTerminal =
                  (optionalAttrs cfg.terminal-title.enable { title = false; }) // (cfg.cli.terminal or { });

                getPluginSpec = p: if builtins.isString p then p else p.package or "";
                managedNpmSpecs = lib.unique (
                  lib.filter (s: s != "" && !lib.hasPrefix "/" s && !lib.hasPrefix "./" s) (
                    map getPluginSpec (mergedPlugins ++ mergedCliPlugins)
                  )
                );
                npmManifestSeed = pkgs.writeText "opencode-npm-plugins.json" (builtins.toJSON managedNpmSpecs);
              in
              {
                options.icedos.managed-settings.opencode = icedosLib.mkAttrsOption {
                  default = config.programs.opencode.settings;
                };

                config = {
                  home.activation.prune-opencode-npm = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
                    PATH=${
                      lib.makeBinPath [
                        pkgs.jq
                        pkgs.coreutils
                      ]
                    }:$PATH ${pkgs.bash}/bin/bash ${./lib/prune-npm.sh} \
                      ${lib.escapeShellArg "${config.xdg.configHome}/opencode"} \
                      ${lib.escapeShellArg "${config.xdg.cacheHome}/opencode"} \
                      ${npmManifestSeed}
                  '';

                  xdg.configFile =
                    let
                      userSkills =
                        if builtins.isAttrs (config.programs.opencode.skills or null) then
                          config.programs.opencode.skills
                        else
                          { };
                      managedSkills = lib.filter (name: !(userSkills ? ${name})) opencodeViewSkills;
                    in
                    {
                      "opencode/cli.json" = mkIf (cli != { }) { enable = false; };
                    }
                    // lib.listToAttrs (
                      map (name: {
                        name = "opencode/skills/${name}";
                        value.source = config.lib.file.mkOutOfStoreSymlink "${config.xdg.dataHome}/icedos/agents/view/opencode/skills/${name}";
                      }) managedSkills
                    );

                  programs.opencode = {
                    enable = mkDefault true;
                    package = wrappedPackage;
                    enableMcpIntegration = cfg.enableMcpIntegration;

                    agents = rlm.agents cfg.extensions.recursive-language-models (
                      attrNames ((optionalAttrs cfg.enableMcpIntegration config.programs.mcp.servers) // mergedMcp)
                    );
                    context = mkDefault renderedContext;

                    settings =
                      lib.recursiveUpdate
                        (lib.recursiveUpdate (
                          (removeAttrs cfg.settings [
                            "plugins"
                            "mcp"
                          ])
                          // optionalAttrs (mergedPlugins != [ ]) { plugins = mergedPlugins; }
                          // optionalAttrs (mergedMcp != { }) { mcp = mergedMcp; }
                        ) (clm.settings cfg.extensions.context-language-models))
                        (rlm.settings cfg.extensions.recursive-language-models pkgs config.programs.opencode.package);

                    cli =
                      (removeAttrs cfg.cli [
                        "plugins"
                        "terminal"
                      ])
                      // optionalAttrs (cfg.terminal-title.enable || cfg.cli ? terminal) { terminal = cliTerminal; }
                      // optionalAttrs (mergedCliPlugins != [ ]) { plugins = mergedCliPlugins; };

                    web = {
                      enable = cfg.web.enable;
                      extraArgs = cfg.web.extraArgs;
                    };
                  };

                  xdg.desktopEntries.opencode = mkIf (cfg.desktopEntry && config.programs.opencode.enable) {
                    name = "OpenCode";
                    comment = "AI coding agent (terminal UI)";
                    icon = "utilities-terminal";
                    exec = concatStringsSep " " opencodeCommand;
                    terminal = true;
                    categories = [
                      "Development"
                      "Utility"
                    ];
                  };
                }
                # Stylix's opencode target writes tui.json, which OpenCode 2 ignores; cli.theme sets the theme.
                // optionalAttrs (options ? stylix) { stylix.targets.opencode.enable = mkDefault false; };
              }
            )
          ];
        }
      )
    ];

  meta = {
    name = "opencode";
    dependencies = [ { modules = [ "agent-launch" ]; } ];
  };
}
