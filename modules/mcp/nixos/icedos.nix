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

        let
          # mcp_1 now stores an issuer field that fastmcp 3.4.7's storage snapshot predates.
          staleTest = "test_storage_data_structure";
          upstream = pkgs.python3Packages.fastmcp;
          fixed = upstream.version != "3.4.7" || lib.elem staleTest upstream.disabledTests;
          mcp-nixos =
            lib.warnIf fixed
              "nixos-mcp: nixpkgs has fastmcp ${upstream.version}; drop the fastmcp test override in modules/mcp/nixos/icedos.nix"
              (
                if fixed then
                  pkgs.mcp-nixos
                else
                  pkgs.mcp-nixos.override {
                    python3Packages = pkgs.python3Packages.overrideScope (
                      _: prev: {
                        fastmcp = prev.fastmcp.overridePythonAttrs (old: {
                          disabledTests = old.disabledTests ++ [ staleTest ];
                        });
                      }
                    );
                  }
              );
        in
        {
          environment.systemPackages = [ mcp-nixos ];
          icedos.ai-tools.mcp.servers.nixos.command = lib.getExe mcp-nixos;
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
