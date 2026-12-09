{ moduleWithSystem, ... }: {
  flake.nixosModules.infoserver = moduleWithSystem ({ self' }: { config, lib, pkgs, ... }:
    let
      cfg = config.services.xinity-infoserver;
      unprivileged = import ./lib/unprivileged-service.nix { inherit lib pkgs; };

      removed = path: message:
        lib.mkRemovedOptionModule
          ([ "services" "xinity-infoserver" ] ++ path)
          message;
    in {
      imports = [
        (removed [ "image" ]
          "The infoserver now runs as a native systemd service backed by `services.xinity-infoserver.package`, not an OCI container. Remove this option from your configuration.")
        (removed [ "extraOptions" ]
          "OCI container runtime arguments don't apply to the systemd service the infoserver now runs as. Remove this option from your configuration.")
        (removed [ "modelInfoFile" ]
          "The infoserver no longer accepts a single YAML file. Use `services.xinity-infoserver.modelInfoDir` to point at a directory of model YAML files instead.")
      ];

      options.services.xinity-infoserver = {
        enable = lib.mkEnableOption "the xinity-infoserver, a lightweight service that reads a YAML model definition file and serves model metadata (pricing, capabilities, routing) to the gateway and dashboard";

        package = lib.mkOption {
          type = lib.types.package;
          default = self'.packages.xinity-infoserver;
          description = "The xinity-infoserver package to use. Defaults to the prebuilt release binary for the current platform.";
        };

        port = lib.mkOption {
          type = lib.types.port;
          default = 8090;
          description = "HTTP port the infoserver listens on.";
        };

        modelInfoDir = lib.mkOption {
          type = lib.types.path;
          default = self'.packages.xinity-models;
          defaultText = lib.literalExpression "pkgs.xinity-models";
          description = ''
            Directory of model YAML files in the current format.

            Defaults to the catalog packaged from this flake, so the pinned revision
            decides which models exist. Point it at your own directory to serve a
            different set, or at a symlinkJoin of both to extend the packaged one.
          '';
        };

        modelLegacyDir = lib.mkOption {
          type = lib.types.nullOr lib.types.path;
          default = null;
          description = ''
            Path to a directory of model YAML files in the deprecated v1 format.
            Those entries are served only on the v1 endpoints, which exist so
            deployments predating the current format keep resolving their stored
            specifiers. Both the option and the v1 endpoints are removed before 1.0.0, so
            migrate the entries to `modelInfoDir` before then.

            Left null, the v1 endpoints answer 410 instead of an empty catalog.
          '';
        };

        refreshIntervalMs = lib.mkOption {
          type = lib.types.int;
          default = 300000;
          description = "Interval in milliseconds between automatic refreshes. On each cycle the infoserver re-reads the model YAML file from disk and re-fetches any remote include URLs, picking up changes without a restart.";
        };

        maxIncludeDepth = lib.mkOption {
          type = lib.types.int;
          default = 10;
          description = "Maximum recursion depth when resolving remote include URLs in the model YAML. Prevents infinite loops if included files reference each other. Increase only if you have a deeply nested include hierarchy.";
        };

        logLevel = lib.mkOption {
          type = lib.types.enum [ "fatal" "error" "warn" "info" "debug" "trace" ];
          default = "debug";
          description = "Pino log level. Controls the verbosity of structured JSON logs emitted by the infoserver.";
        };

        logDir = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Directory for persistent log files. When set, the infoserver writes structured JSON logs to this directory in addition to stdout/journald.";
        };

        metricsAuthFile = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Path to a file containing the METRICS_AUTH credentials that unlock the /health detail view. Loaded via systemd's LoadCredential mechanism.";
        };

        environmentFiles = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = ''
            systemd EnvironmentFile paths loaded at service start.
            This is the RECOMMENDED and SECURE way to provide credentials.
            Secrets in environment files are not exposed in the Nix store.
          '';
        };

        extraEnvironment = lib.mkOption {
          type = lib.types.attrsOf lib.types.str;
          default = { };
          description = "Additional environment variables to pass to the service.";
        };
      };

      config = lib.mkIf cfg.enable {
        users = unprivileged.users "xinity-infoserver";

        systemd.services.xinity-infoserver = {
          description = "Xinity Infoserver";
          wantedBy = [ "multi-user.target" ];
          after = [ "network-online.target" ];
          wants = [ "network-online.target" ];
          environment = {
            PORT = toString cfg.port;
            REFRESH_INTERVAL_MS = toString cfg.refreshIntervalMs;
            MAX_INCLUDE_DEPTH = toString cfg.maxIncludeDepth;
            LOG_LEVEL = cfg.logLevel;
            MODEL_INFO_DIR = cfg.modelInfoDir;
          }
          // lib.optionalAttrs (cfg.logDir != null) {
            LOG_DIR = cfg.logDir;
          }
          // lib.optionalAttrs (cfg.modelLegacyDir != null) {
            MODEL_LEGACY_DIR = cfg.modelLegacyDir;
          }
          // lib.optionalAttrs (cfg.metricsAuthFile != null) {
            METRICS_AUTH_FILE = "%d/metrics-auth";
          }
          // cfg.extraEnvironment;
          serviceConfig = {
            EnvironmentFile = cfg.environmentFiles;
            ExecStart = "${cfg.package}/bin/xinity-infoserver";
            Restart = "always";
            RestartSec = 5;
            RestartSteps = 10;
            RestartMaxDelaySec = 300;
          } // unprivileged.serviceConfig { user = "xinity-infoserver"; inherit (cfg) port logDir; }
          // lib.optionalAttrs (cfg.metricsAuthFile != null) {
            LoadCredential = [ "metrics-auth:${cfg.metricsAuthFile}" ];
          };
        };
      };
    });
}
