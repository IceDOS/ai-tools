{
  cfg,
  icedosLib,
  lib,
  ...
}:

let
  agents = [
    "claude-code"
    "antigravity"
    "opencode"
    "pi-agent"
  ];
in
{
  options.icedos.ai-tools =
    let
      inherit (icedosLib) mkAttrsOfOption mkEitherOption mkStrListOption;

      defaults = (lib.importTOML ./config.toml).icedos.ai-tools;
    in
    {
      # Rules every agent loads: name = markdown.
      rules = mkAttrsOfOption { default = defaults.rules; } lib.types.lines;

      # Skills every agent loads: name = full SKILL.md content.
      skills.pool = mkAttrsOfOption { default = defaults.skills.pool; } lib.types.lines;

      # Global plugin storage: name = store path. Agents load ones listed in agents.pool.<agent>.globalPlugins.
      plugins.pool = mkAttrsOfOption { default = defaults.plugins.pool; } (
        lib.types.either lib.types.path lib.types.str
      );

      # The agent modules: per-agent overrides, skills views, and the shared tree.
      agents = {
        # Per-agent overrides and additions, published by each agent module from its own
        # icedos.ai-tools.agents.<agent> options: skills, plugins, globalPlugins and
        # excluded skill names.
        pool = lib.genAttrs agents (_: {
          skills = mkAttrsOfOption { default = { }; } lib.types.lines;
          plugins = mkAttrsOfOption { default = { }; } (lib.types.either lib.types.path lib.types.str);
          globalPlugins = mkStrListOption { default = [ ]; };
          excludeSkills = mkStrListOption { default = [ ]; };
        });

        # Per-agent skill views: list of skill names present in view/<agent>/skills.
        views = lib.genAttrs agents (_: {
          skills = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            readOnly = true;
            internal = true;
            description = "List of skill names in this agent's skills view.";
          };
        });

        # Shared agents tree derivation: holding global/, per-agent/, and view/ symlinks.
        dir = lib.mkOption {
          type = lib.types.package;
          readOnly = true;
          internal = true;
          description = "Derivation containing the shared agents tree.";
        };
      };

      # Agents whose package comes from github:numtide/llm-agents.nix instead of nixpkgs or this repo;
      # "all" covers every enabled one.
      llm-agents.agents = mkEitherOption { default = defaults.llm-agents.agents; } (lib.types.enum [
        "all"
      ]) (lib.types.listOf (lib.types.enum (agents ++ [ "freebuff" ])));

      # The MCP gateway and the servers it can route.
      mcp = {
        # MCP servers every agent loads: name = programs.mcp.servers entry. An entry
        # with a non-empty `agents` list is scoped: it stays out of the shared
        # registry and lands only in those agents' MCP config.
        servers = mkAttrsOfOption { default = defaults.mcp.servers; } lib.types.anything;

        # Servers whose entry names this agent in `agents`, in programs.mcp.servers
        # shape. Agent modules merge them into their own registry.
        servers-for = lib.genAttrs agents (
          _:
          lib.mkOption {
            type = lib.types.attrsOf lib.types.anything;
            readOnly = true;
            internal = true;
            description = "MCP servers scoped to this agent, resolved for the gateway.";
          }
        );

        gateway = {
          # How the gateway runs each server: name = global (one process for every
          # agent), per-agent (one per agent session) or stdio (not routed). Each MCP
          # module fills in its own entry; only the mcp gateway module reads the result.
          modes = mkAttrsOfOption { default = { }; } (
            lib.types.enum [
              "global"
              "per-agent"
              "stdio"
            ]
          );
        };

        # URLs of the servers the MCP gateway fronts: name = http url. Only the
        # mcp gateway module fills it; internal, since it just shapes what agents get.
        endpoints = mkAttrsOfOption {
          default = { };
          internal = true;
        } lib.types.str;
      };
    };

  # Only pulled in when an agent uses it.
  inputs = lib.optionalAttrs (cfg.ai-tools.llm-agents.agents != [ ]) {
    llm-agents = {
      url = "github:numtide/llm-agents.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs.nixosModules =
    { inputs, ... }:
    lib.optional (inputs ? llm-agents) (import ./llm-agents.nix { inherit (inputs) llm-agents; })
    ++ [
      (
        {
          config,
          lib,
          pkgs,
          ...
        }:

        let
          servers = config.icedos.ai-tools.mcp.servers;
          endpoints = config.icedos.ai-tools.mcp.endpoints;

          # An entry's `agents` list scopes it to those agents; empty means every agent.
          # The key is icedos-only, so it never reaches an agent's own MCP config.
          scopedTo = server: server.agents or [ ];
          unscoped = lib.filterAttrs (_: server: scopedTo server == [ ]) servers;
          forAgent = agent: lib.filterAttrs (_: server: lib.elem agent (scopedTo server)) servers;

          unknownAgents = lib.filter (
            name: lib.any (agent: !lib.elem agent agents) (scopedTo servers.${name})
          ) (lib.attrNames servers);

          # A routed server is dialled through the gateway; the rest stay as registered.
          # Keep its timeout, since the http entry has no command the agents could read it from.
          resolve =
            name: server:
            if endpoints ? ${name} then
              {
                type = "http";
                url = endpoints.${name};
              }
              // lib.optionalAttrs (server ? timeout) { inherit (server) timeout; }
            else
              server;

          # Scoped entries never reach the shared registry; mcp.servers-for hands them to their agents.
          resolved = lib.mapAttrs (name: server: resolve name (removeAttrs server [ "agents" ])) unscoped;

          # Agents outside Home Manager read the common mcpServers JSON, where remote servers need a type.
          standalone = lib.mapAttrs (
            _: server: lib.optionalAttrs (server ? url) { type = "http"; } // server
          ) resolved;

          globalSkills = config.icedos.ai-tools.skills.pool;
          globalPlugins = config.icedos.ai-tools.plugins.pool;
          perAgentConfig = config.icedos.ai-tools.agents.pool;

          globalSkillFiles = lib.mapAttrs (
            name: content: pkgs.writeText "${name}-SKILL.md" content
          ) globalSkills;

          perAgentSkillFiles = lib.genAttrs agents (
            agent:
            lib.mapAttrs (name: content: pkgs.writeText "${agent}-${name}-SKILL.md" content) (
              perAgentConfig.${agent}.skills or { }
            )
          );

          # Symlinks: global + per-agent merged, per-agent wins, minus excludeSkills.
          viewSkills = lib.genAttrs agents (
            agent:
            let
              pSkills = perAgentConfig.${agent}.skills or { };
              exclude = perAgentConfig.${agent}.excludeSkills or [ ];
            in
            lib.filterAttrs (name: _: !lib.elem name exclude) (
              (lib.mapAttrs (name: _: "../../../global/skills/${name}") globalSkills)
              // (lib.mapAttrs (name: _: "../../../per-agent/${agent}/skills/${name}") pSkills)
            )
          );

          agentsTree = pkgs.runCommand "icedos-agents" { } ''
            mkdir -p "$out"/global/skills "$out"/global/plugins

            ${lib.concatStringsSep "\n" (
              lib.mapAttrsToList (name: file: ''
                mkdir -p "$out"/global/skills/${lib.escapeShellArg name}
                cp "${file}" "$out"/global/skills/${lib.escapeShellArg name}/SKILL.md
              '') globalSkillFiles
            )}

            ${lib.concatStringsSep "\n" (
              lib.mapAttrsToList (name: path: ''
                ln -s ${lib.escapeShellArg (toString path)} "$out"/global/plugins/${lib.escapeShellArg name}
              '') globalPlugins
            )}

            ${lib.concatStringsSep "\n" (
              map (
                agent:
                let
                  pSkills = perAgentSkillFiles.${agent};
                  pPlugins = perAgentConfig.${agent}.plugins or { };
                  vSkills = viewSkills.${agent};
                in
                ''
                  mkdir -p "$out"/per-agent/${agent}/skills "$out"/per-agent/${agent}/plugins "$out"/view/${agent}/skills

                  ${lib.concatStringsSep "\n" (
                    lib.mapAttrsToList (name: file: ''
                      mkdir -p "$out"/per-agent/${agent}/skills/${lib.escapeShellArg name}
                      cp "${file}" "$out"/per-agent/${agent}/skills/${lib.escapeShellArg name}/SKILL.md
                    '') pSkills
                  )}

                  ${lib.concatStringsSep "\n" (
                    lib.mapAttrsToList (name: path: ''
                      ln -s ${lib.escapeShellArg (toString path)} "$out"/per-agent/${agent}/plugins/${lib.escapeShellArg name}
                    '') pPlugins
                  )}

                  ${lib.concatStringsSep "\n" (
                    lib.mapAttrsToList (name: target: ''
                      ln -s ${lib.escapeShellArg target} "$out"/view/${agent}/skills/${lib.escapeShellArg name}
                    '') vSkills
                  )}
                ''
              ) agents
            )}
          '';
        in
        {
          assertions = [
            {
              assertion = unknownAgents == [ ];
              message = ''
                icedos.ai-tools.mcp.servers entries name agents that do not exist: ${lib.concatStringsSep ", " unknownAgents}.
                Known agents: ${lib.concatStringsSep ", " agents}. An empty `agents` list
                gives the server to every agent.
              '';
            }
          ];

          icedos.ai-tools.agents.dir = agentsTree;
          icedos.ai-tools.agents.views = lib.genAttrs agents (agent: {
            skills = lib.attrNames viewSkills.${agent};
          });

          icedos.ai-tools.mcp.servers-for = lib.genAttrs agents (
            agent: lib.mapAttrs (name: server: resolve name (removeAttrs server [ "agents" ])) (forAgent agent)
          );

          # mkDefault per server, so a same-named home-manager programs.mcp.servers entry wins.
          home-manager.sharedModules = [
            {
              xdg.dataFile."icedos/agents".source = config.icedos.ai-tools.agents.dir;
            }
          ]
          ++ lib.optionals (servers != { }) [
            {
              programs.mcp = {
                enable = lib.mkDefault true;
                servers = lib.mapAttrs (_: lib.mkDefault) resolved;
              };
            }
          ];

          environment.etc = lib.optionalAttrs (servers != { }) {
            "mcp/servers.json".text = builtins.toJSON { mcpServers = standalone; };
          };
        }
      )
    ];

  meta.name = "default";
}
