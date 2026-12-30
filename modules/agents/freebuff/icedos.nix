{ icedosLib, lib, ... }:

let
  inherit (icedosLib) mkBoolOption mkStrListOption mkStrOption;
  titleDefaults = (lib.importTOML ./config.toml).icedos.ai-tools.agents.freebuff.terminal-title;
in
{
  options.icedos.ai-tools.agents.freebuff = {
    # Terminal title "<glyph> <topic>"; a pty proxy reads freebuff's own per-prompt title.
    terminal-title = {
      enable = mkBoolOption { default = titleDefaults.enable; };
      idleGlyph = mkStrOption { default = titleDefaults.idleGlyph; };
      workingGlyphs = mkStrListOption { default = titleDefaults.workingGlyphs; };
    };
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
          llmAgents = config.icedos.ai-tools.llm-agents.agents;
          freebuff =
            if llmAgents == "all" || lib.elem "freebuff" llmAgents then
              pkgs.freebuff
            else
              pkgs.callPackage ./package.nix { };
          titleCfg = config.icedos.ai-tools.agents.freebuff.terminal-title;

          # title_proxy.py imports the shared title modules, so they share one directory.
          titleScripts = pkgs.runCommand "freebuff-title-scripts" { } ''
            mkdir -p $out
            cp ${../lib/terminal-title/terminal_title.py} $out/terminal_title.py
            cp ${../lib/terminal-title/tool_state.py} $out/tool_state.py
            cp ${./title_proxy.py} $out/title_proxy.py
          '';

          wrapped = pkgs.writeShellScriptBin "freebuff" ''
            exec ${pkgs.python3}/bin/python3 ${titleScripts}/title_proxy.py \
              --real ${freebuff}/bin/freebuff \
              --idle-glyph ${lib.escapeShellArg titleCfg.idleGlyph} \
              --working-glyphs ${lib.escapeShellArg (lib.concatStringsSep " " titleCfg.workingGlyphs)} \
              ${lib.optionalString (pkgs ? agent-title) "--agent-title ${pkgs.agent-title}/bin/agent-title"} \
              -- "$@"
          '';
        in
        {
          environment.systemPackages = [ (if titleCfg.enable then wrapped else freebuff) ];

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
