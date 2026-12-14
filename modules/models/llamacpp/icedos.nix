{ icedosLib, lib, ... }:

{
  options.icedos.ai-tools.llamacpp =
    let
      inherit (lib) importTOML types;

      inherit (icedosLib)
        mkAttrsOfOption
        mkBoolOption
        mkEitherOption
        mkEnumOption
        mkFloatBetweenOption
        mkIntBetweenOption
        mkNullableOption
        mkStrOption
        mkSubmoduleListOption
        ;

      defaults = (importTOML ./config.toml).icedos.ai-tools.llamacpp;
      inherit (defaults) lifecycle settings;
    in
    {
      # Applied to the nixpkgs llama.cpp with fetchpatch, so any entry rebuilds it locally.
      patches = mkSubmoduleListOption { default = defaults.patches; } {
        url = mkStrOption { };
        hash = mkStrOption { };
      };

      # An allowlist, since a raised nice ceiling can starve interactive work. A user-domain
      # pam_limits line outranks group grants, so a listed user loses e.g. @pipewire's -19.
      priorityUsers = mkEitherOption { default = defaults.priorityUsers; } (
        (types.addCheck types.str (v: v == "all"))
        // {
          description = ''the literal "all"'';
        }
      ) (types.listOf types.str);

      service = mkBoolOption { default = defaults.service; };

      source = {
        version = mkStrOption { default = defaults.source.version; };
        hash = mkStrOption { default = defaults.source.hash; };
        npmDepsHash = mkStrOption { default = defaults.source.npmDepsHash; };

        # Warn while evaluating when that pin is no newer than what nixpkgs already ships.
        warning = mkBoolOption { default = defaults.source.warning; };
      };

      lifecycle = {
        # Owned here, not by pi-agent, so its conflict with sleepIdleSeconds is asserted in one module.
        enable = mkBoolOption { default = lifecycle.enable; };

        idle = mkIntBetweenOption {
          path = "icedos.ai-tools.llamacpp.lifecycle.idle";
          source = ./config.toml;
          default = lifecycle.idle;
        } 0 86400;
      };

      settings = {

        # What every settings.models entry inherits. A model is the unit these describe, so a value
        # here only saves repeating it in each entry.
        defaults = {
          # Floor of 1: llama.cpp reads 0 as the model's trained context, which clients would not
          # see, since contextSize is also the window pi-agent advertises.
          contextSize = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.defaults.contextSize";
            source = ./config.toml;
            default = settings.defaults.contextSize;
          } 1 4194304;

          # --n-cpu-moe: keep the MoE experts of the first N layers in RAM; 0 keeps all on the GPU.
          cpuMoe = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.defaults.cpuMoe";
            source = ./config.toml;
            default = settings.defaults.cpuMoe;
          } 0 1024;

          # Output cap per response.
          maxTokens = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.defaults.maxTokens";
            source = ./config.toml;
            default = settings.defaults.maxTokens;
          } 1 1048576;

          # Whether the model emits reasoning content.
          reasoning = mkBoolOption { default = settings.defaults.reasoning; };

          # See pi-agent's thinkingLevelMap for the accepted keys.
          thinkingLevelMap = mkAttrsOfOption {
            default = settings.defaults.thinkingLevelMap;
          } (types.nullOr types.str);
          flashAttn = mkBoolOption { default = settings.defaults.flashAttn; };
          # Sentinels, not counts: -1 is llama.cpp's "auto" and -2 is "all".
          gpuLayers = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.defaults.gpuLayers";
            source = ./config.toml;
            default = settings.defaults.gpuLayers;
          } (-2) 1024;
          # -1 means every core.
          threads = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.defaults.threads";
            source = ./config.toml;
            default = settings.defaults.threads;
          } (-1) 4096;
          batch = {
            size = mkIntBetweenOption {
              path = "icedos.ai-tools.llamacpp.settings.defaults.batch.size";
              source = ./config.toml;
              default = settings.defaults.batch.size;
            } 1 1048576;

            ubatchSize = mkIntBetweenOption {
              path = "icedos.ai-tools.llamacpp.settings.defaults.batch.ubatchSize";
              source = ./config.toml;
              default = settings.defaults.batch.ubatchSize;
            } 1 1048576;
          };
          cache = {
            typeK = mkStrOption { default = settings.defaults.cache.typeK; };
            typeV = mkStrOption { default = settings.defaults.cache.typeV; };
          };
          mmproj = {
            offload = mkBoolOption { default = settings.defaults.mmproj.offload; };
            path = mkStrOption { default = settings.defaults.mmproj.path; };
          };
          # arg.cpp's own ranges, which differ: --prio accepts low (-1), --prio-batch starts at normal (0).
          priority = {
            process = mkIntBetweenOption {
              path = "icedos.ai-tools.llamacpp.settings.defaults.priority.process";
              source = ./config.toml;
              default = settings.defaults.priority.process;
            } (-1) 3;

            batch = mkIntBetweenOption {
              path = "icedos.ai-tools.llamacpp.settings.defaults.priority.batch";
              source = ./config.toml;
              default = settings.defaults.priority.batch;
            } 0 3;
          };
          # 0 omits --parallel (auto slots, unified KV cache); a count splits contextSize across slots.
          parallel = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.defaults.parallel";
            source = ./config.toml;
            default = settings.defaults.parallel;
          } 0 256;
          spec = {
            type = mkStrOption { default = settings.defaults.spec.type; };

            draft = {
              model = mkStrOption { default = settings.defaults.spec.draft.model; };

              nMax = mkIntBetweenOption {
                path = "icedos.ai-tools.llamacpp.settings.defaults.spec.draft.nMax";
                source = ./config.toml;
                default = settings.defaults.spec.draft.nMax;
              } 0 1024;

              pMin = mkFloatBetweenOption {
                path = "icedos.ai-tools.llamacpp.settings.defaults.spec.draft.pMin";
                source = ./config.toml;
                default = settings.defaults.spec.draft.pMin;
              } 0.0 1.0;

              # Upstream llama.cpp has no --spec-draft-sampling: without #27694 the server exits on the flag.
              sampling =
                mkEnumOption
                  {
                    path = "icedos.ai-tools.llamacpp.settings.defaults.spec.draft.sampling";
                    source = ./config.toml;
                    default = settings.defaults.spec.draft.sampling;
                  }
                  [
                    ""
                    "greedy"
                    "probabilistic"
                  ];
            };
          };

        };

        # One llama-server serves all of these, loading a model on demand and evicting the least
        # recently used; a single model is one entry. Each entry becomes a preset section, so its
        # own flags outrank the settings.* defaults for that model.
        models = mkSubmoduleListOption { default = settings.models; } {
          # GGUF to load. An assertion rejects "" and a repeated id.
          path = mkStrOption { default = ""; };

          # Preset section name, which the router also uses as the model id, and the id pi-agent
          # asks for; "" derives it from the file name. An assertion rejects duplicates and "]".
          id = mkStrOption { default = ""; };

          # Display name in the agent's model picker; "" uses the id.
          name = mkStrOption { default = ""; };

          # null inherits settings.defaults.*; set it here when the models differ, since the
          # context is both the server's n_ctx and the window pi-agent advertises.
          contextSize = mkNullableOption { default = null; } types.ints.positive;
          # null inherits the matching settings.defaults value.
          cpuMoe = mkNullableOption { default = null; } (types.ints.between 0 1024);
          maxTokens = mkNullableOption { default = null; } types.ints.positive;
          reasoning = mkNullableOption { default = null; } types.bool;
          thinkingLevelMap = mkNullableOption { default = null; } (types.attrsOf (types.nullOr types.str));

          # Projector for this model; null inherits settings.defaults.mmproj.path.
          mmproj = mkNullableOption { default = null; } types.str;

          # Extra llama-server flags as INI key = value, e.g. ple = "/path/x-00002-of-00002.gguf".
          # Keys are llama.cpp's own (short forms work), and they outrank every settings.* default.
          flags = mkAttrsOfOption { default = { }; } (
            types.oneOf [
              types.str
              types.int
              types.bool
            ]
          );
        };

        reasoning = {
          # Bounded here, not by an assertion: the serve script divides by it before
          # assertions run, so 0 would abort with a bare "division by zero".
          budgetDivider = mkFloatBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.reasoning.budgetDivider";
            source = ./config.toml;
            default = settings.reasoning.budgetDivider;
          } 0.001 1024;

          preserve = mkBoolOption { default = settings.reasoning.preserve; };
        };

        server = {
          host = mkStrOption { default = settings.server.host; };

          port = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.server.port";
            source = ./config.toml;
            default = settings.server.port;
          } 1 65535;

          # Int, not number: arg.cpp uses std::stoi, which truncates 2.5 to 2 and rejects 0.5.
          sleepIdleSeconds = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.server.sleepIdleSeconds";
            source = ./config.toml;
            default = settings.server.sleepIdleSeconds;
          } (-1) 86400;

          # How many models may be resident at once (0 is unlimited). A request for
          # another one unloads the least recently used idle model first.
          modelsMax = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.server.modelsMax";
            source = ./config.toml;
            default = settings.server.modelsMax;
          } 0 64;

          # MiB of device memory to keep free per device, unloading idle models until
          # the next one fits. 0 disables the check, which leaves modelsMax to decide.
          modelsMemoryMargin = mkIntBetweenOption {
            path = "icedos.ai-tools.llamacpp.settings.server.modelsMemoryMargin";
            source = ./config.toml;
            default = settings.server.modelsMemoryMargin;
          } 0 1048576;
        };

        vulkan = {
          # Keeps tensors out of the small ReBAR window, which cuts token generation ~3x on cards like Navi21.
          # With Resizable BAR enabled the window is the whole of VRAM, and this costs ~2% instead.
          disableHostVisibleVidmem = mkBoolOption { default = settings.vulkan.disableHostVisibleVidmem; };

          # RADV-only: appends nogttspill to RADV_PERFTEST so allocations stay out of system RAM under VRAM pressure.
          radvNoGttSpill = mkBoolOption { default = settings.vulkan.radvNoGttSpill; };
        };
      };

      # Skills for this module (name = SKILL.md), loaded by every agent via icedos.ai-tools.skills.pool.
      skills = mkAttrsOfOption { default = defaults.skills; } lib.types.lines;
    };

  outputs.nixosModules =
    { repoUrl, ... }:
    [
      (
        {
          config,
          pkgs,
          lib,
          ...
        }:

        let
          inherit (lib)
            attrNames
            concatMap
            elem
            filterAttrs
            mkIf
            optionals
            ;
          inherit (config.icedos) users;

          cfg = config.icedos.ai-tools.llamacpp;
          inherit (cfg)
            patches
            priorityUsers
            service
            source
            ;
          inherit (cfg.settings.defaults) flashAttn gpuLayers threads;
          inherit (cfg.settings.server)
            host
            port
            sleepIdleSeconds
            ;
          parallel = cfg.settings.defaults.parallel;

          batchSize = cfg.settings.defaults.batch.size;
          ubatchSize = cfg.settings.defaults.batch.ubatchSize;
          cacheTypeK = cfg.settings.defaults.cache.typeK;
          cacheTypeV = cfg.settings.defaults.cache.typeV;
          defaultContextSize = cfg.settings.defaults.contextSize;
          defaultCpuMoe = cfg.settings.defaults.cpuMoe;
          defaultMaxTokens = cfg.settings.defaults.maxTokens;
          defaultReasoning = cfg.settings.defaults.reasoning;
          defaultThinkingLevelMap = cfg.settings.defaults.thinkingLevelMap;
          mmproj = cfg.settings.defaults.mmproj.path;
          mmprojOffload = cfg.settings.defaults.mmproj.offload;
          prio = cfg.settings.defaults.priority.process;
          prioBatch = cfg.settings.defaults.priority.batch;
          reasoningBudgetDivider = cfg.settings.reasoning.budgetDivider;
          reasoningPreserve = cfg.settings.reasoning.preserve;
          specType = cfg.settings.defaults.spec.type;
          specDraftModel = cfg.settings.defaults.spec.draft.model;
          specDraftNMax = cfg.settings.defaults.spec.draft.nMax;
          specDraftPMin = cfg.settings.defaults.spec.draft.pMin;
          specDraftSampling = cfg.settings.defaults.spec.draft.sampling;
          vkDisableHostVisibleVidmem = cfg.settings.vulkan.disableHostVisibleVidmem;
          radvNoGttSpill = cfg.settings.vulkan.radvNoGttSpill;

          lifecycle = cfg.lifecycle.enable;
          lifecycleIdleSeconds = cfg.lifecycle.idle;

          # Not configurable: pi-agent's context-cap excludes this exact name.
          provider = "llamacpp";

          # The GGUF file name, minus a split model's -00001-of-00003 suffix: the id an entry gets
          # when it does not name one. It is also the preset section the router maps it by.
          modelIdOf =
            path:
            let
              stem = lib.removeSuffix ".gguf" (baseNameOf path);
              shard = lib.match "(.*)-[0-9]{5}-of-[0-9]{5}" stem;
            in
            if shard == null then stem else lib.head shard;

          models = cfg.settings.models;
          modelsMax = cfg.settings.server.modelsMax;
          modelsMemoryMargin = cfg.settings.server.modelsMemoryMargin;

          # Served models: every settings.models entry becomes a preset section, so the wrapper
          # starts llama-server with no -m and a preset file instead of a model path.
          modelSpecs = map (
            m:
            let
              id = if m.id != "" then m.id else modelIdOf m.path;
            in
            {
              flags = m.flags;
              inherit (m) path;
              inherit id;
              name = if m.name != "" then m.name else id;
              contextSize = if m.contextSize != null then m.contextSize else defaultContextSize;
              cpuMoe = if m.cpuMoe != null then m.cpuMoe else defaultCpuMoe;
              maxTokens = if m.maxTokens != null then m.maxTokens else defaultMaxTokens;
              reasoning = if m.reasoning != null then m.reasoning else defaultReasoning;
              thinkingLevelMap =
                if m.thinkingLevelMap != null then m.thinkingLevelMap else defaultThinkingLevelMap;
              mmproj = if m.mmproj != null then m.mmproj else mmproj;
            }
          ) models;
          active = models != [ ];

          # What every model instance takes from settings.*. They go into the preset's [*] section,
          # where a model's own section outranks them. A null value is a bare flag.
          sharedFlags = [
            {
              name = "ngl";
              value = toString gpuLayers;
            }
            {
              name = "threads";
              value = toString threads;
            }
            {
              name = "batch-size";
              value = toString batchSize;
            }
            {
              name = "ubatch-size";
              value = toString ubatchSize;
            }
          ]
          ++ lib.optional (parallel > 0) {
            name = "parallel";
            value = toString parallel;
          }
          ++ [
            {
              name = "prio";
              value = toString prio;
            }
            {
              name = "prio-batch";
              value = toString prioBatch;
            }
          ]
          # An entry that sets its own n-cpu-moe keeps it: 0 is a real override here.
          ++ lib.optional (defaultCpuMoe > 0) {
            name = "n-cpu-moe";
            value = toString defaultCpuMoe;
          }
          ++ lib.optional (cacheTypeK != "") {
            name = "cache-type-k";
            value = cacheTypeK;
          }
          ++ lib.optional (cacheTypeV != "") {
            name = "cache-type-v";
            value = cacheTypeV;
          }
          ++ lib.optional (specType != "") {
            name = "spec-type";
            value = specType;
          }
          ++ lib.optional (specDraftModel != "") {
            name = "spec-draft-model";
            value = specDraftModel;
          }
          ++ lib.optional (specDraftNMax > 0) {
            name = "spec-draft-n-max";
            value = toString specDraftNMax;
          }
          ++ lib.optional (specDraftPMin > 0) {
            name = "spec-draft-p-min";
            value = toString specDraftPMin;
          }
          ++ lib.optional (specDraftSampling != "") {
            name = "spec-draft-sampling";
            value = specDraftSampling;
          }
          ++ [
            {
              name = "flash-attn";
              value = if flashAttn then "on" else "off";
            }
          ]
          ++ lib.optional (sleepIdleSeconds > 0) {
            name = "sleep-idle-seconds";
            value = toString sleepIdleSeconds;
          }
          ++ lib.optional reasoningPreserve {
            name = "reasoning-preserve";
            value = null;
          };

          # Nix's toString renders true as "1" and null as "", which the INI parser would drop or
          # read as a number, so booleans and bare flags are spelled out.
          iniValue =
            v:
            if v == null then
              "true"
            else if builtins.isBool v then
              (if v then "true" else "false")
            else
              toString v;

          # A model whose flags already set the budget keeps them, in either spelling the preset
          # parser accepts: the long option name or the env name it maps to.
          presetSetsBudget =
            s: builtins.hasAttr "reasoning-budget" s.flags || builtins.hasAttr "LLAMA_ARG_THINK_BUDGET" s.flags;

          # One [id] section per model: the file, its context, its projector and its own flags.
          presetSection =
            s:
            [
              "[${s.id}]"
              "model = ${s.path}"
              "ctx-size = ${toString s.contextSize}"
            ]
            ++ lib.optionals (!presetSetsBudget s) [
              "reasoning-budget = ${
                toString (lib.max 1 (builtins.floor (s.contextSize / reasoningBudgetDivider)))
              }"
            ]
            # Compare against the [*] value, since 0 (every expert layer on the GPU) is an override too.
            ++ lib.optional (s.cpuMoe != defaultCpuMoe && !(builtins.hasAttr "n-cpu-moe" s.flags)) (
              "n-cpu-moe = ${toString s.cpuMoe}"
            )
            ++ lib.optionals (s.mmproj != "") [
              "mmproj = ${s.mmproj}"
              "image-min-tokens = 1024"
            ]
            ++ lib.optional (s.mmproj != "" && !mmprojOffload) "mmproj-offload = false"
            ++ map (k: "${k} = ${iniValue s.flags.${k}}") (lib.attrNames s.flags)
            ++ [ "" ];

          # The router reads every model from this file, which is why the wrapper passes no -m.
          presetFile = pkgs.writeText "llamacpp-preset.ini" (
            lib.concatStringsSep "\n" (
              [
                "# Generated by icedos.ai-tools.llamacpp. Every model instance inherits [*]."
                "[*]"
              ]
              ++ map (f: "${f.name} = ${iniValue f.value}") sharedFlags
              ++ [ "" ]
              ++ lib.concatMap presetSection modelSpecs
            )
          );

          llamaArgs = lib.concatStringsSep " " (
            [
              "--host"
              (lib.escapeShellArg host)
              "--port"
              (toString port)
              "--models-preset"
              presetFile
              "--models-max"
              (toString modelsMax)
            ]
            ++ lib.optionals (modelsMemoryMargin > 0) [
              "--models-memory-margin"
              (toString modelsMemoryMargin)
            ]
          );

          # The numeric front of a release tag: "1.1.1" from "1.1.1", "1.1.1-rc2" and "v1.1.1".
          # A build-numbered version ("b6123") has none, and versions from two schemes cannot be
          # ordered, so they compare as null and simply do not warn.
          releasePrefix =
            v:
            let
              m = lib.match "([0-9]+(\\.[0-9]+)*)" v;
            in
            if m == null then null else lib.head m;
          nixpkgsLlamaVersion = pkgs.llama-cpp-vulkan.version;
          pinnedRelease = releasePrefix source.version;
          nixpkgsRelease = releasePrefix nixpkgsLlamaVersion;
          pinObsolete =
            source.warning
            && source.version != ""
            && pinnedRelease != null
            && nixpkgsRelease != null
            && lib.versionAtLeast nixpkgsRelease pinnedRelease;

          llamaCpp =
            lib.warnIf pinObsolete
              ''
                icedos.ai-tools.llamacpp.source pins llama.cpp ${source.version}, and nixpkgs already ships
                ${nixpkgsLlamaVersion}: the pin now rebuilds the same release from a fetched source. Drop
                source.version, source.hash and source.npmDepsHash to use the packaged build, or set
                source.warning = false to pin silently.''
              (
                if patches == [ ] && source.version == "" then
                  pkgs.llama-cpp-vulkan
                else
                  pkgs.llama-cpp-vulkan.overrideAttrs (
                    old:
                    {
                      patches = (old.patches or [ ]) ++ map (p: pkgs.fetchpatch { inherit (p) url hash; }) patches;
                    }
                    // lib.optionalAttrs (source.version != "") {
                      inherit (source) version npmDepsHash;
                      src = pkgs.fetchFromGitHub {
                        owner = "ggml-org";
                        repo = "llama.cpp";
                        tag = "v${source.version}";
                        inherit (source) hash;
                      };
                    }
                  )
              );

          # What a client dials: a wildcard bind is not an address, and IPv6 needs brackets in a URL.
          clientHost =
            if host == "0.0.0.0" then
              "127.0.0.1"
            else if host == "::" || host == "[::]" then
              "[::1]"
            else if lib.hasInfix ":" host && !(lib.hasPrefix "[" host) then
              "[${host}]"
            else
              host;

          hasPiAgent = icedosLib.hasModule {
            inherit config repoUrl;
            name = "pi-agent";
          };

          # Any before_provider_request handler disables pi-agent's Idempotency-Key reuse,
          # so an extension that can never start a server would make every auto-retry billable.
          lifecycleEnabled = lifecycle && hasPiAgent && active;

          # pi-agent loads inline source, so the markers are filled in Nix with the same JS escaping.
          lifecycleText = lib.replaceStrings [ "@llamacppUrl@" "@llamacppIdleSeconds@" ] (map
            (lib.replaceStrings [ "\\" "\"" "\n" "\r" ] [ "\\\\" "\\\"" "\\n" "\\r" ])
            [
              "http://${clientHost}:${toString port}"
              (toString lifecycleIdleSeconds)
            ]
          ) (builtins.readFile ./extensions/llamacpp-lifecycle.ts);
          lifecycleLeftover = lib.length (builtins.split "@[a-zA-Z_][0-9A-Za-z_-]*@" lifecycleText) > 1;

          # The agent picks a model by its id, which the router maps to a preset section.
          piModel = s: {
            inherit (s)
              id
              name
              reasoning
              maxTokens
              thinkingLevelMap
              ;
            contextWindow = s.contextSize;
            # The server only accepts images with a projector loaded.
            input = [ "text" ] ++ lib.optional (s.mmproj != "") "image";

            cost = {
              input = 0;
              output = 0;
              cacheRead = 0;
              cacheWrite = 0;
            };
          };

          # Zero cost: the power meter reports the real electricity instead.
          llamacppProviders = lib.optionalAttrs active {
            ${provider} = {
              api = "openai-completions";
              apiKey = "no-key";
              baseUrl = "http://${clientHost}:${toString port}/v1";

              models = map piModel (lib.filter (s: modelIdOf s.path != "") modelSpecs);
            };
          };

          llamaServer = pkgs.writeShellScript "llamacpp-serve" ''
            ${lib.optionalString vkDisableHostVisibleVidmem "export GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM=1"}
            ${lib.optionalString radvNoGttSpill "export RADV_PERFTEST=\"\${RADV_PERFTEST:+$RADV_PERFTEST,}nogttspill\""}
            RUNTIME="''${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR unset}"
            ${pkgs.coreutils}/bin/mkdir -p "$RUNTIME/icedos"

            # Atomic O_EXCL claim: racing callers both pass serve's guard. Nothing removes the
            # pidfile on exit, so the wrapper must also recognise stale ones.
            PIDFILE="$RUNTIME/icedos/llamacpp.pid"
            claim() { (set -C; echo "$$" >"$PIDFILE") 2>/dev/null; }

            if ! claim; then
              OWNER=$(${pkgs.coreutils}/bin/cat "$PIDFILE" 2>/dev/null || true)
              if [[ "$OWNER" =~ ^[1-9][0-9]*$ ]] &&
                 kill -0 "$OWNER" 2>/dev/null &&
                 ${pkgs.gnugrep}/bin/grep -qa 'llama-server\|llamacpp-serve' \
                   "/proc/$OWNER/cmdline" 2>/dev/null; then
                echo "llamacpp is already running (PID $OWNER)" >&2
                exit 1
              fi

              # Stale pidfile. mkdir is atomic, so only one wrapper removes it; a bare rm
              # could delete a claim another wrapper just won.
              if ${pkgs.coreutils}/bin/mkdir "$PIDFILE.recover" 2>/dev/null; then
                ${pkgs.coreutils}/bin/rm -f "$PIDFILE"
                claim || true
                ${pkgs.coreutils}/bin/rmdir "$PIDFILE.recover" 2>/dev/null || true
              else
                # Another wrapper is recovering.
                ${pkgs.coreutils}/bin/sleep 0.3
              fi

              if [[ "$(${pkgs.coreutils}/bin/cat "$PIDFILE" 2>/dev/null)" != "$$" ]]; then
                echo "llamacpp is already starting" >&2
                exit 1
              fi
            fi

            # Wait for dmemcg-booster to enable dmem on this scope.
            DMEM_DEVICE=$(${pkgs.gawk}/bin/awk '{print $1}' /sys/fs/cgroup/dmem.capacity 2>/dev/null) || true
            if [ -n "$DMEM_DEVICE" ]; then
              CGROUP_PATH=$(${pkgs.gnused}/bin/sed 's/0:://' /proc/$$/cgroup 2>/dev/null) || true
              dmem_path="/sys/fs/cgroup/''${CGROUP_PATH}"
              for _ in $(${pkgs.coreutils}/bin/seq 1 10); do
                [ -f "$dmem_path/dmem.low" ] && break
                ${pkgs.coreutils}/bin/sleep 1
              done
              if [ -f "$dmem_path/dmem.low" ]; then
                echo "''${DMEM_DEVICE} max" > "$dmem_path/dmem.low" 2>/dev/null || true
                ( while ${pkgs.coreutils}/bin/sleep 5; do
                    kill -0 "$$" 2>/dev/null || exit 0
                    CURRENT=$(${pkgs.gawk}/bin/awk -v dev="''${DMEM_DEVICE}" '$1==dev {print $2}' "$dmem_path/dmem.current" 2>/dev/null)
                    [ -n "$CURRENT" ] && echo "''${DMEM_DEVICE} $CURRENT" > "$dmem_path/dmem.min" 2>/dev/null
                  done ) &
              fi
            fi

            # The preset file holds the per-model flags; this line only adds the router's own arguments.
            exec ${pkgs.util-linux}/bin/chrt --other 0 ${llamaCpp}/bin/llama-server \
              ${llamaArgs} \
              "$@"
          '';
        in
        {
          environment.systemPackages = [
            llamaCpp
          ];

          icedos.system.toolset.commands = [
            {
              command = "llamacpp";
              help = "print llamacpp related commands";

              commands = [
                {
                  command = "serve";
                  help = "Run the model server with optional --flags";

                  script = ''
                    ${icedosLib.bash.mkFlags {
                      prefix = "LLAMACPP";
                      passthroughUnknown = true;
                      flags = [
                        {
                          name = "host";
                          short = "H";
                          type = "string";
                          default = host;
                          description = "Listen address";
                        }
                        {
                          name = "port";
                          short = "p";
                          type = "int";
                          default = port;
                          description = "Listen port";
                        }
                        {
                          name = "gpu-layers";
                          short = "ngl";
                          type = "int";
                          default = gpuLayers;
                          description = "GPU layers";
                        }
                        {
                          name = "threads";
                          short = "t";
                          type = "int";
                          default = threads;
                          description = "CPU threads";
                        }
                        {
                          name = "batch-size";
                          short = "b";
                          type = "int";
                          default = batchSize;
                          description = "Batch size";
                        }
                        {
                          name = "ubatch-size";
                          type = "int";
                          default = ubatchSize;
                          description = "Microbatch size";
                        }
                        {
                          name = "parallel";
                          short = "np";
                          type = "int";
                          default = parallel;
                          description = "Server slots (0 = llama.cpp auto)";
                        }
                        {
                          name = "cache-type-k";
                          short = "ctk";
                          type = "string";
                          default = cacheTypeK;
                          description = "KV cache type for K";
                        }
                        {
                          name = "cache-type-v";
                          short = "ctv";
                          type = "string";
                          default = cacheTypeV;
                          description = "KV cache type for V";
                        }
                        {
                          name = "spec-type";
                          type = "string";
                          default = specType;
                          description = "Speculative decoding types";
                        }
                        {
                          name = "spec-draft-n-max";
                          type = "int";
                          default = specDraftNMax;
                          description = "Draft tokens per speculative step (0 = llama.cpp default)";
                        }
                        {
                          # string: the flag parser has no float type, llama.cpp validates the value
                          name = "spec-draft-p-min";
                          type = "string";
                          default = toString specDraftPMin;
                          description = "Minimum draft probability (0 = llama.cpp default)";
                        }
                        {
                          name = "spec-draft-sampling";
                          type = "string";
                          default = specDraftSampling;
                          description = "Draft verification: greedy or probabilistic";
                        }
                        {
                          name = "mmproj";
                          type = "string";
                          default = mmproj;
                          description = "Multimodal projector path";
                        }
                        {
                          name = "prio";
                          type = "int";
                          default = prio;
                          description = "Process/thread priority level (-1 to 3)";
                        }
                        {
                          name = "prio-batch";
                          type = "int";
                          default = prioBatch;
                          description = "Batch thread priority level (0-3)";
                        }
                        {
                          name = "flash-attn";
                          type = "enum";
                          default = if flashAttn then "on" else "off";
                          description = "Flash attention";
                          choices = [
                            "on"
                            "off"
                            "auto"
                          ];
                        }
                        {
                          name = "reasoning-preserve";
                          type = "bool";
                          default = reasoningPreserve;
                          description = "Preserve reasoning trace";
                        }
                        {
                          name = "detached";
                          short = "d";
                          type = "bool";
                          default = false;
                          description = "Run in background";
                        }
                      ];
                    }}

                    # Courtesy check for a readable error only. It never removes a stale pidfile:
                    # that races the wrapper, whose O_EXCL claim is the sole authority.
                    PIDFILE="''${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR unset}/icedos/llamacpp.pid"
                    if [[ -f "$PIDFILE" ]]; then
                      PID=$(${pkgs.coreutils}/bin/cat "$PIDFILE" 2>/dev/null || true)
                      if [[ "$PID" =~ ^[1-9][0-9]*$ ]] &&
                         kill -0 "$PID" 2>/dev/null &&
                         ${pkgs.gnugrep}/bin/grep -qa 'llama-server\|llamacpp-serve' \
                           "/proc/$PID/cmdline" 2>/dev/null; then
                        die "llamacpp is already running (PID $PID)"
                      fi
                    fi

                    ARGS=()
                    if [[ "$LLAMACPP_HOST_SET" == "1" ]]; then ARGS+=(--host "$LLAMACPP_HOST"); fi
                    if [[ "$LLAMACPP_PORT_SET" == "1" ]]; then ARGS+=(--port "$LLAMACPP_PORT"); fi
                    if [[ "$LLAMACPP_GPU_LAYERS_SET" == "1" ]]; then ARGS+=(--gpu-layers "$LLAMACPP_GPU_LAYERS"); fi
                    if [[ "$LLAMACPP_THREADS_SET" == "1" ]]; then ARGS+=(--threads "$LLAMACPP_THREADS"); fi
                    if [[ "$LLAMACPP_BATCH_SIZE_SET" == "1" ]]; then ARGS+=(--batch-size "$LLAMACPP_BATCH_SIZE"); fi
                    if [[ "$LLAMACPP_UBATCH_SIZE_SET" == "1" ]]; then ARGS+=(--ubatch-size "$LLAMACPP_UBATCH_SIZE"); fi
                    if [[ "$LLAMACPP_PARALLEL_SET" == "1" && "$LLAMACPP_PARALLEL" != "0" ]]; then ARGS+=(--parallel "$LLAMACPP_PARALLEL"); fi
                    if [[ "$LLAMACPP_CACHE_TYPE_K_SET" == "1" ]]; then ARGS+=(--cache-type-k "$LLAMACPP_CACHE_TYPE_K"); fi
                    if [[ "$LLAMACPP_CACHE_TYPE_V_SET" == "1" ]]; then ARGS+=(--cache-type-v "$LLAMACPP_CACHE_TYPE_V"); fi
                    if [[ "$LLAMACPP_SPEC_TYPE_SET" == "1" ]]; then ARGS+=(--spec-type "$LLAMACPP_SPEC_TYPE"); fi
                    if [[ "$LLAMACPP_SPEC_DRAFT_N_MAX_SET" == "1" ]]; then ARGS+=(--spec-draft-n-max "$LLAMACPP_SPEC_DRAFT_N_MAX"); fi
                    if [[ "$LLAMACPP_SPEC_DRAFT_P_MIN_SET" == "1" ]]; then ARGS+=(--spec-draft-p-min "$LLAMACPP_SPEC_DRAFT_P_MIN"); fi
                    if [[ "$LLAMACPP_SPEC_DRAFT_SAMPLING_SET" == "1" ]]; then ARGS+=(--spec-draft-sampling "$LLAMACPP_SPEC_DRAFT_SAMPLING"); fi
                    if [[ "$LLAMACPP_MMPROJ_SET" == "1" ]]; then ARGS+=(--mmproj "$LLAMACPP_MMPROJ" --image-min-tokens 1024); fi
                    if [[ "$LLAMACPP_PRIO_SET" == "1" ]]; then ARGS+=(--prio "$LLAMACPP_PRIO"); fi
                    if [[ "$LLAMACPP_PRIO_BATCH_SET" == "1" ]]; then ARGS+=(--prio-batch "$LLAMACPP_PRIO_BATCH"); fi
                    if [[ "$LLAMACPP_FLASH_ATTN_SET" == "1" ]]; then ARGS+=(--flash-attn "$LLAMACPP_FLASH_ATTN"); fi
                    if [[ "$LLAMACPP_REASONING_PRESERVE_SET" == "1" ]]; then
                      if [[ "$LLAMACPP_REASONING_PRESERVE" == "true" ]]; then
                        ARGS+=(--reasoning-preserve)
                      else
                        ARGS+=(--no-reasoning-preserve)
                      fi
                    fi
                    ARGS+=("$@")

                    if [[ "$LLAMACPP_DETACHED" == "true" ]]; then
                      # RUNTIME belongs to the wrapper, and the redirect runs before it can mkdir.
                      ${pkgs.coreutils}/bin/mkdir -p "$XDG_RUNTIME_DIR/icedos"
                      nohup systemd-run --user --scope ${llamaServer} "''${ARGS[@]}" >"$XDG_RUNTIME_DIR/icedos/llamacpp.log" 2>&1 &
                    else
                      exec systemd-run --user --scope ${llamaServer} "''${ARGS[@]}"
                    fi
                  '';
                }

                {
                  command = "stop";
                  help = "Stop the running server and free its VRAM";

                  script = ''
                    SLEEP=${pkgs.coreutils}/bin/sleep
                    SYSTEMCTL=${pkgs.systemd}/bin/systemctl
                    GREP=${pkgs.gnugrep}/bin/grep
                    CAT=${pkgs.coreutils}/bin/cat
                    RM=${pkgs.coreutils}/bin/rm

                    # is_help_flag is true for "", so only consult it once an argument was given.
                    if [[ $# -gt 0 ]]; then
                      if [[ -n "$1" ]] && is_help_flag "$1"; then
                        echo "Usage: icedos llamacpp stop"
                        exit 0
                      fi
                      die "stop takes no arguments"
                    fi

                    PIDFILE="''${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR unset}/icedos/llamacpp.pid"

                    # Before reporting "not running", check nothing still serves; a server
                    # with a lost pidfile would otherwise keep its ~13 GiB unnoticed.
                    orphaned() {
                      ${pkgs.curl}/bin/curl -sf -m 2 -o /dev/null \
                        http://${clientHost}:${toString port}/health
                    }

                    # Stop through systemd, or Restart= revives the server. Match live states positively:
                    # failed, inactive and a systemctl error must fall through to the pidfile path.
                    STATE=$("$SYSTEMCTL" --user show -P ActiveState llamacpp 2>/dev/null) || STATE=""
                    case "$STATE" in
                      active | activating | reloading | refreshing | deactivating | maintenance)
                        "$SYSTEMCTL" --user stop llamacpp || die "failed to stop the llamacpp user unit"
                        # Nothing else removes the unit's pidfile, and a leftover one confuses a later hand-run serve.
                        "$RM" -f "$PIDFILE"
                        echo "llamacpp stopped (systemd unit)"
                        exit 0
                        ;;
                    esac

                    if [[ ! -f "$PIDFILE" ]]; then
                      if orphaned; then
                        die "a llamacpp server is serving ${clientHost}:${toString port} but no pidfile identifies it; stop it by hand"
                      fi
                      echo "llamacpp is not running"
                      exit 0
                    fi

                    PID=$("$CAT" "$PIDFILE" 2>/dev/null || true)
                    # Unvalidated, `kill -TERM -1` would signal every process the user owns, then KILL them.
                    if [[ ! "$PID" =~ ^[1-9][0-9]*$ ]]; then
                      "$RM" -f "$PIDFILE"
                      if orphaned; then
                        die "a llamacpp server is serving ${host}:${toString port} but no pidfile identifies it; stop it by hand"
                      fi
                      echo "llamacpp is not running (invalid pidfile removed)"
                      exit 0
                    fi

                    # Whether the pid is still our server, since a stale pid can be recycled. cmdline, not comm:
                    # comm is the wrapper's truncated name until exec, and cmdline is empty for zombies.
                    identity() {
                      kill -0 "$PID" 2>/dev/null &&
                        "$GREP" -qa 'llama-server\|llamacpp-serve' "/proc/$PID/cmdline" 2>/dev/null
                    }

                    # /proc/PID lasts until reaping, past exit_files() where VRAM is freed. cmdline empties
                    # earlier, at exit_mm(), which would let the next serve race a half-freed GPU context.
                    running() {
                      [[ -e "/proc/$PID" ]] &&
                        [[ "$("$CAT" "/proc/$PID/stat" 2>/dev/null)" != *') Z '* ]]
                    }

                    if ! identity; then
                      "$RM" -f "$PIDFILE"
                      if orphaned; then
                        die "a llamacpp server is serving ${host}:${toString port} but no pidfile identifies it; stop it by hand"
                      fi
                      echo "llamacpp is not running (stale pidfile removed)"
                      exit 0
                    fi

                    kill -TERM "$PID" 2>/dev/null || true

                    # Unmapping took 32.5 s with a request in flight. ~95 s budget (each turn is just
                    # over 0.1 s), sized against systemd's 90 s DefaultTimeoutStopSec.
                    i=0
                    while ((i++ < 900)); do
                      running || break
                      "$SLEEP" 0.1
                    done

                    if running; then
                      kill -KILL "$PID" 2>/dev/null || true
                      i=0
                      while ((i++ < 50)); do
                        running || break
                        "$SLEEP" 0.1
                      done
                    fi

                    # Keep the pidfile of a survivor, or serve's guard would start a second server.
                    if running; then
                      die "llamacpp (PID $PID) did not exit; VRAM is still held"
                    fi

                    "$RM" -f "$PIDFILE"
                    echo "llamacpp stopped (PID $PID)"
                  '';
                }
              ];
            }
          ];

          # optionalAttrs, not mkIf: mkIf still resolves the option path, which fails without pi-agent.
          icedos.ai-tools = {
            # Skills for this module, added to the shared icedos.ai-tools.skills.pool.
            skills.pool = lib.mapAttrs (_: lib.mkDefault) config.icedos.ai-tools.llamacpp.skills;
          }
          // lib.optionalAttrs hasPiAgent {
            agents.pi-agent.extensions.meters.power.providers = lib.optional active provider;
            agents.pi-agent.settings.providers = llamacppProviders;
            agents.pi-agent.extensions.inline = lib.optionalAttrs lifecycleEnabled {
              llamacpp-lifecycle = lib.mkDefault lifecycleText;
            };
          };

          assertions = [
            {
              # llama.cpp rejects unknown types at startup, which lifecycle only shows as a server that never gets healthy.
              assertion =
                specType == ""
                || lib.all (
                  x:
                  builtins.elem x [
                    "none"
                    "draft-simple"
                    "draft-eagle3"
                    "draft-mtp"
                    "draft-dflash"
                    "draft-dspark"
                    "ngram-simple"
                    "ngram-map-k"
                    "ngram-map-k4v"
                    "ngram-mod"
                    "ngram-cache"
                  ]
                ) (lib.splitString "," specType);
              message = ''
                icedos.ai-tools.llamacpp.settings.spec.type must be a comma-separated
                list of llama.cpp --spec-type values: none, draft-simple,
                draft-eagle3, draft-mtp, draft-dflash, draft-dspark,
                ngram-simple, ngram-map-k, ngram-map-k4v, ngram-mod or
                ngram-cache.
              '';
            }
            {
              # After the extension stops the unit, serve --detached starts a scope outside it,
              # and systemd reports inactive for a running server.
              assertion = !(service && lifecycleEnabled);
              message = ''
                icedos.ai-tools.llamacpp.service cannot be combined with
                lifecycle.enable: the extension starts and stops the server itself, so
                the systemd unit ends up fighting it. Pick one owner.
              '';
            }
            {
              # /slots is not on llama.cpp's bypass_sleep list, so polling it every 15 s keeps waking the server.
              assertion = !lifecycleEnabled || sleepIdleSeconds <= 0;
              message = ''
                icedos.ai-tools.llamacpp.lifecycle.enable cannot be combined with
                settings.server.sleepIdleSeconds > 0: the extension polls /slots, which wakes a
                sleeping server. Pick one idle mechanism.
              '';
            }
            {
              assertion = lib.all (m: m.path != "") models;
              message = "icedos.ai-tools.llamacpp.settings.models entries need a path.";
            }
            {
              # The section name is the model id the agent asks for, so a repeat would hide one.
              assertion = lib.length (lib.unique (map (m: m.id) modelSpecs)) == lib.length modelSpecs;
              message = ''
                icedos.ai-tools.llamacpp.settings.models has two entries with the same id. The id is
                settings.models.*.id, or the file name minus .gguf and the -00001-of-00002 shard
                suffix, and the agent asks for the model by it, so one of the two is unreachable.
              '';
            }
            {
              # A ']' ends the section header, and the INI format has no escaping for it.
              assertion = lib.all (m: !(lib.hasInfix "]" m.id)) modelSpecs;
              message = "icedos.ai-tools.llamacpp.settings.models: an id may not contain ']'.";
            }
            {
              # The router sets or rejects these itself, so setting them per model only misleads.
              assertion = lib.all (
                m:
                !(lib.any (k: m.flags ? ${k}) [
                  "alias"
                  "hf-repo"
                  "host"
                  "model"
                  "models-dir"
                  "models-max"
                  "models-preset"
                  "port"
                ])
              ) models;
              message = ''
                icedos.ai-tools.llamacpp.settings.models.*.flags may not set alias, hf-repo, host,
                model, models-dir, models-max, models-preset or port: the router owns those.
              '';
            }
            {
              # One line per key, or the next flag lands inside this value.
              assertion = lib.all (
                m: lib.all (k: !(lib.hasInfix "\n" (iniValue m.flags.${k}))) (lib.attrNames m.flags)
              ) models;
              message = "icedos.ai-tools.llamacpp.settings.models.*.flags values must be a single line.";
            }
            {
              # An allowlist, so a name nobody owns is a typo.
              assertion = priorityUsers == "all" || lib.all (n: users ? ${n}) priorityUsers;
              message = ''
                icedos.ai-tools.llamacpp.priorityUsers names users that
                icedos.users does not declare: ${
                  lib.concatStringsSep ", " (lib.filter (n: !(users ? ${n})) priorityUsers)
                }
              '';
            }
            {
              assertion = !(hasPiAgent && lifecycleEnabled && lifecycleLeftover);
              message = "llamacpp: unsubstituted placeholder left in llamacpp-lifecycle.ts for pi-agent.";
            }
          ];

          # Lets --prio set a negative nice. RLIMIT_RTPRIO stays unraised on purpose: ggml's
          # SCHED_FIFO workers on every core can lock the desktop out of input handling.
          security.pam.loginLimits =
            let
              # ggml_sched_priority to nice, as mapped in llama.cpp's common.cpp.
              niceOf =
                p:
                if p >= 3 then
                  -20
                else if p == 2 then
                  -10
                else if p == 1 then
                  -5
                else
                  0;

              # Only --prio calls setpriority(); --prio-batch only affects the threadpool.
              nice = niceOf prio;

              priorityFor = n: priorityUsers == "all" || elem n priorityUsers;
              # System users have no interactive session to raise a limit for.
              selected = attrNames (filterAttrs (n: u: (u.isNormalUser or false) && priorityFor n) users);
            in
            optionals (nice < 0) (
              concatMap (user: [
                {
                  domain = user;
                  type = "hard";
                  item = "nice";
                  value = toString nice;
                }

                {
                  domain = user;
                  type = "soft";
                  item = "nice";
                  value = toString nice;
                }
              ]) selected
            );

          systemd.user.services.llamacpp = mkIf (service && active) {
            unitConfig = {
              Description = "llama.cpp server (Vulkan)";
              After = "graphical-session.target";
            };

            wantedBy = [ "graphical-session.target" ];

            serviceConfig = {
              ExecStart = "${llamaServer}";
              Restart = "on-failure";
              RestartSec = 5;
            };
          };

          icedos.system.tips.list = [
            "icedos llamacpp serve runs an AI model on your own machine."
            "icedos llamacpp stop shuts the model down and frees your graphics memory."
          ]
          ++ optionals service [
            "Your local AI model server starts on its own at boot."
          ];
        }
      )
    ];

  meta.name = "llamacpp";
}
