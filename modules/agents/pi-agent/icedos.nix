{ icedosLib, lib, ... }:

{
  options.icedos.ai-tools.agents.pi-agent =
    let
      inherit (lib) importTOML types;

      inherit (icedosLib)
        mkAttrsOfOption
        mkAttrsOption
        mkBoolOption
        mkIntBetweenOption
        mkNumberOption
        mkStrListOption
        mkStrOption
        mkSubmoduleAttrsOption
        mkSubmoduleListOption
        ;

      defaults = (importTOML ./config.toml).icedos.ai-tools.agents.pi-agent;
    in
    {
      desktopEntry = mkBoolOption { default = defaults.desktopEntry; };
      includeInIcedosGc = mkBoolOption { default = defaults.includeInIcedosGc; };

      sessionRetentionDays = mkIntBetweenOption {
        path = "icedos.ai-tools.agents.pi-agent.sessionRetentionDays";
        source = ./config.toml;
        default = defaults.sessionRetentionDays;
      } 1 3650;

      default = {
        provider = mkStrOption { default = defaults.default.provider; };
        model = mkStrOption { default = defaults.default.model; };
      };

      rules = mkAttrsOfOption { default = defaults.rules; } types.lines;

      # name = value, exported to pi's environment via the wrapper (e.g. OPENCODE_API_KEY).
      environmentVariables = mkAttrsOption { default = { }; };

      packages = mkStrListOption { default = defaults.packages; };

      skills = {
        dirs = mkStrListOption { default = defaults.skills.dirs; };
        exclude = mkStrListOption { default = defaults.skills.exclude; };
        extra-builtin = mkAttrsOfOption { default = defaults.skills.extra-builtin; } types.str;
        codeReview = mkBoolOption { default = defaults.skills.codeReview; };
        opencodeFreeReview = mkBoolOption { default = defaults.skills.opencodeFreeReview; };
      };

      settings = {
        dataDir = mkStrOption { default = defaults.settings.dataDir; };

        mcpCallTimeout = mkIntBetweenOption {
          path = "icedos.ai-tools.agents.pi-agent.settings.mcpCallTimeout";
          source = ./config.toml;
          default = defaults.settings.mcpCallTimeout;
        } 1 86400;

        providers = mkSubmoduleAttrsOption { default = defaults.settings.providers; } (
          import ./lib/providers-options.nix { inherit lib; }
        );

        extra = mkAttrsOption { default = defaults.settings.extra; };
      };

      terminal-title = {
        enable = mkBoolOption { default = defaults.terminal-title.enable; };
        idleGlyph = mkStrOption { default = defaults.terminal-title.idleGlyph; };
        workingGlyphs = mkStrListOption { default = defaults.terminal-title.workingGlyphs; };
        model = mkStrOption { default = defaults.terminal-title.model; };
      };

      extensions =
        let
          e = defaults.extensions;
          c = e.context-language-models;
          p = e.meters.power;
        in
        {
          builtin = mkStrListOption { default = e.builtin; };
          inline = mkAttrsOfOption { default = e.inline; } types.str;

          context-window-cap = {
            enable = mkBoolOption { default = e.context-window-cap.enable; };

            percent = mkIntBetweenOption {
              path = "icedos.ai-tools.agents.pi-agent.extensions.context-window-cap.percent";
              source = ./config.toml;
              default = e.context-window-cap.percent;
            } 1 100;
          };

          opencodeFree = mkBoolOption { default = e.opencodeFree; };
          opencodeFreeApiKeyFile = mkStrOption { default = e.opencodeFreeApiKeyFile; };
          viewImage = mkBoolOption { default = e.viewImage; };
          turnTimer = mkBoolOption { default = e.turnTimer; };
          toolTimer = mkBoolOption { default = e.toolTimer; };

          # Used when the vpn-rotate module is enabled; it owns the daemon and its options.
          vpn-rotate = {
            providers = mkStrListOption { default = e.vpn-rotate.providers; };

            maxRetries = mkIntBetweenOption {
              path = "icedos.ai-tools.agents.pi-agent.extensions.vpn-rotate.maxRetries";
              source = ./config.toml;
              default = e.vpn-rotate.maxRetries;
            } 0 100;

            fallbackModels = mkStrListOption { default = e.vpn-rotate.fallbackModels; };
            # "prompt", "stay" or a duration such as "15m"; the hook parses it.
            fallbackReturn = lib.mkOption {
              type = lib.types.strMatching "prompt|stay|[0-9]+[smh]";
              default = e.vpn-rotate.fallbackReturn;
            };
          };

          ghost-text = {
            enable = mkBoolOption { default = e.ghost-text.enable; };
            version = mkStrOption { default = e.ghost-text.version; };
          };

          ask-user-question = {
            enable = mkBoolOption { default = e.ask-user-question.enable; };
            version = mkStrOption { default = e.ask-user-question.version; };
          };

          todo = {
            enable = mkBoolOption { default = e.todo.enable; };
            reminder = mkBoolOption { default = e.todo.reminder; };
            version = mkStrOption { default = e.todo.version; };
          };

          markdown-preview = {
            enable = mkBoolOption { default = e.markdown-preview.enable; };
            version = mkStrOption { default = e.markdown-preview.version; };
          };

          web-access = {
            enable = mkBoolOption { default = e.web-access.enable; };
            version = mkStrOption { default = e.web-access.version; };
          };

          context-language-models = {
            enable = mkBoolOption { default = c.enable; };
            version = mkStrOption { default = c.version; };
            budget = mkStrOption { default = c.budget; };
            reserve = mkStrOption { default = c.reserve; };
            remindAt = mkStrOption { default = c.remindAt; };
            observationCap = mkStrOption { default = c.observationCap; };
            steering = mkStrOption { default = c.steering; };
            overflow = mkStrOption { default = c.overflow; };
            estimateFactor = mkStrOption { default = c.estimateFactor; };
            oneToolPerTurn = mkBoolOption { default = c.oneToolPerTurn; };
            sizeTrailer = mkBoolOption { default = c.sizeTrailer; };
            nativeCompaction = mkStrOption { default = c.nativeCompaction; };
            compactPrompt = mkStrOption { default = c.compactPrompt; };
          };

          recursive-language-models = {
            enable = mkBoolOption { default = e.recursive-language-models.enable; };
            version = mkStrOption { default = e.recursive-language-models.version; };
            autoload = mkBoolOption { default = e.recursive-language-models.autoload; };
            childViewer = mkBoolOption { default = e.recursive-language-models.childViewer; };

            maxDepth = mkIntBetweenOption {
              path = "icedos.ai-tools.agents.pi-agent.extensions.recursive-language-models.maxDepth";
              source = ./config.toml;
              default = e.recursive-language-models.maxDepth;
            } 0 8;

            maxParallel = mkIntBetweenOption {
              path = "icedos.ai-tools.agents.pi-agent.extensions.recursive-language-models.maxParallel";
              source = ./config.toml;
              default = e.recursive-language-models.maxParallel;
            } 1 64;
          };

          meters = {
            cost = mkBoolOption { default = e.meters.cost; };
            speed = mkBoolOption { default = e.meters.speed; };

            power = {
              enable = mkBoolOption { default = p.enable; };
              card = mkStrOption { default = p.card; };
              rateKwh = mkNumberOption { default = p.rateKwh; };
              idleWatts = mkNumberOption { default = p.idleWatts; };
              currency = mkStrOption { default = p.currency; };
              providers = mkStrListOption { default = p.providers; };
              windows = mkStrListOption { default = p.windows; };
            };
          };
        };

      hooks.rateLimit = mkSubmoduleListOption { default = defaults.hooks.rateLimit; } {
        command = mkStrListOption { };
        providers = mkStrListOption { };
        errorKinds = mkStrListOption { default = [ "rate_limit" ]; };

        timeoutMs = mkIntBetweenOption {
          path = "icedos.ai-tools.agents.pi-agent.hooks.rateLimit.timeoutMs";
          source = ./config.toml;
          default = 0;
        } 0 3600000;
      };

      users = mkSubmoduleAttrsOption { default = { }; } { };
    };

  outputs.nixosModules =
    { repoUrl, ... }:
    [
      (
        { config, pkgs, ... }:

        let
          cfg = config.icedos.ai-tools.agents.pi-agent;

          # Servers the mcp.servers entries scope to pi; the shared registry never carries them.
          scopedMcpServers = config.icedos.ai-tools.mcp.servers-for.pi-agent;

          # Shared entries first, so a same-named pi-agent entry wins.
          rules =
            config.icedos.ai-tools.rules
            // lib.optionalAttrs vpnOn {
              vpn-rotate = "When a listed provider rate-limits a request, a background service retries it through a private userspace tunnel of its own and may change servers inside that tunnel. Do not run protonvpn connect or disconnect yourself: the host network must stay as it is.";
            }
            // cfg.rules;
          # The bundled review drives rlm() children, so it needs pi-rlm.
          perAgentSkills =
            lib.optionalAttrs (rlm.enable && cfg.skills.codeReview) {
              code-review = builtins.readFile ./skills/code-review/SKILL.md;
            }
            //
              lib.optionalAttrs
                (rlm.enable && cfg.skills.codeReview && ext.opencodeFree && cfg.skills.opencodeFreeReview)
                {
                  opencode-free-review = builtins.readFile ./skills/opencode-free-review/SKILL.md;
                }
            // cfg.skills.extra-builtin;

          skillName = import ./lib/skill-name.nix { inherit lib; };
          invalidSkillNames = skillName.invalidSkillNames (
            lib.attrNames (config.icedos.ai-tools.skills.pool // perAgentSkills)
          );

          dataDirLib = import ./lib/data-dir.nix { inherit lib; };
          piAgentGlobalPlugins = config.icedos.ai-tools.agents.pool.pi-agent.globalPlugins;

          # The wrapper exports PI_CODING_AGENT_DIR; the fallback covers scripts run outside it.
          agentDirSh = "\${PI_CODING_AGENT_DIR:-${dataDirLib.shell cfg.settings.dataDir}}";
          mcpJson = import ./lib/mcp-json.nix { inherit lib; };
          providersJson = import ./lib/providers.nix { inherit lib; };

          hasAccounts = import ../../integrations/ai-accounts/lib/has-accounts.nix { inherit lib; } config;
          wrapAccounts = import ../../integrations/ai-accounts/lib/wrap.nix { inherit lib pkgs; };
          aiAccountsOn = icedosLib.hasModule {
            inherit config repoUrl;
            name = "ai-accounts";
          };

          providers = providersJson.render {
            inherit (cfg.settings) providers;
            opencodeFree = ext.opencodeFree;
          };

          ext = cfg.extensions;
          title = cfg.terminal-title;
          extLib = import ./lib/extensions.nix { inherit lib; };

          # A hook-driven retry is spent from pi's own 3-retry budget, so a patcher restarts it after an
          # extension rewrote the message; the title writer has no setting and is blanked instead; the
          # footer patchers shorten default-state statuses, pin those named in PI_STATUS_RIGHT to the right
          # edge, and move the cwd and token rows out of pi's footer since the cost footer prints them.
          piUnwrapped =
            if
              rateLimitHooks == [ ] && !title.enable && !vpnOn && !ext.meters.cost && !clm.enable && !rlm.enable
            then
              pkgs.pi-coding-agent
            else
              pkgs.pi-coding-agent.overrideAttrs (old: {
                postInstall =
                  (old.postInstall or "")
                  + lib.optionalString (rateLimitHooks != [ ]) ''
                    ${pkgs.nodejs}/bin/node ${./patches/pi-retry-after-hook.mjs} \
                      $out/lib/node_modules/pi-monorepo/dist
                  ''
                  + lib.optionalString title.enable ''
                    ${pkgs.nodejs}/bin/node ${./patches/pi-terminal-title-noop.mjs} \
                      $out/lib/node_modules/pi-monorepo/dist
                  ''
                  + lib.optionalString (vpnOn || clm.enable || rlm.enable) ''
                    ${pkgs.nodejs}/bin/node ${./patches/pi-footer-right-status.mjs} \
                      $out/lib/node_modules/pi-monorepo/dist
                  ''
                  + lib.optionalString ext.meters.cost ''
                    ${pkgs.nodejs}/bin/node ${./patches/pi-footer-stats.mjs} \
                      $out/lib/node_modules/pi-monorepo/dist
                  '';
              });

          # pathExists on the package forces it at eval time, as 0.9.8 did.
          examplesDir = "${piUnwrapped}/lib/node_modules/pi-monorepo/examples/extensions";
          # rpiv-todo replaces pi's example todo; both register a todo tool.
          builtinNames = lib.subtractLists (lib.optional ext.todo.enable "todo") ext.builtin;
          missingBuiltins = extLib.missingBuiltins {
            inherit examplesDir;
            names = builtinNames;
            exists = builtins.pathExists;
          };
          builtinPaths = lib.optionals (missingBuiltins == [ ]) (
            map (
              name:
              extLib.resolveBuiltin {
                inherit examplesDir name;
                exists = builtins.pathExists;
              }
            ) builtinNames
          );

          invalidInline = extLib.invalidInlineNames (lib.attrNames ext.inline);
          invalidWindows = extLib.invalidWindows ext.meters.power.windows;

          # Markers sit inside TS string literals, so values need JS escaping.
          jsEscape = lib.replaceStrings [ "\\" "\"" "\n" "\r" ] [ "\\\\" "\\\"" "\\n" "\\r" ];

          # Copies a .ts file or dir, fills @key@ markers and fails on any marker left.
          substituteTs =
            name: src: vars:
            pkgs.runCommand name { } ''
              cp -r ${src} $out
              chmod -R u+w $out
              find $out -type f -name '*.ts' | while read -r f; do
                substituteInPlace "$f" ${
                  lib.concatStringsSep " " (
                    lib.mapAttrsToList (
                      k: v: "--replace-quiet ${lib.escapeShellArg "@${k}@"} ${lib.escapeShellArg (jsEscape v)}"
                    ) vars
                  )
                }
              done
              if ${pkgs.gnugrep}/bin/grep -rqE '@[a-zA-Z_][0-9A-Za-z_-]*@' $out; then
                echo "unsubstituted placeholder left in ${name}" >&2
                exit 1
              fi
            '';

          hasVigor = icedosLib.hasModule {
            inherit config;
            url = "github:icedos/kde";
            name = "vigor";
          };

          # Vigor's tariff fills what the meter leaves unset. Flat, since vigor applies its bands itself while running.
          power =
            ext.meters.power
            // lib.optionalAttrs hasVigor (
              let
                own = ext.meters.power;
                vigor = config.icedos.desktop.kde.vigor;
              in
              {
                currency = if own.currency != "" then own.currency else vigor.currency;
                idleWatts = if own.idleWatts != 0 then own.idleWatts else vigor.gpuIdleWatts;
                windows = if own.windows != [ ] then own.windows else vigor.windows;
                rateKwh =
                  if own.rateKwh != 0 then own.rateKwh else (vigor.price + vigor.surcharge) * (1 + vigor.vat / 100.0);
              }
            );
          clm = ext.context-language-models;
          rlm = ext.recursive-language-models;

          # Option key under extensions = npm package.
          optionPackages = lib.filter (p: ext.${p.key}.enable) [
            {
              key = "ghost-text";
              npm = "@apothic-ai/pi-ghost-text-x";
            }
            {
              key = "ask-user-question";
              npm = "@juicesharp/rpiv-ask-user-question";
            }
            {
              key = "todo";
              npm = "@juicesharp/rpiv-todo";
            }
            {
              key = "markdown-preview";
              npm = "pi-markdown-preview";
            }
            {
              key = "web-access";
              npm = "pi-web-access";
            }
            {
              key = "context-language-models";
              npm = "@lolipopshock/pi-clm";
            }
            {
              key = "recursive-language-models";
              npm = "@florianguyonnet/pi-rlm";
            }
          ];

          pkgSource = name: version: "npm:${name}" + lib.optionalString (version != "") "@${version}";

          versionPattern = "[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?";
          badVersions = lib.filter (x: x.value != "" && builtins.match versionPattern x.value == null) (
            map (p: {
              value = ext.${p.key}.version;
              path = "icedos.ai-tools.agents.pi-agent.extensions.${p.key}.version";
            }) optionPackages
          );

          vpn = ext.vpn-rotate;

          vpnOn = icedosLib.hasModule {
            inherit config repoUrl;
            name = "vpn-rotate";
          };

          vpnRotateHook = {
            command = [ "${pkgs.vpn-rotate}/bin/vpn-rotate" ];
            inherit (vpn) providers;
            errorKinds = [
              "rate_limit"
              "usage_limit"
              "connection"
            ];
            timeoutMs = 310000;
          };

          rateLimitHooks =
            map (h: {
              inherit (h) command providers errorKinds;
              timeoutMs = if h.timeoutMs == 0 then 120000 else h.timeoutMs;
            }) cfg.hooks.rateLimit
            ++ lib.optional vpnOn vpnRotateHook;
          errorKindNames = [
            "rate_limit"
            "usage_limit"
            "not_found"
            "timeout"
            "connection"
          ];

          # Ordered { name, path, load ? true }; name is the basename inside the bundle.
          # free-models.ts has no factory, so pi must not load it; the other two import it.
          shipped =
            # Shared by rlm-children and cost-footer; pi must not load it.
            lib.optional (ext.meters.cost || (rlm.enable && rlm.childViewer)) {
              name = "widget-rows.ts";
              path = ./extensions/widget-rows.ts;
              load = false;
            }
            ++ lib.optional (ext.meters.cost || ext.opencodeFree || vpnOn) {
              name = "free-models.ts";
              path = substituteTs "free-models.ts" ./extensions/free-models.ts {
                opencodeVersion = pkgs.opencode.version;
              };
              load = false;
            }
            ++ lib.optional ext.meters.cost {
              name = "cost-footer";
              path = substituteTs "pi-agent-cost-footer" ./extensions/cost-footer {
                speed = lib.boolToString ext.meters.speed;
                powerCard = power.card;
                powerRate = builtins.toJSON power.rateKwh;
                powerIdle = builtins.toJSON power.idleWatts;
                powerCurrency = power.currency;
                powerWindows = lib.concatStringsSep "," (
                  if power.windows == [ ] then
                    [
                      "1h"
                      "24h"
                      "7d"
                      "30d"
                    ]
                  else
                    power.windows
                );
                powerProviders = lib.concatStringsSep "," (lib.optionals power.enable power.providers);
              };
            }
            ++ lib.optional ext.context-window-cap.enable {
              name = "context-cap.ts";
              path = substituteTs "context-cap.ts" ./extensions/context-cap.ts {
                contextWindowPercent = toString ext.context-window-cap.percent;
              };
            }
            ++ lib.optional (rateLimitHooks != [ ]) {
              name = "rate-limit-hook.ts";
              path = substituteTs "rate-limit-hook.ts" ./extensions/rate-limit-hook.ts {
                rateLimitHooks = builtins.toJSON rateLimitHooks;
                maxRetries = if vpnOn then toString vpn.maxRetries else "3";
                fallbackModels = builtins.toJSON (lib.optionals vpnOn vpn.fallbackModels);
                fallbackReturn = vpn.fallbackReturn;
              };
            }
            ++ lib.optional ext.opencodeFree {
              name = "opencode-free.ts";
              path = substituteTs "opencode-free.ts" ./extensions/opencode-free.ts {
                bunBin = "${pkgs.bun}/bin/bun";
              };
            }
            ++ lib.optional ext.viewImage {
              name = "view-image.ts";
              path = ./extensions/view-image.ts;
            }
            ++ lib.optional ext.turnTimer {
              name = "turn-timer.ts";
              path = substituteTs "turn-timer.ts" ./extensions/turn-timer.ts {
                idleGlyph = title.idleGlyph;
              };
            }
            ++ lib.optional (title.enable || ext.toolTimer) {
              name = "tool-format.ts";
              path = ./extensions/tool-format.ts;
              load = false;
            }
            ++ lib.optional ext.toolTimer {
              name = "tool-timer.ts";
              path = ./extensions/tool-timer.ts;
            }
            ++ lib.optional vpnOn {
              name = "vpn-row.ts";
              path = substituteTs "vpn-row.ts" ./extensions/vpn-row.ts {
                vpnRotate = "${pkgs.vpn-rotate}/bin/vpn-rotate";
              };
            }
            ++ lib.optional (ext.todo.enable && ext.todo.reminder) {
              name = "todo-reminder.ts";
              path = ./extensions/todo-reminder.ts;
            }
            # Inert unless the Zed agent bridge launched this pi.
            ++ [
              {
                name = "zed-bridge.ts";
                path = ./extensions/zed-bridge.ts;
              }
            ]
            ++ lib.optional (rlm.enable && rlm.childViewer) {
              name = "rlm-children.ts";
              path = ./extensions/rlm-children.ts;
            }
            ++ lib.optional title.enable {
              name = "terminal-title.ts";
              path = substituteTs "terminal-title.ts" ./extensions/terminal-title.ts {
                idleGlyph = title.idleGlyph;
                workingGlyphs = builtins.toJSON title.workingGlyphs;
                model = title.model;
              };
            };

          # One store dir for all shipped extensions so their relative imports resolve.
          extensionBundle = pkgs.runCommand "pi-agent-extensions" { } ''
            mkdir -p $out
            ${extLib.bundleScript "$out" shipped}
          '';

          # Invalid names are asserted below; filtering keeps writeText from failing first.
          inlinePaths = lib.mapAttrs (name: text: pkgs.writeText "${name}.ts" text) (
            lib.filterAttrs (name: _: !(lib.elem name invalidInline)) ext.inline
          );

          rlmCoreExtensions = lib.filter (
            p:
            let
              b = baseNameOf p;
            in
            lib.any (n: lib.hasInfix n b) [
              "opencode-free"
              "context-cap"
              "alimit"
              "llamacpp-lifecycle"
              "view-image"
              "rate-limit-hook"
            ]
          ) (map toString (extLib.bundlePaths "${extensionBundle}" shipped));

          clmEnv = {
            PI_CLM_NATIVE_COMPACTION = clm.nativeCompaction;
            PI_CLM_OVERFLOW = clm.overflow;
            PI_CLM_ONE_TOOL_PER_TURN = if clm.oneToolPerTurn then "1" else "0";
            PI_CLM_SIZE_TRAILER = if clm.sizeTrailer then "1" else "0";
          }
          // lib.filterAttrs (_: v: v != "") {
            PI_CLM_STEERING = clm.steering;
            PI_CLM_BUDGET = clm.budget;
            PI_CLM_RESERVE = clm.reserve;
            PI_CLM_REMIND_AT = clm.remindAt;
            PI_CLM_OBSERVATION_CAP = clm.observationCap;
            PI_CLM_ESTIMATE_FACTOR = clm.estimateFactor;
            PI_CLM_COMPACT_PROMPT = clm.compactPrompt;
          };

          clmWrapperArgs = lib.optionals clm.enable (
            lib.concatLists (
              lib.mapAttrsToList (k: v: [
                "--set-default"
                k
                v
              ]) clmEnv
            )
            # pi installs packages under <agentDir>/npm/node_modules; the wrapper sets PI_CODING_AGENT_DIR first.
            ++ [
              "--run"
              ''${patchPiClmScript} "${agentDirSh}/npm/node_modules/@lolipopshock/pi-clm"''
            ]
            ++ lib.optionals (clm.steering == "") [
              "--run"
              "export PI_CLM_STEERING=\"\${PI_CLM_STEERING:-$PI_CODING_AGENT_DIR/npm/node_modules/@lolipopshock/pi-clm/steering/house-brief.md}\""
            ]
          );

          patchPiClmScript = pkgs.writeShellScript "pi-clm-patch" ''
            dir="$1"
            if [ -d "$dir" ] && ! ${pkgs.gnugrep}/bin/grep -q "pi-clm-native-compaction.patch v1" "$dir/src/index.ts" 2>/dev/null; then
              if ! ${pkgs.patch}/bin/patch -p1 -d "$dir" --forward --no-backup-if-mismatch -r - < ${./patches/pi-clm-native-compaction-overflow.patch}; then
                echo "warning: failed to apply pi-clm-native-compaction-overflow.patch to $dir" >&2
              fi
            fi
            if [ -d "$dir" ] && ! ${pkgs.gnugrep}/bin/grep -q "pi-clm-prompt-section.patch v1" "$dir/src/index.ts" 2>/dev/null; then
              if ! ${pkgs.patch}/bin/patch -p1 -d "$dir" --forward --no-backup-if-mismatch -r - < ${./patches/pi-clm-prompt-section.patch}; then
                echo "warning: failed to apply pi-clm-prompt-section.patch to $dir" >&2
              fi
            fi
            # Appended, not patched: a reinstall drops it and the next start re-adds it.
            brief="$dir/steering/house-brief.md"
            if [ -f "$brief" ] && ! ${pkgs.gnugrep}/bin/grep -q "icedos:done-needs-tool-result" "$brief"; then
              cat >> "$brief" <<'EOF'

            <!-- icedos:done-needs-tool-result -->
            - Record an action as done only when its tool result is in the span you keep (for a relay
              report, the message id `relay_send` returned). Planned or intended actions stay pending.
            EOF
            fi
          '';

          patchPiRlmScript = pkgs.writeShellScript "pi-rlm-patch" ''
            dir="$1"
            # A copy patched before view-image joined the list cannot be patched over; pi reinstalls it.
            if [ -d "$dir" ] && ${pkgs.gnugrep}/bin/grep -q "ESSENTIAL_EXTENSIONS" "$dir/src/child.ts" 2>/dev/null && ! ${pkgs.gnugrep}/bin/grep -q '"view-image"' "$dir/src/child.ts"; then
              rm -rf "$dir"
            fi
            if [ -d "$dir" ] && { ! ${pkgs.gnugrep}/bin/grep -q "PI_RLM_EXTENSIONS" "$dir/src/child.ts" 2>/dev/null || ! ${pkgs.gnugrep}/bin/grep -q "coreChildExtensions" "$dir/src/refine.ts" 2>/dev/null; }; then
              if ! ${pkgs.patch}/bin/patch -p1 -d "$dir" --forward --no-backup-if-mismatch -r - < ${./patches/pi-rlm-child-extensions.patch}; then
                echo "warning: failed to apply pi-rlm-child-extensions.patch to $dir" >&2
              fi
            fi
            if [ -d "$dir" ] && ! ${pkgs.gnugrep}/bin/grep -q "pi-rlm-mode.patch v5" "$dir/src/index.ts" 2>/dev/null; then
              # An older version cannot be patched over; pi reinstalls the package and the npm shim patches it.
              if ${pkgs.gnugrep}/bin/grep -q "clmSection\|pi-rlm-mode.patch v" "$dir/src/index.ts" 2>/dev/null; then
                rm -rf "$dir"
              elif ! ${pkgs.patch}/bin/patch -p1 -d "$dir" --forward --no-backup-if-mismatch -r - < ${./patches/pi-rlm-mode.patch}; then
                echo "warning: failed to apply pi-rlm-mode.patch to $dir" >&2
              fi
            fi
            if [ -d "$dir" ] && ! ${pkgs.gnugrep}/bin/grep -q "pi-rlm-batch.patch v1" "$dir/src/kernel.ts" 2>/dev/null; then
              if ! ${pkgs.patch}/bin/patch -p1 -d "$dir" --forward --no-backup-if-mismatch -r - < ${./patches/pi-rlm-batch.patch}; then
                echo "warning: failed to apply pi-rlm-batch.patch to $dir" >&2
              fi
            fi
            # Applies on top of pi-rlm-child-extensions.patch; logs only when PI_RLM_CHILD_LOG_DIR is set.
            if [ -d "$dir" ] && ! ${pkgs.gnugrep}/bin/grep -q "pi-rlm-child-log.patch v1" "$dir/src/child.ts" 2>/dev/null; then
              if ! ${pkgs.patch}/bin/patch -p1 -d "$dir" --forward --no-backup-if-mismatch -r - < ${./patches/pi-rlm-child-log.patch}; then
                echo "warning: failed to apply pi-rlm-child-log.patch to $dir" >&2
              fi
            fi
          '';

          npmWrapper = pkgs.writeShellScriptBin "npm" ''
            "${pkgs.nodejs}/bin/npm" "$@"
            ec=$?
            if [ $ec -eq 0 ]; then
              prefix=""
              prev=""
              for arg in "$@"; do
                if [ "$prev" = "--prefix" ]; then
                  prefix="$arg"
                  break
                fi
                case "$arg" in
                  --prefix=*)
                    prefix="''${arg#--prefix=}"
                    break
                    ;;
                esac
                prev="$arg"
              done
              if [ -n "$prefix" ]; then
                ${patchPiRlmScript} "$prefix/node_modules/@florianguyonnet/pi-rlm"
                ${patchPiClmScript} "$prefix/node_modules/@lolipopshock/pi-clm"
              fi
              ${patchPiRlmScript} "${agentDirSh}/npm/node_modules/@florianguyonnet/pi-rlm"
              ${patchPiClmScript} "${agentDirSh}/npm/node_modules/@lolipopshock/pi-clm"
            fi
            exit $ec
          '';

          rlmWrapperArgs = lib.optionals rlm.enable [
            "--run"
            ''${patchPiRlmScript} "${agentDirSh}/npm/node_modules/@florianguyonnet/pi-rlm"''
            "--set-default"
            "PI_RLM_PYTHON"
            "${pkgs.python3}/bin/python3"
            "--set-default"
            "PI_RLM_AUTOLOAD"
            (if rlm.autoload then "1" else "0")
            "--set-default"
            "PI_RLM_MAX_DEPTH"
            (toString rlm.maxDepth)
            "--set-default"
            "PI_RLM_MAX_PARALLEL"
            (toString rlm.maxParallel)
            "--set-default"
            "PI_RLM_EXTENSIONS"
            (lib.concatStringsSep ":" rlmCoreExtensions)
          ];

          # pi hides a provider without an API key; the gateway's free tier takes "public".
          # Key at launch: exported env, apiKeyFile, then `opencode auth login`'s key in opencode.db (as alimit reads it).
          envWrapperArgs =
            lib.optionals (ext.opencodeFree && ext.opencodeFreeApiKeyFile != "") [
              "--run"
              ''f="${dataDirLib.shell ext.opencodeFreeApiKeyFile}"; if [ -z "''${PI_OPENCODE_FREE_API_KEY:-}" ] && [ -r "$f" ]; then export PI_OPENCODE_FREE_API_KEY="$(< "$f")"; fi''
            ]
            ++ lib.optionals ext.opencodeFree [
              "--run"
              ''db="''${OPENCODE_DB:-''${XDG_DATA_HOME:-$HOME/.local/share}/opencode/opencode.db}"; if [ -z "''${PI_OPENCODE_FREE_API_KEY:-}" ] && [ -s "$db" ]; then k="$(${lib.getExe pkgs.sqlite} -readonly "file:$db?mode=ro" "SELECT json_extract(value, '$.key') FROM credential WHERE integration_id = 'opencode' AND (active = 1 OR active IS NULL) LIMIT 1" 2>/dev/null || true)"; if [ -n "$k" ]; then export PI_OPENCODE_FREE_API_KEY="$k"; fi; fi''
            ]
            ++ lib.concatLists (
              lib.mapAttrsToList
                (k: v: [
                  "--set-default"
                  k
                  v
                ])
                (
                  lib.optionalAttrs ext.opencodeFree { PI_OPENCODE_FREE_API_KEY = "public"; }
                  // cfg.environmentVariables
                )
            );

          # Runs per user under a minimal env that only has HOME.
          gcHook = ''
            D="${dataDirLib.shell cfg.settings.dataDir}"
            [ -d "$D" ] || { log_warn "pi-agent gc: data dir $D not found; skipping"; exit 0; }

            gc_section "$D" "path"
            gc_note "Keeping paths newer than ''${DIM_GREEN}${toString cfg.sessionRetentionDays}''${NC}d"

            gc_by_age ${toString cfg.sessionRetentionDays} "$D/sessions" -mindepth 2 -maxdepth 2 -type f -name '*.jsonl'
            gc_by_age ${toString cfg.sessionRetentionDays} "$D/pi-rlm/snapshots" -maxdepth 1 -type f -name '*.pickle'
            gc_by_age ${toString cfg.sessionRetentionDays} "$D/pi-rlm/children" -mindepth 2 -maxdepth 2 -type f -name '*.jsonl'

            gc_commit

            if [ -d "$D/sessions" ]; then
              gc_section "$D/sessions" "empty session dir"
              while IFS= read -r -d $'\0' d; do
                gc_del "$d"
              done < <(find "$D/sessions" -mindepth 1 -maxdepth 1 -type d -empty -print0 2>/dev/null)
              gc_commit
            fi
            exit 0
          '';

          modelsSeed = pkgs.writeText "pi-agent-models.json" (builtins.toJSON { inherit providers; });
        in
        {
          icedos.ai-tools.agents.pool.pi-agent = {
            skills = perAgentSkills;
            plugins = {
              pi-agent-extensions = extensionBundle;
            };
            excludeSkills = cfg.skills.exclude;
          };

          assertions = [
            {
              assertion = invalidSkillNames == [ ];
              message = ''
                pi-agent skill names (icedos.ai-tools.skills.pool and pi-agent.skills.extra-builtin) must be
                lowercase a-z, 0-9 and single hyphens, at most 64 chars: ${lib.concatStringsSep ", " invalidSkillNames}
              '';
            }
            {
              assertion = missingBuiltins == [ ];
              message = ''
                icedos.ai-tools.agents.pi-agent.extensions.builtin names not found in pi's examples/extensions:
                ${lib.concatStringsSep ", " missingBuiltins}
              '';
            }
            {
              assertion = invalidInline == [ ];
              message = ''
                icedos.ai-tools.agents.pi-agent.extensions.inline names must match [A-Za-z0-9_-]+:
                ${lib.concatStringsSep ", " invalidInline}
              '';
            }
            {
              # llamacpp adds itself to providers; without one the meter records nothing.
              assertion =
                !power.enable
                || (ext.meters.cost && power.providers != [ ] && power.rateKwh > 0 && power.currency != "");
              message = ''
                icedos.ai-tools.agents.pi-agent.extensions.meters.power.enable needs meters.cost = true,
                a non-empty providers list, rateKwh > 0 and a currency.
              '';
            }
            {
              assertion = invalidWindows == [ ];
              message = ''
                icedos.ai-tools.agents.pi-agent.extensions.meters.power.windows entries must be a positive
                integer plus s, m, h, d, w or M: ${lib.concatStringsSep ", " invalidWindows}
              '';
            }
            {
              assertion = lib.all (p: builtins.match "(npm:|git:|https?://|/|\\./).+" p != null) cfg.packages;
              message = ''
                icedos.ai-tools.agents.pi-agent.packages entries must start with npm:, git:, http(s)://, / or ./:
                ${lib.concatStringsSep ", " cfg.packages}
              '';
            }
            {
              assertion = lib.all (h: h.command != [ ] && h.providers != [ ]) cfg.hooks.rateLimit;
              message = "Every icedos.ai-tools.agents.pi-agent.hooks.rateLimit entry needs a non-empty command and providers.";
            }
            {
              assertion = lib.all (
                h: h.errorKinds != [ ] && lib.all (k: lib.elem k errorKindNames) h.errorKinds
              ) cfg.hooks.rateLimit;
              message = ''
                icedos.ai-tools.agents.pi-agent.hooks.rateLimit errorKinds must be a non-empty list of
                ${lib.concatStringsSep ", " errorKindNames}.
              '';
            }
            {
              assertion = !vpnOn || vpn.providers != [ ];
              message = "icedos.ai-tools.agents.pi-agent.extensions.vpn-rotate.providers must name at least one provider.";
            }
            {
              assertion = badVersions == [ ];
              message = ''
                Pinned pi package versions must be an exact version such as 1.0.0, or "" for unpinned:
                ${lib.concatMapStringsSep ", " (x: "${x.path} = \"${x.value}\"") badVersions}
              '';
            }
          ];

          nixpkgs.overlays = [
            (
              final: _prev:
              {
                pi-agent = final.callPackage ./package.nix {
                  pi-coding-agent = piUnwrapped;
                  inherit (icedosLib.packaging) installDesktopEntry;
                  inherit (cfg) desktopEntry;
                  defaultAgentDir = dataDirLib.shell cfg.settings.dataDir;
                  extraWrapperArgs = clmWrapperArgs ++ rlmWrapperArgs ++ envWrapperArgs;
                };
              }
              # Other agents title sessions through this pi; absent when opencode-free is off.
              // lib.optionalAttrs ext.opencodeFree {
                agent-title = final.callPackage ../lib/terminal-title/package.nix {
                  pi = final.pi-agent;
                  opencodeFreeExtension = "${extensionBundle}/opencode-free.ts";
                  # Same hook as sessions, but capped so a limited title rotates at most 3 times.
                  rateLimitHookExtension =
                    if rateLimitHooks == [ ] then
                      null
                    else
                      substituteTs "rate-limit-hook.ts" ./extensions/rate-limit-hook.ts {
                        rateLimitHooks = builtins.toJSON rateLimitHooks;
                        maxRetries = "3";
                        fallbackModels = builtins.toJSON (lib.optionals vpnOn vpn.fallbackModels);
                        fallbackReturn = vpn.fallbackReturn;
                      };
                };
              }
            )
          ];

          environment.systemPackages = [
            (
              if aiAccountsOn && hasAccounts "pi-agent" then
                wrapAccounts {
                  agent = "pi-agent";
                  package = pkgs.pi-agent;
                  bin = "pi";
                }
              else
                pkgs.pi-agent
            )
          ];

          icedos.ai-tools.agents.pi-agent.users = icedosLib.users.genDefaults {
            inherit (config.icedos) users;
          };

          icedos.system.gc.hooks.postGc = lib.mkIf cfg.includeInIcedosGc [ gcHook ];

          icedos.system.toolset.commands = lib.mkIf (cfg.users != { }) [
            {
              command = "pi-agent";
              bin = "${pkgs.pi-agent}/bin/pi";
              help = "pi coding agent (interactive session)";
            }
          ];

          icedos.ai-tools.integrations.agent-launch.agents.pi-agent = {
            command = lib.mkDefault [ "pi" ];
            locator = lib.mkDefault "pi-agent";
            resumeArgs = lib.mkDefault [
              "--session"
              "{id}"
            ];
            label = lib.mkDefault "Pi";
          };

          home-manager.sharedModules = [
            (
              # home-manager's own lib: only it has lib.hm.
              {
                config,
                lib,
                pkgs,
                ...
              }:

              let
                userCfg = cfg.users.${config.home.username} or null;

                dataDir = dataDirLib.expand {
                  raw = cfg.settings.dataDir;
                  home = config.home.homeDirectory;
                  configHome = config.xdg.configHome;
                  dataHome = config.xdg.dataHome;
                };
                relDataDir = lib.removePrefix (config.home.homeDirectory + "/") dataDir;

                # Scoped servers first, so a same-named programs.mcp.servers entry still wins.
                registry =
                  scopedMcpServers
                  // (if config.programs.mcp.enable or false then config.programs.mcp.servers or { } else { });
                invalidServers = mcpJson.invalidNames registry;

                rulesText = lib.concatStringsSep "\n\n" (lib.attrValues rules);

                globalPackages = map (
                  name: "${config.xdg.dataHome}/icedos/agents/global/plugins/${name}"
                ) piAgentGlobalPlugins;

                piPackages =
                  globalPackages ++ cfg.packages ++ map (p: pkgSource p.npm ext.${p.key}.version) optionPackages;

                shippedExtensionPaths =
                  if shipped == [ ] then
                    [ ]
                  else
                    extLib.bundlePaths "${config.xdg.dataHome}/icedos/agents/per-agent/pi-agent/plugins/pi-agent-extensions" shipped;

                extensionPaths = map toString (
                  extLib.order {
                    builtin = builtinPaths;
                    shipped = shippedExtensionPaths;
                    inline = inlinePaths;
                  }
                );

                seedSettings =
                  cfg.settings.extra
                  // {
                    skills = [ "${config.xdg.dataHome}/icedos/agents/view/pi-agent/skills" ] ++ cfg.skills.dirs;
                    extensions = extensionPaths;
                  }
                  // lib.optionalAttrs (cfg.default.provider != "") { defaultProvider = cfg.default.provider; }
                  // lib.optionalAttrs (cfg.default.model != "") { defaultModel = cfg.default.model; }
                  # pi runs `npm` from PATH by default, and the system has none there.
                  // lib.optionalAttrs (piPackages != [ ]) {
                    packages = piPackages;
                    npmCommand = [ "${npmWrapper}/bin/npm" ];
                  }
                  // lib.optionalAttrs (piTheme != null) { theme = "stylix"; };

                settingsSeed = pkgs.writeText "pi-agent-settings.json" (builtins.toJSON seedSettings);

                # pi's own palette, so a stylix desktop keeps one set of colours: dark.json is the
                # base (it carries every required token) and the base16 slots override the ones the
                # footer, markdown and syntax highlighting use. A pi bump that moves dark.json
                # skips the theme rather than failing the build.
                piThemeFile = "${pkgs.pi-coding-agent}/lib/node_modules/pi-monorepo/dist/modes/interactive/theme/dark.json";
                # Accent slots (base08-0F) are mixed 40% toward base05 so saturated schemes
                # read as pi's own pastel palette instead of full-strength UI colours.
                softSlots = map (n: "base0${n}") (lib.stringToCharacters "89ABCDEF");
                softWeight = 40;
                mixHex =
                  a: b:
                  lib.concatMapStrings
                    (
                      i:
                      let
                        ch = s: lib.fromHexString (builtins.substring i 2 s);
                        v = (ch a * (100 - softWeight) + ch b * softWeight + 50) / 100;
                      in
                      lib.fixedWidthString 2 "0" (lib.toHexString v)
                    )
                    [
                      0
                      2
                      4
                    ];
                stylixPalette =
                  if (config.stylix.enable or false) && config.lib ? stylix then
                    let
                      colors = config.lib.stylix.colors;
                    in
                    lib.genAttrs (map (n: "base0${n}") (lib.stringToCharacters "0123456789ABCDEF")) (
                      n: "#${if lib.elem n softSlots then mixHex colors.${n} colors.base05 else colors.${n}}"
                    )
                  else
                    null;
                tokenSlots = {
                  accent = "base0D";
                  border = "base04";
                  borderAccent = "base0D";
                  borderMuted = "base03";
                  success = "base0B";
                  error = "base08";
                  warning = "base0A";
                  muted = "base04";
                  dim = "base04";
                  text = "base06";
                  thinkingText = "base04";
                  selectedBg = "base02";
                  searchMatchBg = "base0A";
                  searchMatchText = "base00";
                  scrollbarTrack = "base02";
                  scrollbarThumb = "base04";
                  userMessageBg = "base01";
                  userMessageText = "base06";
                  customMessageBg = "base01";
                  customMessageText = "base06";
                  customMessageLabel = "base0D";
                  toolPendingBg = "base01";
                  toolSuccessBg = "base01";
                  toolErrorBg = "base01";
                  toolTitle = "base06";
                  toolOutput = "base04";
                  mdHeading = "base0A";
                  mdLink = "base0D";
                  mdLinkUrl = "base0C";
                  mdCode = "base0E";
                  mdCodeBlock = "base0B";
                  mdCodeBlockBorder = "base03";
                  mdQuote = "base04";
                  mdQuoteBorder = "base03";
                  mdHr = "base03";
                  mdListBullet = "base0D";
                  toolDiffAdded = "base0B";
                  toolDiffRemoved = "base08";
                  toolDiffContext = "base04";
                  syntaxComment = "base04";
                  syntaxKeyword = "base0E";
                  syntaxFunction = "base0D";
                  syntaxVariable = "base06";
                  syntaxString = "base0B";
                  syntaxNumber = "base09";
                  syntaxType = "base0A";
                  syntaxOperator = "base0C";
                  syntaxPunctuation = "base04";
                  thinkingOff = "base04";
                  thinkingMinimal = "base04";
                  thinkingLow = "base0C";
                  thinkingMedium = "base0A";
                  thinkingHigh = "base09";
                  thinkingXhigh = "base08";
                  thinkingMax = "base08";
                  bashMode = "base0A";
                };
                piTheme =
                  if stylixPalette == null || !(builtins.pathExists piThemeFile) then
                    null
                  else
                    let
                      base = builtins.fromJSON (builtins.readFile piThemeFile);
                    in
                    base
                    // {
                      name = "stylix";
                      appearance = config.stylix.polarity;
                      colors = lib.mapAttrs (
                        token: value: if tokenSlots ? ${token} then stylixPalette.${tokenSlots.${token}} else value
                      ) base.colors;
                    };
              in
              {
                options.icedos.managed-settings.pi-agent = icedosLib.mkAttrsOption {
                  default = seedSettings;
                };

                config = lib.mkIf (userCfg != null) {
                  assertions = [
                    {
                      assertion = lib.hasPrefix (config.home.homeDirectory + "/") dataDir && relDataDir != "";
                      message = ''
                        icedos.ai-tools.agents.pi-agent.settings.dataDir must expand to a path inside the home
                        directory (got "${dataDir}" from "${cfg.settings.dataDir}").
                      '';
                    }
                    {
                      assertion = invalidServers == [ ];
                      message = ''
                        pi accepts only letters, digits, _ and - in MCP server names: ${lib.concatStringsSep ", " invalidServers}
                      '';
                    }
                  ];

                  home.file = lib.mkMerge [
                    {
                      "${relDataDir}/mcp.json".text = builtins.toJSON (
                        mcpJson.render {
                          servers = registry;
                          timeout = cfg.settings.mcpCallTimeout;
                        }
                      );
                    }
                    (lib.mkIf (rulesText != "") {
                      "${relDataDir}/APPEND_SYSTEM.md".text = rulesText;
                    })
                    (lib.mkIf (piTheme != null) {
                      "${relDataDir}/themes/stylix.json".text = builtins.toJSON piTheme;
                    })
                  ];

                  # The daemon's probe reads pi's free-model catalog cache from the data dir, and the same Zen key.
                  systemd.user.services.vpn-rotate.Service.Environment = lib.mkIf vpnOn (
                    [ "PI_CODING_AGENT_DIR=${dataDir}" ]
                    ++
                      lib.optional (ext.opencodeFree && ext.opencodeFreeApiKeyFile != "")
                        "PI_OPENCODE_FREE_API_KEY_FILE=${
                          dataDirLib.expand {
                            raw = ext.opencodeFreeApiKeyFile;
                            home = config.home.homeDirectory;
                            configHome = config.xdg.configHome;
                            dataHome = config.xdg.dataHome;
                          }
                        }"
                  );

                  home.activation.seed-pi-agent = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
                    PATH=${
                      lib.makeBinPath [
                        pkgs.jq
                        pkgs.coreutils
                        npmWrapper
                      ]
                    }:$PATH ${pkgs.bash}/bin/bash ${./lib/seed.sh} ${lib.escapeShellArg dataDir} ${settingsSeed} ${modelsSeed} ${npmWrapper}/bin/npm
                  '';
                };
              }
            )
          ];

          icedos.system.tips.list =
            lib.optionals cfg.desktopEntry [
              "pi is in the app launcher; it opens in your default terminal."
            ]
            ++ lib.optionals (ext.meters.cost && ext.meters.speed) [
              "The pi footer shows output tok/s per response and a session average; /speed on/off toggles it."
            ]
            ++ lib.optionals cfg.includeInIcedosGc [
              "icedos gc also clears out old pi sessions."
            ];
        }
      )
    ];

  meta = {
    name = "pi-agent";
    dependencies = [ { modules = [ "agent-launch" ]; } ];
  };
}
