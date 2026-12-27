{ pkgs }:

let
  inherit (pkgs) lib;

  # Pin refreshed by ./update.sh. Upstream main runs ahead of its tags, so it tracks main.
  source = lib.importJSON ./source.json;

  src = pkgs.fetchFromGitHub {
    owner = "isac322";
    repo = "agent-kwin";
    inherit (source) rev hash;
  };
in
pkgs.rustPlatform.buildRustPackage {
  pname = "kwin-mcp";
  inherit (source) version;
  inherit src;
  sourceRoot = "${src.name}/crates/agent-kwin";

  cargoLock.lockFile = "${src}/crates/agent-kwin/Cargo.lock";
  buildFeatures = [ "kwin-mcp-package" ];

  nativeBuildInputs = [ pkgs.makeBinaryWrapper ];

  # kwin-mcp and kwin-mcp-cli exec agent-kwin beside them; wrapping it covers all three.
  postInstall = ''
    wrapProgram $out/bin/agent-kwin \
      --prefix PATH : ${
        lib.makeBinPath [
          pkgs.dbus
          pkgs.kdePackages.kwin
          pkgs.kdePackages.spectacle
        ]
      }
  '';

  # xkbcommon-dl dlopens libxkbcommon; RUNPATH avoids leaking LD_LIBRARY_PATH to launched apps.
  postFixup = ''
    patchelf --add-rpath ${lib.makeLibraryPath [ pkgs.libxkbcommon ]} $out/bin/.agent-kwin-wrapped
  '';

  doCheck = false;

  meta.mainProgram = "kwin-mcp";
}
