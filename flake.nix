{
  description = "agent-mcp: an MCP server for cross-agent subagents";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      eachSystem =
        f:
        nixpkgs.lib.genAttrs [
          "x86_64-linux"
          "aarch64-linux"
          "x86_64-darwin"
          "aarch64-darwin"
        ] (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = eachSystem (pkgs: {
        default = pkgs.buildNpmPackage {
          pname = "agent-mcp";
          version = (pkgs.lib.importJSON ./package.json).version;
          src = self;
          nodejs = pkgs.nodejs_24;
          npmDepsHash = "sha256-q3qjQZzIUTOS8I/neSiRSsIZYNafvnofeOA2YmNtb6Y=";
          meta = {
            license = pkgs.lib.licenses.mit;
            mainProgram = "agent-mcp";
          };
        };
      });

      homeManagerModules.default = import ./nix/home-manager.nix self;

      # Home Manager is not an input: the module is evaluated against stubs of the options it sets.
      checks = eachSystem (pkgs:
        let
          inherit (pkgs) lib;
          stubs.options = {
            home.packages = lib.mkOption { type = lib.types.listOf lib.types.package; default = [ ]; };
            home.file = lib.mkOption { type = lib.types.attrsOf lib.types.attrs; default = { }; };
            xdg.configFile = lib.mkOption { type = lib.types.attrsOf lib.types.attrs; default = { }; };
          };
          home = settings: skills: (lib.evalModules {
            modules = [
              stubs
              self.homeManagerModules.default
              { _module.args = { inherit pkgs; }; programs.agent-mcp = { enable = true; inherit settings skills; }; }
            ];
          }).config;
          configFile = settings: (home settings [ ]).xdg.configFile."agent-mcp/config.json".source;
          valid = home { policy.max_concurrent_runs = 2; } [ "claude" "codex" "agy" ];
          links = lib.mapAttrsToList (name: file: "${name} ${file.source}") valid.home.file;
        in
        {
          home-module =
            assert (home { } [ ]).xdg.configFile == { } && (home { } [ ]).home.file == { };
            assert builtins.length valid.home.packages == 1;
            pkgs.runCommand "agent-mcp-home-module" {
              refused = pkgs.testers.testBuildFailure (configFile { no_such_key = true; });
            } ''
              grep -q max_concurrent_runs ${valid.xdg.configFile."agent-mcp/config.json".source}
              grep -q 'config file is invalid' $refused/testBuildFailure.log
              printf '%s\n' ${lib.escapeShellArgs links} > links
              for directory in .claude/skills .codex/skills .gemini/config/skills; do
                grep -q "^$directory/agent-mcp-delegate " links
              done
              while read -r name source; do
                test -f "$source/SKILL.md"
              done < links
              cp links $out
            '';
        });

      apps = eachSystem (pkgs: {
        default = {
          type = "app";
          program = pkgs.lib.getExe self.packages.${pkgs.stdenv.hostPlatform.system}.default;
          meta.description = "Run agent-mcp";
        };
      });

      devShells = eachSystem (pkgs: {
        default = pkgs.mkShell { packages = [ pkgs.nodejs_24 ]; };
      });
    };
}
