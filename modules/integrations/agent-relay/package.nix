{
  lib,
  makeWrapper,
  bun,
  nodejs,
  python3,
  stdenvNoCC,
}:

let
  version = "0.1.0";

  # A developer's web/node_modules and web/dist must never enter the store paths.
  webSrc = lib.cleanSourceWith {
    name = "agent-relay-web-src";
    src = ./web;
    filter =
      path: _type:
      !(builtins.elem (baseNameOf path) [
        "node_modules"
        "dist"
        ".vite-temp"
      ]);
  };

  # bun install needs the network, so the web deps are one fixed-output derivation.
  webDeps = stdenvNoCC.mkDerivation {
    pname = "agent-relay-web-deps";
    inherit version;
    src = webSrc;
    nativeBuildInputs = [ bun ];
    dontFixup = true;
    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = "sha256-x8HgPrEarwYW786EA2Hg/ta3bcVjw3inZqA9b4CD/ow=";
    buildPhase = ''
      runHook preBuild
      export HOME=$TMPDIR
      export BUN_INSTALL_CACHE_DIR=$TMPDIR/bun-cache
      bun install --frozen-lockfile --no-progress
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r node_modules $out/node_modules
      runHook postInstall
    '';
  };

  webDist = stdenvNoCC.mkDerivation {
    pname = "agent-relay-web-dist";
    inherit version;
    src = webSrc;
    nativeBuildInputs = [
      bun
      nodejs
    ];
    configurePhase = ''
      runHook preConfigure
      rm -rf node_modules dist
      cp -r ${webDeps}/node_modules node_modules
      chmod -R u+w node_modules
      patchShebangs node_modules/typescript/bin node_modules/vite/bin
      runHook postConfigure
    '';
    buildPhase = ''
      runHook preBuild
      export HOME=$TMPDIR
      bun run build
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r dist/. $out/
      runHook postInstall
    '';
  };
in
stdenvNoCC.mkDerivation {
  pname = "agent-relay";
  inherit version;
  src = ./src;
  nativeBuildInputs = [ makeWrapper ];
  nativeCheckInputs = [
    bun
    python3
  ];
  dontBuild = true;
  doCheck = true;

  checkPhase = ''
    runHook preCheck
    export HOME=$(mktemp -d)
    export AGENT_RELAY_STATE=$(mktemp -d)
    export AGENT_RELAY_ROOT=$(mktemp -d)
    export AGENT_RELAY_NO_WEB=1
    # A rebuild runs many builds at once; bun's 5s default fails sync tests on a starved CPU.
    bun test --timeout 120000 tests/
    python3 tests/test_agy_pty.py
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/agent-relay $out/bin
    cp *.ts *.py $out/lib/agent-relay/
    cp -r opencode $out/lib/agent-relay/
    mkdir -p $out/lib/agent-relay/web/dist
    cp -r ${webDist}/. $out/lib/agent-relay/web/dist/
    makeWrapper ${lib.getExe bun} $out/bin/agent-relay --add-flags $out/lib/agent-relay/cli.ts
    makeWrapper ${lib.getExe bun} $out/bin/agent-relay-mcp --add-flags $out/lib/agent-relay/mcp-server.ts
    makeWrapper ${lib.getExe bun} $out/bin/agent-relay-hook --add-flags $out/lib/agent-relay/hook.ts
    makeWrapper ${lib.getExe bun} $out/bin/agent-relay-agy-watch --add-flags $out/lib/agent-relay/agy-watch.ts
    makeWrapper ${lib.getExe bun} $out/bin/agent-relay-web --add-flags $out/lib/agent-relay/web-server.ts
    makeWrapper ${lib.getExe python3} $out/bin/agent-relay-agy \
      --add-flags $out/lib/agent-relay/agy_pty.py \
      --set AGENT_RELAY_AGY_WATCH $out/bin/agent-relay-agy-watch
    runHook postInstall
  '';

  meta = {
    description = "Message relay between pi, Claude Code and Antigravity CLI sessions";
    platforms = lib.platforms.linux;
  };
}
