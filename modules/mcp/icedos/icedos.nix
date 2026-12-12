{ icedosLib, lib, ... }:

let
  defaults = (lib.importTOML ./config.toml).icedos.ai-tools.mcp.icedos;
in
{
  options.icedos.ai-tools.mcp.icedos = {
    # Tool-call timeout in milliseconds for agents that honour it.
    timeout = icedosLib.mkIntBetweenOption {
      path = "icedos.ai-tools.mcp.icedos.timeout";
      source = ./config.toml;
      default = defaults.timeout;
    } 1000 86400000;

    # How the MCP gateway runs this server: global, per-agent or stdio.
    gatewayMode =
      icedosLib.mkEnumOption
        {
          path = "icedos.ai-tools.mcp.icedos.gatewayMode";
          source = ./config.toml;
          default = defaults.gatewayMode;
        }
        [
          "global"
          "per-agent"
          "stdio"
        ];

    build = {
      hosts = icedosLib.mkStrListOption { default = defaults.build.hosts; };
      remoteExec = icedosLib.mkBoolOption { default = defaults.build.remoteExec; };

      minFreeGb = icedosLib.mkIntBetweenOption {
        path = "icedos.ai-tools.mcp.icedos.build.minFreeGb";
        source = ./config.toml;
        default = defaults.build.minFreeGb;
      } 0 100000;

      pressureLimit = icedosLib.mkIntBetweenOption {
        path = "icedos.ai-tools.mcp.icedos.build.pressureLimit";
        source = ./config.toml;
        default = defaults.build.pressureLimit;
      } 0 100;
    };

    storage = {
      drives = icedosLib.mkAttrsOfOption { default = defaults.storage.drives; } (
        lib.types.enum [
          "random"
          "sequential"
        ]
      );

      priority = icedosLib.mkStrListOption { default = defaults.storage.priority; };

      reserveGb = icedosLib.mkIntBetweenOption {
        path = "icedos.ai-tools.mcp.icedos.storage.reserveGb";
        source = ./config.toml;
        default = defaults.storage.reserveGb;
      } 0 100000;

      largeGb = icedosLib.mkIntBetweenOption {
        path = "icedos.ai-tools.mcp.icedos.storage.largeGb";
        source = ./config.toml;
        default = defaults.storage.largeGb;
      } 0 100000;

      maxFlakeCopyMb = icedosLib.mkIntBetweenOption {
        path = "icedos.ai-tools.mcp.icedos.storage.maxFlakeCopyMb";
        source = ./config.toml;
        default = defaults.storage.maxFlakeCopyMb;
      } 0 1000000;
    };

    # Skills for this module (name = SKILL.md), loaded by every agent via icedos.ai-tools.skills.pool.
    skills = icedosLib.mkAttrsOfOption { default = defaults.skills; } lib.types.lines;
  };

  outputs.nixosModules =
    { ... }:
    [
      (
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          # pyproject caps mcp<2.
          python = import ../lib/python-mcp1.nix { inherit pkgs; };

          icedosMcpServer = python.pkgs.buildPythonApplication {
            pname = "icedos-mcp-server";
            version = "0.1.0";
            pyproject = true;

            src = builtins.path {
              path = ./src;
              name = "icedos-mcp-server-src";
              filter =
                path: _:
                let
                  rel = lib.removePrefix (toString ./src + "/") (toString path);
                in
                rel == "pyproject.toml" || rel == "icedos_mcp" || lib.hasPrefix "icedos_mcp/" rel;
            };

            build-system = [ python.pkgs.hatchling ];

            dependencies = with python.pkgs; [
              mcp
              tomlkit
              httpx
            ];

            pythonImportsCheck = [ "icedos_mcp" ];

            mainProgram = "icedos-mcp-server";
          };

          knownDesktopServers = [ "kwin-mcp" ];
          enabledDesktopServers = builtins.filter (
            s: builtins.hasAttr s (config.icedos.ai-tools.mcp.servers or { })
          ) knownDesktopServers;

          settingsFile = pkgs.writeText "icedos-mcp-settings.json" (
            builtins.toJSON {
              inherit (config.icedos.ai-tools.mcp.icedos) build storage;
              desktopControlTools = enabledDesktopServers;
            }
          );

          hostSettingsFile = pkgs.writeText "icedos-mcp-host-settings.json" (
            builtins.toJSON { inherit (config.icedos.ai-tools.mcp.icedos) storage; }
          );
        in
        {
          # Skills for this module, added to the shared icedos.ai-tools.skills.pool.
          icedos.ai-tools.skills.pool = lib.mapAttrs (
            _: lib.mkDefault
          ) config.icedos.ai-tools.mcp.icedos.skills;

          environment.systemPackages = [ icedosMcpServer ];

          # Host storage settings for this PC to read over ssh (no build.hosts).
          environment.etc."icedos/mcp-settings.json".source = hostSettingsFile;

          icedos.ai-tools.mcp.servers.icedos = {
            command = "icedos";
            args = [
              "mcp"
              "serve"
            ];
            inherit (config.icedos.ai-tools.mcp.icedos) timeout;
          };

          icedos.ai-tools.mcp.gateway.modes.icedos =
            lib.mkDefault config.icedos.ai-tools.mcp.icedos.gatewayMode;

          icedos.system.toolset.commands = [
            {
              command = "mcp";
              help = "MCP server for AI agent integration";

              commands = [
                {
                  command = "serve";
                  help = "start the IceDOS MCP server (stdio); tools use a temp config copy unless --live";
                  script = "ICEDOS_MCP_RSYNC=${pkgs.rsync}/bin/rsync ICEDOS_CONFIG_DIR=${config.icedos.configurationLocation}/.. ICEDOS_MCP_SETTINGS=${settingsFile} exec ${icedosMcpServer}/bin/icedos-mcp-server \"$@\"";
                  completion.files = false;
                }
              ];
            }
          ];

          icedos.system.tips.list = [
            "Add icedos mcp serve to your AI assistant so it can manage this machine for you."
            "An AI assistant connected with icedos mcp serve can turn modules on or off for you."
            "An AI assistant connected with icedos mcp serve can find and explain any setting."
            "An AI assistant connected with icedos mcp serve can check health and free disk space."
          ];
        }
      )
    ];

  meta = {
    name = "mcp-server";
    description = "MCP server for AI agent integration with IceDOS";
  };
}
