# Swaps the chosen agents' packages, shaped like the nixpkgs ones the agent modules expect.
{ llm-agents }:

{ config, lib, ... }:

{
  nixpkgs.overlays = [
    (
      _final: prev:
      let
        packages = llm-agents.packages.${prev.stdenv.hostPlatform.system};
        chosen = config.icedos.ai-tools.llm-agents.agents;
        byAgent = {
          claude-code.claude-code = packages.claude-code;
          freebuff.freebuff = packages.freebuff;
          opencode.opencode = packages.opencode;

          # The title, rlm and activation code finds agy by process name, which wrapProgram changes.
          antigravity.antigravity-cli = packages.antigravity-cli.overrideAttrs (old: {
            postInstall = (old.postInstall or "") + ''
              rm $out/bin/agy
              install -d $out/libexec
              mv $out/bin/.agy-wrapped $out/libexec/agy
              makeWrapper $out/libexec/agy $out/bin/agy --set AGY_CLI_DISABLE_AUTO_UPDATE true
            '';
          });

          # The pi patches edit dist/*.js, which the default Bun binary embeds.
          pi-agent.pi-coding-agent = (packages.pi.override { useBun = false; }).overrideAttrs (old: {
            postInstall = old.postInstall + ''
              ln -s @earendil-works/pi-coding-agent $out/lib/node_modules/pi-monorepo
            '';
          });
        };
      in
      lib.mergeAttrsList (
        # Agents that are not enabled never read their package, so "all" builds nothing extra.
        if chosen == "all" then lib.attrValues byAgent else map (agent: byAgent.${agent}) chosen
      )
    )
  ];
}
