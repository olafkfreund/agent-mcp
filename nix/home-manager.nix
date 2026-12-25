self:
{ config, lib, pkgs, ... }:
let
  cfg = config.programs.agent-mcp;
  json = pkgs.formats.json { };
  skillDirectories = {
    claude = ".claude/skills";
    codex = ".codex/skills";
    agy = ".gemini/config/skills";
  };
  # The build fails when agent-mcp itself refuses the settings. Its output is discarded.
  configFile = pkgs.runCommand "agent-mcp-config.json" { } ''
    export HOME=$TMPDIR XDG_CONFIG_HOME=$TMPDIR/config XDG_STATE_HOME=$TMPDIR/state
    unset AGENT_MCP_CONFIG
    install -D ${json.generate "agent-mcp-settings.json" cfg.settings} $XDG_CONFIG_HOME/agent-mcp/config.json
    ${lib.getExe cfg.package} config show >/dev/null
    cp $XDG_CONFIG_HOME/agent-mcp/config.json $out
  '';
in
{
  options.programs.agent-mcp = {
    enable = lib.mkEnableOption "agent-mcp";
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      defaultText = lib.literalExpression "agent-mcp.packages.\${system}.default";
      description = "The agent-mcp package.";
    };
    settings = lib.mkOption {
      type = json.type;
      default = { };
      description = "Written to `~/.config/agent-mcp/config.json`. It is stored in the Nix store, which every user of the host can read.";
    };
    skills = lib.mkOption {
      type = lib.types.listOf (lib.types.enum (lib.attrNames skillDirectories));
      default = [ ];
      description = "Clients to link the package's skills for. Clients are still registered with `agent-mcp install`.";
    };
  };

  config = lib.mkIf cfg.enable {
    home.packages = [ cfg.package ];
    xdg.configFile = lib.mkIf (cfg.settings != { }) { "agent-mcp/config.json".source = configFile; };
    home.file = lib.listToAttrs (lib.concatMap
      (client: map
        (name: lib.nameValuePair "${skillDirectories.${client}}/${name}" {
          source = "${cfg.package}/lib/node_modules/@olafkfreund/agent-mcp/skills/${name}";
        })
        (lib.attrNames (builtins.readDir ../skills)))
      cfg.skills);
  };
}
