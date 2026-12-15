{ ... }:

{
  outputs.nixosModules =
    { ... }:
    [
      (
        { lib, pkgs, ... }:

        let
          freebuff = pkgs.callPackage ./package.nix { };
        in
        {
          environment.systemPackages = [ freebuff ];

          icedos.ai-tools.integrations.agent-launch.agents.freebuff = {
            command = lib.mkDefault [ "freebuff" ];
            label = lib.mkDefault "Freebuff";
          };
        }
      )
    ];

  meta = {
    name = "freebuff";
    description = "Freebuff, a free terminal coding agent";
    dependencies = [ { modules = [ "agent-launch" ]; } ];
  };
}
