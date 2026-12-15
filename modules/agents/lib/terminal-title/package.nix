# agent-title: titles an agent session through pi's opencode-free; prompt on stdin, title on stdout.
# pi and the extensions pin pi-agent's wrapper and bundled files; left null, pi and opencode-free are found at runtime.
{
  lib,
  makeWrapper,
  python3,
  stdenvNoCC,
  pi ? null,
  opencodeFreeExtension ? null,
  rateLimitHookExtension ? null,
}:
stdenvNoCC.mkDerivation {
  pname = "agent-title";
  version = "0.3.0";
  dontUnpack = true;
  nativeBuildInputs = [ makeWrapper ];

  installPhase = ''
    install -Dm644 ${./agent_title.py} $out/lib/agent-title/agent_title.py
    ${lib.optionalString (pi != null) ''
      substituteInPlace $out/lib/agent-title/agent_title.py --replace-fail '@piBin@' '${pi}/bin/pi'
    ''}
    ${lib.optionalString (opencodeFreeExtension != null) ''
      substituteInPlace $out/lib/agent-title/agent_title.py \
        --replace-fail '@opencodeFreeExtension@' '${opencodeFreeExtension}'
    ''}
    ${lib.optionalString (rateLimitHookExtension != null) ''
      substituteInPlace $out/lib/agent-title/agent_title.py \
        --replace-fail '@rateLimitHookExtension@' '${rateLimitHookExtension}'
    ''}
    makeWrapper ${python3}/bin/python3 $out/bin/agent-title \
      --add-flags $out/lib/agent-title/agent_title.py
  '';

  meta.mainProgram = "agent-title";
}
