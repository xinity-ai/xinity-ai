{
  description = "A NixOS service for the xinity-ai-daemon";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs?ref=nixos-unstable";
    flake-parts.url = "github:hercules-ci/flake-parts";
    flake-parts.inputs.nixpkgs-lib.follows = "nixpkgs";
  };

  outputs = inputs@{ self, flake-parts, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      systems = [ "x86_64-linux" "aarch64-linux" ];
      imports = [ ./nix ];
      perSystem = { pkgs, self', ... }: {
        devShells.default = pkgs.mkShell {
          packages = [ pkgs.bun ];
        };
      };
    };
}
