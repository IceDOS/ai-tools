{ icedosLib, lib, ... }:

{
  options.icedos.ai-tools.integrations.agent-relay =
    let
      inherit (icedosLib)
        mkBoolOption
        mkEnumOption
        mkIntBetweenOption
        mkStrListOption
        mkStrOption
        ;
      inherit ((lib.importTOML ./config.toml).icedos.ai-tools.integrations.agent-relay)
        hopLimit
        statusSegment
        historyDays
        web
        ;
    in
    {
      hopLimit = mkIntBetweenOption {
        path = "icedos.ai-tools.integrations.agent-relay.hopLimit";
        source = ./config.toml;
        default = hopLimit;
      } 1 100;

      statusSegment = mkBoolOption { default = statusSegment; };

      historyDays = mkIntBetweenOption {
        path = "icedos.ai-tools.integrations.agent-relay.historyDays";
        source = ./config.toml;
        default = historyDays;
      } 1 3650;

      web = {
        # mkBoolOption does not strip the validation keys, so it takes no path/source.
        enable = mkBoolOption { default = web.enable; };

        port = mkIntBetweenOption {
          path = "icedos.ai-tools.integrations.agent-relay.web.port";
          source = ./config.toml;
          default = web.port;
        } 1024 65535;

        theme =
          mkEnumOption
            {
              path = "icedos.ai-tools.integrations.agent-relay.web.theme";
              source = ./config.toml;
              default = web.theme;
            }
            [
              "system"
              "dark"
              "light"
            ];

        muteDurations = mkStrListOption { default = web.muteDurations; };

        listen = mkStrOption { default = web.listen; };

        allowHosts = mkStrListOption { default = web.allowHosts; };

        auth =
          mkEnumOption
            {
              path = "icedos.ai-tools.integrations.agent-relay.web.auth";
              source = ./config.toml;
              default = web.auth;
            }
            [
              "auto"
              "token"
              "none"
            ];

        trustProxy = mkBoolOption { default = web.trustProxy; };

        notifications = {
          mode =
            mkEnumOption
              {
                path = "icedos.ai-tools.integrations.agent-relay.web.notifications.mode";
                source = ./config.toml;
                default = web.notifications.mode;
              }
              [
                "system"
                "sound"
                "both"
                "none"
              ];

          trigger =
            mkEnumOption
              {
                path = "icedos.ai-tools.integrations.agent-relay.web.notifications.trigger";
                source = ./config.toml;
                default = web.notifications.trigger;
              }
              [
                "any"
                "direct"
              ];

          muted = mkBoolOption { default = web.notifications.muted; };
        };
      };
    };

  outputs.nixosModules =
    { repoUrl, ... }:
    [
      (
        {
          config,
          icedosLib,
          lib,
          pkgs,
          ...
        }:

        let
          inherit (lib) mkIf optionalAttrs;
          cfg = config.icedos.ai-tools.integrations.agent-relay;
          pkg = pkgs.callPackage ./package.nix { };
          lib' = "${pkg}/lib/agent-relay";
          has = name: icedosLib.hasModule { inherit config repoUrl name; };

          # Loopback listen needs no allow-list; any other bind takes the token, and allowHosts adds names.
          webListenLoopback = builtins.elem cfg.web.listen [
            "127.0.0.1"
            "::1"
            "localhost"
            "[::1]"
          ];
          webExecFlags = lib.concatStringsSep " " (
            [
              "--port"
              (toString cfg.web.port)
              "--host"
              cfg.web.listen
              "--auth"
              cfg.web.auth
            ]
            ++ lib.optionals (cfg.web.allowHosts != [ ]) [
              "--allow-host"
              (lib.escapeShellArg (lib.concatStringsSep "," cfg.web.allowHosts))
            ]
            ++ lib.optional cfg.web.trustProxy "--trust-proxy"
            ++ lib.optional (!webListenLoopback) "--no-exit"
          );

          claudeMcpConfig = pkgs.writeText "agent-relay-mcp.json" (
            builtins.toJSON {
              mcpServers.agent-relay = {
                type = "stdio";
                command = "${pkg}/bin/agent-relay-mcp";
                args = [ "claude" ];
              };
            }
          );
        in
        {
          # `icedos ai relay` is the only place the pkg is named for the user; it stays off PATH.
          icedos.system.toolset.commands = [
            {
              command = "ai";
              help = "AI tooling";

              commands = [
                {
                  command = "relay";
                  bin = "${pkg}/bin/agent-relay";
                  help = "agent relay: groups, channels, DMs, spawn, web UI";
                }
              ];
            }
          ];

          # `//` is shallow, so every agent key stays inside one `agents` value.
          icedos.ai-tools = {
            skills.pool.agent-relay-scripts = builtins.readFile ./skills/agent-relay-scripts/SKILL.md;
            skills.pool.agent-relay-planner = builtins.readFile ./skills/agent-relay-planner/SKILL.md;
            skills.pool.agent-relay-plan-first = builtins.readFile ./skills/agent-relay-plan-first/SKILL.md;
            skills.pool.agent-relay-worker = builtins.readFile ./skills/agent-relay-worker/SKILL.md;

            agents =
              { }
              // optionalAttrs (has "pi-agent") {
                pi-agent.extensions.inline.agent-relay = ''
                  export { default } from "${lib'}/pi-extension.ts";
                '';
              }
              // optionalAttrs (has "claude-code") {
                claude-code.extraArgs = [
                  "--mcp-config"
                  "${claudeMcpConfig}"
                  # One argv entry: as a separate value the variadic flag eats the next positional,
                  # which is the user's prompt ("entries must be tagged").
                  "--dangerously-load-development-channels=server:agent-relay"
                ];
              }
              // optionalAttrs (has "antigravity") {
                antigravity = {
                  extra-mcp-servers.agent-relay = {
                    command = "${pkg}/bin/agent-relay-mcp";
                    args = [ "agy" ];
                  };
                  launchWrapper = [ "${pkg}/bin/agent-relay-agy" ];
                };
              }
              // optionalAttrs (has "opencode") {
                opencode = {
                  plugins = [ "${lib'}/opencode" ];
                  extra-mcp-servers.agent-relay = {
                    type = "local";
                    command = [
                      "${pkg}/bin/agent-relay-mcp"
                      "opencode"
                    ];
                  };
                };
              };
          }
          // optionalAttrs (has "agent-launch") {
            integrations.agent-launch.relayIds = true;
          };

          # The port is reachable from the LAN only when the service is bound beyond loopback.
          networking.firewall.allowedTCPPorts = mkIf (cfg.web.enable && !webListenLoopback) [ cfg.web.port ];

          home-manager.sharedModules = [
            (
              {
                config,
                lib,
                pkgs,
                ...
              }:
              {
                xdg.configFile."agent-relay/config.json".text = builtins.toJSON (
                  {
                    inherit (cfg) hopLimit historyDays;
                    web = {
                      port = cfg.web.port;
                      theme = cfg.web.theme;
                      muteDurations = cfg.web.muteDurations;
                      listen = cfg.web.listen;
                      allowHosts = cfg.web.allowHosts;
                      auth = cfg.web.auth;
                      trustProxy = cfg.web.trustProxy;
                      notifications = {
                        mode = cfg.web.notifications.mode;
                        trigger = cfg.web.notifications.trigger;
                        muted = cfg.web.notifications.muted;
                      };
                    };
                  }
                  # The web UI follows stylix like GTK and Qt do; without it the UI keeps its own toggle.
                  // optionalAttrs ((config.stylix.enable or false) && config.lib ? stylix) {
                    theme = {
                      inherit (config.stylix) polarity;
                      colors = lib.genAttrs (map (n: "base0${n}") (lib.stringToCharacters "0123456789ABCDEF")) (
                        n: "#${config.lib.stylix.colors.${n}}"
                      );
                      fonts = {
                        sans = config.stylix.fonts.sansSerif.name;
                        mono = config.stylix.fonts.monospace.name;
                      };
                    };
                  }
                );

                home.sessionVariables = lib.mkMerge [
                  (mkIf (!cfg.statusSegment) { ALIMIT_RELAY_SEGMENT = "0"; })
                  (mkIf (!cfg.web.enable) { AGENT_RELAY_NO_WEB = "1"; })
                ];

                # Loopback starts on the first link and exits when the group is gone.
                # Non-loopback binds stay up from boot so LAN/Tailscale clients can connect.
                systemd.user.services.agent-relay-web = mkIf cfg.web.enable (
                  {
                    Unit.Description = "agent-relay chat web UI";

                    Service = {
                      ExecStart = "${pkg}/bin/agent-relay-web ${webExecFlags}";
                      # spawn runs tmux, which is on no system PATH and missing from a unit's env.
                      Environment = [
                        "AGENT_RELAY_TMUX=${pkgs.tmux}/bin/tmux"
                      ]
                      ++ lib.optional (has "alimit") "AGENT_RELAY_ALIMIT=${
                        lib.getExe (pkgs.callPackage ../alimit/package.nix { })
                      }";
                      Restart = if webListenLoopback then "no" else "on-failure";
                    }
                    // lib.optionalAttrs (!webListenLoopback) {
                      RestartSec = 5;
                      RestartPreventExitStatus = 2;
                    };
                  }
                  // lib.optionalAttrs (!webListenLoopback) {
                    Install.WantedBy = [ "default.target" ];
                  }
                );

                programs.claude-code = mkIf (config.programs.claude-code.enable or false) {
                  settings.hooks.UserPromptSubmit = [
                    {
                      hooks = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook claude-prompt";
                        }
                      ];
                    }
                  ];
                  settings.hooks.SessionStart = [
                    {
                      matcher = "resume";
                      hooks = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook claude-session-start";
                        }
                      ];
                    }
                  ];
                  settings.hooks.Stop = [
                    {
                      hooks = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook claude-stop";
                        }
                      ];
                    }
                  ];
                  settings.hooks.Interrupt = [
                    {
                      hooks = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook claude-interrupt";
                        }
                      ];
                    }
                  ];
                  settings.hooks.StopFailure = [
                    {
                      hooks = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook claude-stop-failure";
                        }
                      ];
                    }
                  ];
                };

                xdg.configFile."gemini/hooks.json" = mkIf (has "antigravity") {
                  text = builtins.toJSON {
                    agent-relay = {
                      enabled = true;
                      SessionStart = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook agy-session-start";
                          timeout = 30;
                        }
                      ];
                      PreInvocation = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook agy-pre-invocation";
                          timeout = 30;
                        }
                      ];
                      Stop = [
                        {
                          type = "command";
                          command = "${pkg}/bin/agent-relay-hook agy-stop";
                          timeout = 30;
                        }
                      ];
                    };
                  };
                };
              }
            )
          ];
        }
      )
    ];

  meta.name = "agent-relay";
}
