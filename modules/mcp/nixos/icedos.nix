{ icedosLib, lib, ... }:

{
  options.icedos.ai-tools.mcp.nixos = {
    skills = icedosLib.mkAttrsOfOption {
      default = (lib.importTOML ./config.toml).icedos.ai-tools.mcp.nixos.skills;
    } lib.types.lines;

    # How the MCP gateway runs this server: global, per-agent or stdio.
    gatewayMode =
      icedosLib.mkEnumOption
        {
          path = "icedos.ai-tools.mcp.nixos.gatewayMode";
          source = ./config.toml;
          default = (lib.importTOML ./config.toml).icedos.ai-tools.mcp.nixos.gatewayMode;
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

        {
          environment.systemPackages = [ pkgs.mcp-nixos ];
          icedos.ai-tools.mcp.servers.nixos.command = lib.getExe pkgs.mcp-nixos;
          icedos.ai-tools.mcp.gateway.modes.nixos =
            lib.mkDefault config.icedos.ai-tools.mcp.nixos.gatewayMode;
          icedos.ai-tools.skills.pool = lib.mapAttrs (
            _: lib.mkDefault
          ) config.icedos.ai-tools.mcp.nixos.skills;
        }
      )
    ];

  meta = {
    name = "nixos-mcp";
    description = "MCP server for nixpkgs packages, NixOS and Home Manager options, flakes and the NixOS wiki";
  };
}
