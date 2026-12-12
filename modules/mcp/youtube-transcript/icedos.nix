{ icedosLib, lib, ... }:

let
  inherit (icedosLib) mkEnumOption mkStrListOption;
  defaults = (lib.importTOML ./config.toml).icedos.ai-tools.mcp.youtube-transcript;
in
{
  options.icedos.ai-tools.mcp.youtube-transcript = {
    # Agents that get this server; empty gives it to every agent.
    agents = mkStrListOption { default = defaults.agents; };

    # How the MCP gateway runs this server: global, per-agent or stdio.
    gatewayMode =
      mkEnumOption
        {
          path = "icedos.ai-tools.mcp.youtube-transcript.gatewayMode";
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
          cfg = config.icedos.ai-tools.mcp.youtube-transcript;
          package = import ./package.nix { inherit pkgs; };
        in
        {
          environment.systemPackages = [ package ];

          # `agents` scopes the entry: empty publishes it to every agent, a list keeps it
          # in those agents' MCP config only.
          icedos.ai-tools.mcp.servers.youtube-transcript = {
            command = lib.getExe package;
            inherit (cfg) agents;
          };
          icedos.ai-tools.mcp.gateway.modes.youtube-transcript = lib.mkDefault cfg.gatewayMode;
        }
      )
    ];

  meta = {
    name = "youtube-transcript-mcp";
    description = "YouTube transcript MCP server: transcripts, timestamped segments and video metadata";
  };
}
