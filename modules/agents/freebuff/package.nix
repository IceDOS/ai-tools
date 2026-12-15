{
  lib,
  stdenvNoCC,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  ripgrep,
}:

let
  # Pin refreshed by ./update.sh from the npm launcher's binaryChecksums.
  source = lib.importJSON ./source.json;
  target =
    {
      x86_64-linux = "linux-x64";
      aarch64-linux = "linux-arm64";
    }
    .${stdenvNoCC.hostPlatform.system};
in
stdenvNoCC.mkDerivation {
  pname = "freebuff";
  inherit (source) version;

  # The npm package is only a self-updating launcher; this is the binary it downloads.
  src = fetchurl {
    url = "https://codebuff.com/api/releases/download/${source.version}/freebuff-${target}.tar.gz";
    hash = source.hashes.${stdenvNoCC.hostPlatform.system};
  };
  sourceRoot = ".";

  nativeBuildInputs = [
    autoPatchelfHook
    makeWrapper
  ];

  # Bun single-file binary: stripping drops the appended JS payload.
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 freebuff -t $out/libexec/freebuff
    install -Dm644 tree-sitter.wasm -t $out/libexec/freebuff
    makeWrapper $out/libexec/freebuff/freebuff $out/bin/freebuff \
      --set-default CODEBUFF_RG_PATH ${lib.getExe ripgrep}
    runHook postInstall
  '';

  meta = {
    description = "Free coding agent from Codebuff";
    homepage = "https://freebuff.com";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
    mainProgram = "freebuff";
  };
}
