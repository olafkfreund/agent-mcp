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
          npmDepsHash = "sha256-rXfioJXTFA05xn1u6KwyRg7KTcM2EyRyrQVoalkCDvQ=";
          meta = {
            license = pkgs.lib.licenses.mit;
            mainProgram = "agent-mcp";
          };
        };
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
