{ icedosLib, lib, ... }:

let
  inherit (icedosLib) mkNonEmptyStrOption mkStrListOption;
  defaults = (lib.importTOML ./config.toml).icedos.ai-tools.skills.ponytail;
  source = lib.importJSON ./source.json;
in
{
  options.icedos.ai-tools.skills.ponytail = {
    owner = mkNonEmptyStrOption { default = defaults.owner; };
    repo = mkNonEmptyStrOption { default = defaults.repo; };
    rev = mkNonEmptyStrOption { default = source.rev; };
    hash = mkNonEmptyStrOption { default = source.hash; };
    skills = mkStrListOption { default = defaults.skills; };
    autoload = mkStrListOption { default = defaults.autoload; };
  };

  outputs.nixosModules =
    { repoUrl, ... }:
    [
      (
        {
          config,
          lib,
          pkgs,
          ...
        }:

        let
          has = name: icedosLib.hasModule { inherit config repoUrl name; };
          cfg = config.icedos.ai-tools.skills.ponytail;
          # The pi status line names the plugin and spells out the level next to the icons that
          # already say both, so patch-status.mjs hides the status at the default level and drops the words.
          src = pkgs.applyPatches {
            name = "ponytail-source";
            src = pkgs.fetchFromGitHub {
              inherit (cfg)
                owner
                repo
                rev
                hash
                ;
            };
            postPatch = ''
              ${pkgs.nodejs}/bin/node ${./patch-status.mjs} pi-extension/index.js
            '';
          };
        in
        {
          # The repo is also a Claude Code plugin and a pi package; both ship these skills themselves.
          # Claude refuses its hook files and band module through a skills-dir symlink into the store; a plugin dir resolves the link first.
          home-manager.sharedModules = [
            { programs.claude-code.settings.env.CLAUDE_CODE_PLUGIN_DIRS = "${src}"; }
          ];

          # Keys of absent agent modules must be omitted, not set to {}.
          icedos.ai-tools = {
            skills.pool = lib.mapAttrs (_: lib.mkDefault) (
              import ../../mcp/lib/upstream-skills.nix { inherit lib; } "${src}/skills" cfg.skills
            );

            rules = lib.listToAttrs (
              map (name: {
                name = "${name}-autoload";
                value = lib.mkDefault ''
                  # Autoload ${name}

                  At session start, before any other step, load the `${name}` skill and keep it active for the whole session. A plugin may list it as `<plugin>:${name}`.
                '';
              }) cfg.autoload
            );

            plugins.pool.ponytail = src;

            agents.pool = {
              claude-code = lib.mkIf (has "claude-code") {
                excludeSkills = cfg.skills;
              };
              pi-agent = lib.mkIf (has "pi-agent") {
                globalPlugins = [ "ponytail" ];
                excludeSkills = cfg.skills;
              };
              opencode = lib.mkIf (has "opencode") {
                globalPlugins = [ "ponytail" ];
                excludeSkills = cfg.skills;
              };
            };
          };
        }
      )
    ];

  meta = {
    name = "ponytail";
    description = "Ponytail lazy-senior-dev skills for every agent";
  };
}
