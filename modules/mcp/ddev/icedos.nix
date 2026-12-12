{ icedosLib, lib, ... }:

let
  inherit (icedosLib) mkAttrsOfOption mkEnumOption mkIntBetweenOption;
  defaults = (lib.importTOML ./config.toml).icedos.ai-tools.mcp.ddev;
in
{
  options.icedos.ai-tools.mcp.ddev = {
    # Tool-call timeout in milliseconds for agents that honour it.
    timeout = mkIntBetweenOption {
      path = "icedos.ai-tools.mcp.ddev.timeout";
      source = ./config.toml;
      default = defaults.timeout;
    } 1000 86400000;

    skills = mkAttrsOfOption { default = defaults.skills; } lib.types.lines;

    # How the MCP gateway runs this server: global, per-agent or stdio.
    gatewayMode =
      mkEnumOption
        {
          path = "icedos.ai-tools.mcp.ddev.gatewayMode";
          source = ./config.toml;
          default = defaults.gatewayMode;
        }
        [
          "global"
          "per-agent"
          "stdio"
        ];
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
          cfg = config.icedos.ai-tools.mcp.ddev;
          package = import ./package.nix { inherit pkgs; };
        in
        {
          environment.systemPackages = [ package ];

          icedos.ai-tools.mcp.servers.ddev = {
            command = lib.getExe package;
            inherit (cfg) timeout;
          };
          icedos.ai-tools.mcp.gateway.modes.ddev = lib.mkDefault cfg.gatewayMode;

          icedos.ai-tools.skills.pool = lib.mapAttrs (_: lib.mkDefault) cfg.skills;
        }
      )
    ];

  meta = {
    name = "ddev-mcp";
    description = "DDEV MCP server that runs ddev commands for local web projects";
  };
}
