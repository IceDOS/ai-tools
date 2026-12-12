{ pkgs }:

let
  inherit (pkgs) lib;

  # Pin refreshed by ./update.sh.
  source = lib.importJSON ./source.json;
in
pkgs.python3Packages.buildPythonApplication {
  pname = "mcp-youtube-transcript";
  inherit (source) version;

  pyproject = true;
  src = pkgs.fetchFromGitHub {
    owner = "jkawamoto";
    repo = "mcp-youtube-transcript";
    inherit (source) rev hash;
  };

  build-system = [ pkgs.python3Packages.hatchling ];

  dependencies = with pkgs.python3Packages; [
    humanize
    mcp
    pydantic
    requests
    rich-click
    youtube-transcript-api
    yt-dlp
  ];

  pythonImportsCheck = [ "mcp_youtube_transcript" ];

  # Upstream's tests record HTTP traffic; nothing to run offline.
  doCheck = false;

  meta = {
    description = "MCP server retrieving transcripts of YouTube videos";
    homepage = "https://github.com/jkawamoto/mcp-youtube-transcript";
    license = lib.licenses.mit;
    mainProgram = "mcp-youtube-transcript";
  };
}
