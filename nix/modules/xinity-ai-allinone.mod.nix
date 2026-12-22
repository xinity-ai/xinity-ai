{ self, ... }: {

  # ── Caddy Reverse Proxy Module ────────────────────────────────────────
  flake.nixosModules.caddy = { config, options, lib, ... }:
    let
      cfg = config.services.xinity-ai-caddy;

      dashboardTarget =
        if cfg.dashboardOrigin != null then cfg.dashboardOrigin
        else "localhost:${toString config.services.xinity-ai-dashboard.port}";

      gatewayTarget =
        if cfg.gatewayOrigin != null then cfg.gatewayOrigin
        else "localhost:${toString config.services.xinity-ai-gateway.port}";

      infoserverTarget =
        if cfg.infoserverOrigin != null then cfg.infoserverOrigin
        else "localhost:${toString config.services.xinity-infoserver.port}";

      tetherTarget =
        if cfg.tetherOrigin != null then cfg.tetherOrigin
        else "localhost:${toString config.services.xinity-tether.port}";

      # HSTS stays off the operator's other subdomains, so no includeSubDomains or preload.
      commonHeaders = [
        ''Strict-Transport-Security "max-age=31536000"''
        ''X-Content-Type-Options "nosniff"''
      ];
      dashboardHeaders = commonHeaders ++ [
        ''X-Frame-Options "SAMEORIGIN"''
        ''Referrer-Policy "strict-origin-when-cross-origin"''
      ];
      headerBlock = headers: ''
        header {
          ${lib.concatStringsSep "\n  " headers}
        }
      '';

      vhostWith = preamble: subdomain: target: headers: lib.optionalAttrs (subdomain != null) {
        "${subdomain}.${cfg.domain}".extraConfig = lib.mkDefault ''
          ${preamble}reverse_proxy ${target}
          ${headerBlock headers}
        '';
      };
      vhost = vhostWith "";
      # /metrics is public wherever METRICS_AUTH is unset, so it is scraped over the internal network instead.
      scrapedVhost = vhostWith ''
        @metrics path /metrics
        respond @metrics 403
      '';

      # /health reports database reachability and /metrics belongs to the scrape path.
      tetherVhost = lib.optionalAttrs (cfg.tetherSubdomain != null) {
        "${cfg.tetherSubdomain}.${cfg.domain}".extraConfig = lib.mkDefault ''
          @daemon path /api/*
          handle @daemon {
            reverse_proxy ${tetherTarget}
          }
          handle {
            respond 404
          }
          ${headerBlock commonHeaders}
        '';
      };

      ownTlsConflicts = lib.filter
        (s: s.subdomain != null && s.origin == null && (config.services.${s.service}.tlsCertFile or null) != null)
        [
          { name = "dashboard"; service = "xinity-ai-dashboard"; subdomain = cfg.dashboardSubdomain; origin = cfg.dashboardOrigin; }
          { name = "gateway"; service = "xinity-ai-gateway"; subdomain = cfg.gatewaySubdomain; origin = cfg.gatewayOrigin; }
          { name = "tether"; service = "xinity-tether"; subdomain = cfg.tetherSubdomain; origin = cfg.tetherOrigin; }
        ];
    in {
      options.services.xinity-ai-caddy = {
        enable = lib.mkEnableOption "a Caddy reverse proxy that terminates TLS via ACME/Let's Encrypt and routes traffic to the xinity-ai dashboard, gateway, infoserver, and tether by subdomain";

        domain = lib.mkOption {
          type = lib.types.str;
          description = "Base domain for the xinity-ai deployment (e.g. example.com). Each service gets a subdomain: dashboard.example.com, api.example.com, etc.";
        };

        acmeEmail = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Email address registered with ACME/Let's Encrypt for certificate expiry notifications and account recovery. When null, no email is registered and expiry warnings are lost.";
        };

        dashboardSubdomain = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = "dashboard";
          description = "Subdomain prefix for the dashboard (e.g. dashboard.example.com). Set to null to leave the dashboard unrouted.";
        };

        gatewaySubdomain = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = "api";
          description = "Subdomain prefix for the gateway (e.g. api.example.com). Set to null to leave the gateway unrouted.";
        };

        infoserverSubdomain = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = "models";
          description = "Subdomain prefix for the infoserver (e.g. models.example.com). Set to null to leave the infoserver unrouted, which is what you want when consuming a remote infoserver.";
        };

        grafanaSubdomain = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = "grafana";
          description = "Subdomain prefix for Grafana (e.g. grafana.example.com). Set to null to leave Grafana unrouted.";
        };

        tetherSubdomain = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default =
            if (config.services.xinity-tether.enable or false)
              && (config.services.xinity-tether.tlsCertFile or null) == null
            then "tether" else null;
          defaultText = lib.literalMD ''"tether" when the tether runs on this host without its own certificate, otherwise null'';
          description = "Subdomain prefix for the tether (e.g. tether.example.com). Only its /api endpoints are routed. Set to null to leave the tether unrouted.";
        };

        dashboardOrigin = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            Upstream origin for the dashboard (e.g. "http://10.0.0.5:5121" or "localhost:5121").
            If null, defaults to localhost:<port> using the resolved xinity-ai-dashboard module config.
          '';
        };

        gatewayOrigin = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            Upstream origin for the gateway (e.g. "http://10.0.0.5:4121" or "localhost:4121").
            If null, defaults to localhost:<port> using the resolved xinity-ai-gateway module config.
          '';
        };

        infoserverOrigin = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            Upstream origin for the infoserver (e.g. "http://10.0.0.5:8090" or "localhost:8090").
            If null, defaults to localhost:<port> using the resolved xinity-infoserver module config.
          '';
        };

        grafanaOrigin = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            Upstream origin for grafana (e.g. "http://10.0.0.5:6121" or "localhost:6121").
            If null, no grafana virtualHost is created.
          '';
        };

        tetherOrigin = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            Upstream origin for the tether (e.g. "http://10.0.0.5:4020" or "localhost:4020").
            If null, defaults to localhost:<port> using the resolved xinity-tether module config.
          '';
        };
      };

      config = lib.mkIf cfg.enable (lib.mkMerge [{
        assertions = map (s: {
          assertion = false;
          message = ''
            services.${s.service}.tlsCertFile makes the ${s.name} serve its own TLS, but
            services.xinity-ai-caddy routes ${s.subdomain}.${cfg.domain} to it over plain HTTP.
            Drop the certificate to serve the ${s.name} through Caddy, or set
            services.xinity-ai-caddy.${s.name}Subdomain = null to reach it on its own port.
          '';
        }) ownTlsConflicts;

        services.caddy = {
          enable = lib.mkDefault true;
          globalConfig = lib.mkIf (cfg.acmeEmail != null) (lib.mkDefault ''
            email ${cfg.acmeEmail}
          '');
          virtualHosts =
            vhost cfg.dashboardSubdomain dashboardTarget dashboardHeaders
            // scrapedVhost cfg.gatewaySubdomain gatewayTarget commonHeaders
            // scrapedVhost cfg.infoserverSubdomain infoserverTarget commonHeaders
            // tetherVhost
            // lib.optionalAttrs (cfg.grafanaOrigin != null)
              (vhost cfg.grafanaSubdomain cfg.grafanaOrigin commonHeaders);
        };

        networking.firewall.allowedTCPPorts = [ 80 443 ];
      }

      # Guarded on `options` because this module can be imported without the service modules.
      (lib.optionalAttrs (options.services ? xinity-ai-dashboard) {
        services.xinity-ai-dashboard = lib.mkIf (cfg.dashboardSubdomain != null && cfg.dashboardOrigin == null) {
          origin = lib.mkDefault "https://${cfg.dashboardSubdomain}.${cfg.domain}";
          reverseProxy.ipHeader = lib.mkDefault "x-forwarded-for";
          reverseProxy.xffDepth = lib.mkDefault 1;
        };
      })

      (lib.optionalAttrs (options.services ? xinity-ai-monitoring) {
        services.xinity-ai-monitoring.grafana.domain =
          lib.mkIf (cfg.grafanaSubdomain != null && cfg.grafanaOrigin != null)
            (lib.mkDefault "${cfg.grafanaSubdomain}.${cfg.domain}");
      })
    ]);
    };

  # ── SearXNG Search Engine Module ────────────────────────────────────
  flake.nixosModules.searxng = { config, lib, ... }:
    let
      cfg = config.services.xinity-ai-searxng;
    in {
      options.services.xinity-ai-searxng = {
        enable = lib.mkEnableOption "a bundled SearXNG metasearch engine instance that the gateway uses for web-search-augmented generation";

        port = lib.mkOption {
          type = lib.types.port;
          default = 8888;
          description = "HTTP port SearXNG listens on. The gateway connects to this port to perform web searches.";
        };

        host = lib.mkOption {
          type = lib.types.str;
          default = "127.0.0.1";
          description = "Address SearXNG binds to. Use 127.0.0.1 to restrict access to localhost (recommended when behind the gateway), or 0.0.0.0 to allow external access.";
        };

        secretKey = lib.mkOption {
          type = lib.types.str;
          default = "xinity-searxng-default-key";
          description = ''
            SearXNG secret key.
            WARNING: The default value is NOT SECURE. Override via environmentFile for production.
            Setting this directly exposes the secret in the Nix store.
          '';
        };

        environmentFile = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            Environment file for SearXNG secrets (SEARXNG_SECRET).
            This is the RECOMMENDED and SECURE way to provide the secret key.
            Secrets in environment files are not exposed in the Nix store.
          '';
        };

        extraSettings = lib.mkOption {
          type = lib.types.attrs;
          default = { };
          description = "Additional SearXNG settings deep-merged into the generated configuration. Use this to enable/disable search engines, configure rate limiting, or adjust result formatting.";
        };
      };

      config = lib.mkIf cfg.enable {
        services.searx = {
          enable = lib.mkDefault true;
          settings = lib.mkDefault (lib.recursiveUpdate {
            server = {
              port = cfg.port;
              bind_address = cfg.host;
              secret_key = cfg.secretKey;
              limiter = false;
            };
            search.formats = [ "html" "json" ];
          } cfg.extraSettings);
          environmentFile = lib.mkDefault cfg.environmentFile;
        };
      };
    };

  # ── Managed Credentials Module ────────────────────────────────────────
  # Credentials a deployment should not have to write out by hand.
  flake.nixosModules.secrets = { config, lib, pkgs, ... }:
    let
      cfg = config.services.xinity-ai-secrets;

      # Composed values are rewritten on every start so they cannot drift from their parts.
      # Created ones have to survive a reboot, or Grafana loses what it encrypted.
      derivedDir = "/run/xinity";
      generatedDir = "/var/lib/xinity";

      # A given password file arrives as a credential. A created one is read in place, since it is
      # written by the same run and so does not exist yet when the credentials are loaded.
      redisPasswordSource =
        if cfg.redisUrl.passwordFile != null then "$CREDENTIALS_DIRECTORY/redis-password"
        else if cfg.redisPassword.enable then cfg.paths.redisPassword
        else null;
      redisAuthed = cfg.redisUrl.enable && redisPasswordSource != null;

      # A switched-off branch of the script still has to evaluate, so values that only
      # exist when their branch is on are read through this rather than directly.
      whenOn = enabled: value: lib.optionalString enabled value;

      onboarding = cfg.daemonOnboarding;
      unknown = "unknown on this host";

      # Secrets enter the template as placeholders the unit fills in, so the copy in the Nix
      # store holds none of them.
      onboardingValues = map (v: v // { known = v.value != null; }) ([
        { name = "TETHER_URL"; secret = false; nixOption = "tetherUrl"; value = onboarding.tetherUrl; }
        { name = "INFOSERVER_URL"; secret = false; nixOption = "infoserverUrl"; value = onboarding.infoserverUrl; }
      ] ++ map (s: s // { secret = true; value = if s.file != null then "@${s.name}@" else null; }) [
        { name = "TETHER_SECRET"; file = onboarding.tetherSecretFile; }
        { name = "XINITY_SECRET_KEY"; file = onboarding.secretKeyFile; }
        { name = "METRICS_AUTH"; file = onboarding.metricsAuthFile; }
      ]);

      onboardingTemplate = pkgs.writeText "daemon-onboarding.md" ''
        # Onboarding an inference node

        Written by xinity-secrets.service on ${config.networking.hostName} at every start.
        It holds deployment secrets, so keep it root-only.

        | Variable | Kind | Value |
        |---|---|---|
        ${lib.concatMapStringsSep "\n" (v:
          "| `${v.name}` | ${if v.secret then "secret" else "config"} | ${if v.known then "`${v.value}`" else unknown} |"
        ) onboardingValues}

        ## Environment file

        For Docker Compose (`env_file`), a systemd `EnvironmentFile`, or anything else that
        reads `KEY=value` lines:

        ```
        ${lib.concatMapStringsSep "\n" (v:
          if v.known then "${v.name}=${v.value}" else "# ${v.name}= (${unknown})"
        ) onboardingValues}
        ```

        ## NixOS

        ```nix
        services.xinity-ai-daemon = {
          enable = true;
        ${lib.concatMapStringsSep "\n" (v:
          "  ${lib.optionalString (!v.known) "# "}${v.nixOption} = \"${if v.known then v.value else unknown}\";"
        ) (lib.filter (v: !v.secret) onboardingValues)}
          # A file holding the secret lines of the environment file above
          environmentFiles = [ "/run/secrets/xinity-daemon" ];
        };
        ```

        ## xinity CLI

        Run `xinity up daemon --target-host <node>` and give it the values from the table
        when asked. `xinity configure daemon --target-host <node>` changes them later.
      '';
    in {
      options.services.xinity-ai-secrets = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = cfg.dbConnectionUrl.enable || cfg.redisUrl.enable || cfg.redisPassword.enable
            || cfg.metricsAuth.enable || cfg.grafanaSecretKey.enable
            || cfg.tetherSecret.enable || cfg.betterAuthSecret.enable
            || cfg.secretKey.enable || cfg.daemonOnboarding.enable;
          defaultText = lib.literalMD "true when any of the values below is enabled";
          description = "Run the unit that composes and creates the credentials below. Follows whether any of them is enabled, so it is not normally set by hand.";
        };

        dbConnectionUrl = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Compose the PostgreSQL connection URL from the settings below.";
          };
          user = lib.mkOption { type = lib.types.str; description = "PostgreSQL role the URL authenticates as."; };
          name = lib.mkOption { type = lib.types.str; description = "Database the URL points at."; };
          port = lib.mkOption { type = lib.types.port; default = 5432; description = "Port the URL points at."; };
          passwordFile = lib.mkOption { type = lib.types.str; description = "File holding the role's password. Percent-encoded into the URL, so it may contain anything."; };
        };

        redisUrl = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Compose the Redis URL from the settings below.";
          };
          port = lib.mkOption { type = lib.types.port; default = 6379; description = "Port the URL points at."; };
          passwordFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "File holding the Redis password. Null composes the URL with the created password when redisPassword is on, and without credentials otherwise.";
          };
        };

        metricsAuth = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Compose the METRICS_AUTH pair, so the scrape username and password cannot disagree with what Prometheus sends.";
          };
          username = lib.mkOption { type = lib.types.str; description = "Username Prometheus scrapes as."; };
          passwordFile = lib.mkOption { type = lib.types.str; description = "File holding that username's password."; };
        };

        grafanaSecretKey.enable = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = "Create Grafana's secret_key once and keep it. It has no upstream to be composed from and only has to stay the same, because replacing it makes everything Grafana encrypted with it unreadable.";
        };

        redisPassword.enable = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Create the password of the local Redis once and keep it. Without one, any process
            on the host can write the gateway's cache, including the entries it authenticates
            API keys from. The composed Redis URL carries it unless redisUrl.passwordFile is set.
          '';
        };

        tetherSecret.enable = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Create the secret daemons authenticate to the tether with, once, and keep it.

            There is one per deployment, so this is only right on the host running the
            tether. Every node elsewhere needs that same value: read the created file to
            hand it out, or supply secrets.tetherSecretFile so it is declarative on all of
            them.
          '';
        };

        betterAuthSecret.enable = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Create the Better Auth signing secret once and keep it. Replacing it logs every
            dashboard user out.

            It belongs to the deployment rather than the host, so a second dashboard needs
            the same value. Before adding one, move the created file's value into your
            secrets manager and point secrets.betterAuthSecretFile at it.
          '';
        };

        secretKey.enable = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Create the key that encrypts dashboard-managed secrets at rest, once, and keep it.
            Replacing it makes every secret already stored in the dashboard unreadable.

            It belongs to the deployment rather than the host, and every host that sets or
            reads one of those secrets needs the same value. Before adding a second one, move
            the created file's value into your secrets manager and point
            secrets.secretKeyFile at it.
          '';
        };

        daemonOnboarding = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Write the values a new inference node needs to reach this tether to paths.daemonOnboarding, readable by root only.";
          };
          tetherUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "TETHER_URL as machines other than this one reach the tether. Null when none can.";
          };
          infoserverUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "INFOSERVER_URL as machines other than this one reach the infoserver. Null when none can.";
          };
          tetherSecretFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "File holding TETHER_SECRET. Null when this host has it only through an environment file.";
          };
          secretKeyFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "File holding XINITY_SECRET_KEY. Null when this host has it only through an environment file, or not at all.";
          };
          metricsAuthFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "File holding the METRICS_AUTH pair. Null when this host has none.";
          };
        };

        consumers = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          example = [ "xinity-ai-gateway" "grafana" ];
          description = "Units that must not start before these credentials exist. Each requires the composing unit and is ordered after it, so failing to produce a credential stops the consumer rather than starting it against a stale file. Naming a service that is not enabled would define an empty unit for it, so list only the ones that run.";
        };

        paths = {
          dbConnectionUrl = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${derivedDir}/db-connection-url";
            description = "Where the composed PostgreSQL URL is written.";
          };
          redisUrl = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${derivedDir}/redis-url";
            description = "Where the composed Redis URL is written.";
          };
          metricsAuth = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${derivedDir}/metrics-auth";
            description = "Where the composed metrics auth pair is written.";
          };
          grafanaSecretKey = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${generatedDir}/grafana-secret-key";
            description = "Where the created Grafana secret_key is kept.";
          };
          redisPassword = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${generatedDir}/redis-password";
            description = "Where the created Redis password is kept.";
          };
          tetherSecret = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${generatedDir}/tether-secret";
            description = "Where the created tether secret is kept.";
          };
          betterAuthSecret = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${generatedDir}/better-auth-secret";
            description = "Where the created Better Auth secret is kept.";
          };
          secretKey = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${generatedDir}/secret-key";
            description = "Where the created dashboard-managed-secret encryption key is kept.";
          };
          daemonOnboarding = lib.mkOption {
            type = lib.types.str;
            readOnly = true;
            default = "${derivedDir}/daemon-onboarding.md";
            description = "Where the inference node onboarding values are written.";
          };
        };
      };

      config = lib.mkIf cfg.enable {
        systemd.services = lib.genAttrs cfg.consumers (_: {
          requires = [ "xinity-secrets.service" ];
          after = [ "xinity-secrets.service" ];
        }) // {
          xinity-secrets = {
            description = "Compose and create the managed xinity-ai credentials";
          serviceConfig = {
            Type = "oneshot";
            RemainAfterExit = true;
            RuntimeDirectory = "xinity";
            RuntimeDirectoryMode = "0700";
            StateDirectory = "xinity";
            # Traversable but not listable, so Grafana can open a path it is told about
            # while the files stay readable only by their own consumer.
            StateDirectoryMode = "0711";
            LoadCredential =
              lib.optional cfg.dbConnectionUrl.enable
                "pg-password:${cfg.dbConnectionUrl.passwordFile}"
              ++ lib.optional (cfg.redisUrl.enable && cfg.redisUrl.passwordFile != null)
                "redis-password:${cfg.redisUrl.passwordFile}"
              ++ lib.optional cfg.metricsAuth.enable
                "metrics-password:${cfg.metricsAuth.passwordFile}";
          };
          script = ''
            set -euo pipefail
            umask 077

            # A password out of a secrets manager can hold anything, so it is encoded
            # before going into a URL. The Compose setup instead generates URL-safe ones.
            # Read through stdin, since an argument is visible to every user in the process list.
            encode() { ${pkgs.jq}/bin/jq -Rrs 'sub("\n+$"; "")|@uri' < "$1"; }

            if ${lib.boolToString cfg.dbConnectionUrl.enable}; then
              printf 'postgresql://%s:%s@127.0.0.1:%d/%s' \
                '${whenOn cfg.dbConnectionUrl.enable cfg.dbConnectionUrl.user}' \
                "$(encode "$CREDENTIALS_DIRECTORY/pg-password")" \
                ${toString cfg.dbConnectionUrl.port} \
                '${whenOn cfg.dbConnectionUrl.enable cfg.dbConnectionUrl.name}' \
                > ${cfg.paths.dbConnectionUrl}
            fi

            # Before the Redis URL, which is composed from it.
            if ${lib.boolToString cfg.redisPassword.enable}; then
              if [ ! -s ${cfg.paths.redisPassword} ]; then
                printf '%s' "$(${pkgs.openssl}/bin/openssl rand -hex 32)" \
                  > ${cfg.paths.redisPassword}
              fi
              chmod 0400 ${cfg.paths.redisPassword}
            fi

            if ${lib.boolToString redisAuthed}; then
              printf 'redis://:%s@127.0.0.1:%d' \
                "$(encode "${whenOn redisAuthed redisPasswordSource}")" \
                ${toString cfg.redisUrl.port} \
                > ${cfg.paths.redisUrl}
            elif ${lib.boolToString cfg.redisUrl.enable}; then
              printf 'redis://127.0.0.1:%d' ${toString cfg.redisUrl.port} \
                > ${cfg.paths.redisUrl}
            fi

            if ${lib.boolToString cfg.metricsAuth.enable}; then
              printf '%s:%s' '${whenOn cfg.metricsAuth.enable cfg.metricsAuth.username}' \
                "$(cat "$CREDENTIALS_DIRECTORY/metrics-password")" \
                > ${cfg.paths.metricsAuth}
            fi

            # No trailing newline, so the file holds exactly the secret for readers that
            # do not trim it themselves.
            if ${lib.boolToString cfg.grafanaSecretKey.enable}; then
              if [ ! -s ${cfg.paths.grafanaSecretKey} ]; then
                printf '%s' "$(${pkgs.openssl}/bin/openssl rand -hex 16)" \
                  > ${cfg.paths.grafanaSecretKey}
              fi
              chown grafana:grafana ${cfg.paths.grafanaSecretKey}
              chmod 0400 ${cfg.paths.grafanaSecretKey}
            fi

            if ${lib.boolToString cfg.betterAuthSecret.enable}; then
              if [ ! -s ${cfg.paths.betterAuthSecret} ]; then
                printf '%s' "$(${pkgs.openssl}/bin/openssl rand -base64 32)" \
                  > ${cfg.paths.betterAuthSecret}
              fi
              chmod 0400 ${cfg.paths.betterAuthSecret}
            fi

            if ${lib.boolToString cfg.tetherSecret.enable}; then
              if [ ! -s ${cfg.paths.tetherSecret} ]; then
                printf '%s' "$(${pkgs.openssl}/bin/openssl rand -hex 32)" \
                  > ${cfg.paths.tetherSecret}
              fi
              chmod 0400 ${cfg.paths.tetherSecret}
            fi

            # base64 of exactly 32 bytes: the AES-256 key itself, not a token of that length.
            if ${lib.boolToString cfg.secretKey.enable}; then
              if [ ! -s ${cfg.paths.secretKey} ]; then
                printf '%s' "$(${pkgs.openssl}/bin/openssl rand -base64 32)" \
                  > ${cfg.paths.secretKey}
              fi
              chmod 0400 ${cfg.paths.secretKey}
            fi
          '' + lib.optionalString onboarding.enable ''

            # Last, so every value it copies has already been written above.
            onboarding=$(cat ${onboardingTemplate})
            ${lib.concatMapStrings (v: ''
              value=$(cat ${v.file} 2>/dev/null) || value="unreadable on this host"
              onboarding=''${onboarding//@${v.name}@/"$value"}
            '') (lib.filter (v: v.secret && v.known) onboardingValues)}
            printf '%s\n' "$onboarding" > ${cfg.paths.daemonOnboarding}
            chmod 0400 ${cfg.paths.daemonOnboarding}
          '';
          };
        };
      };
    };

  # ── All-in-One Module ─────────────────────────────────────────────────
  flake.nixosModules.allinone = { config, lib, pkgs, ... }:
    let
      cfg = config.services.xinity-ai;
    in {
      imports = [
        self.nixosModules.database
        self.nixosModules.db-init
        self.nixosModules.gateway
        self.nixosModules.dashboard
        self.nixosModules.infoserver
        self.nixosModules.searxng
        self.nixosModules.tether
        self.nixosModules.daemon
        self.nixosModules.seaweedfs
        self.nixosModules.monitoring
        self.nixosModules.secrets
        self.nixosModules.caddy

        (lib.mkRemovedOptionModule
          [ "services" "xinity-ai" "containerUid" ]
          "The gateway and dashboard now run as native systemd services, not OCI containers. Remove this option from your configuration.")
        (lib.mkRemovedOptionModule
          [ "services" "xinity-ai" "useHostNetwork" ]
          "The services now run as native systemd processes that always use the host network. Remove this option from your configuration.")
        (lib.mkRemovedOptionModule
          [ "services" "xinity-ai" "infoserver" "modelInfoFile" ]
          "The infoserver no longer accepts a single YAML file. Use `services.xinity-ai.infoserver.modelInfoDir` to point at a directory of model YAML files instead.")
      ];

      options.services.xinity-ai = {
        enable = lib.mkEnableOption "the xinity-ai all-in-one deployment, which provisions and wires together all services (PostgreSQL, Redis, gateway, dashboard, infoserver, Caddy, and optionally SearXNG and SeaweedFS) on a single machine with sensible defaults";

        domain = lib.mkOption {
          type = lib.types.str;
          description = "Base domain for the deployment (e.g. example.com). Caddy provisions TLS certificates and routes traffic for each service's subdomain under this domain.";
        };

        acmeEmail = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Email address registered with ACME/Let's Encrypt for certificate expiry notifications. Forwarded to the Caddy module. Required unless caddy.enable is false.";
        };

        dashboardSubdomain = lib.mkOption {
          type = lib.types.str;
          default = "dashboard";
          description = "Subdomain for dashboard (results in dashboard.example.com).";
        };

        gatewaySubdomain = lib.mkOption {
          type = lib.types.str;
          default = "api";
          description = "Subdomain for gateway API (results in api.example.com).";
        };

        infoserverSubdomain = lib.mkOption {
          type = lib.types.str;
          default = "sysinfo";
          description = "Subdomain for infoserver (results in sysinfo.example.com).";
        };

        grafanaSubdomain = lib.mkOption {
          type = lib.types.str;
          default = "grafana";
          description = "Subdomain for Grafana (results in grafana.example.com). Only routed when monitoring and Grafana are enabled.";
        };

        tetherSubdomain = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = "tether";
          description = "Subdomain for the tether (results in tether.example.com). Only routed when the tether runs here without tether.tlsCertFile. Set to null to keep the tether off Caddy.";
        };

        database = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Provision the local PostgreSQL instance, with automatic schema migrations. Set to false to run against an external server, in which case you give every service its connection URL through secrets.dbConnectionUrlFile or environmentFiles and manage its schema yourself.";
          };
          name = lib.mkOption {
            type = lib.types.str;
            default = "xinity";
            description = "PostgreSQL database name.";
          };
          user = lib.mkOption {
            type = lib.types.str;
            default = "xinity";
            description = "PostgreSQL user.";
          };
          pgPasswordFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing PostgreSQL password for the database user.";
          };
        };

        listenMode = lib.mkOption {
          type = lib.types.str;
          default = "local";
          description = ''
            Controls how PostgreSQL and Redis bind. Forwarded to the database module.
            See services.xinity-ai-database.listenMode for details.
          '';
        };

        gateway = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Run the gateway on this machine.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 4121;
            description = "Port for the gateway service.";
          };
          backendTimeoutMs = lib.mkOption {
            type = lib.types.int;
            default = 300000;
            description = "Maximum time in milliseconds to wait for an inference backend to respond. Forwarded to the gateway module.";
          };
        };

        dashboard = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Run the admin dashboard on this machine.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 5121;
            description = "Port for the dashboard service.";
          };
          mcpEnabled = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Enable the /mcp Model Context Protocol endpoint.";
          };
          licenseKey = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "License key for unlocking paid features (Ed25519-signed token). WARNING: exposes the key in the Nix store. Prefer secrets.licenseKeyFile for production.";
          };
        };

        infoserver = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Run the bundled infoserver on this machine. Set to false to consume a remote one, and point services.xinity-ai.infoserverUrl at it.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 8090;
            description = "Port for the infoserver.";
          };
          modelInfoDir = lib.mkOption {
            type = lib.types.path;
            description = "Path to a directory of model YAML files on the host. Only needed when infoserver.enable is true.";
          };
        };

        infoserverUrl = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            URL of the infoserver the gateway, dashboard, and daemon should use
            (e.g. https://sysinfo.xinity.ai). When null, the bundled infoserver on loopback is
            used. Required when infoserver.enable is false.
          '';
        };

        tether = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Run the tether on this machine. Inference nodes connect to it to receive desired state.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 4020;
            description = "Port for the tether service.";
          };
          openFirewall = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Open the tether's port in the firewall, for inference nodes on other machines that connect to it directly rather than through tetherSubdomain.";
          };
          tlsCertFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to a file containing the PEM-encoded TLS certificate for the tether. Enables HTTPS on it.";
          };
          tlsKeyFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to a file containing the PEM-encoded TLS private key for the tether. Required with tether.tlsCertFile.";
          };
        };

        daemon = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = ''
              Run an inference daemon on this machine, tethered over loopback, so the
              all-in-one host serves models itself. Set to false for a control-plane-only
              deployment whose capacity comes entirely from separate inference nodes.
            '';
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 4044;
            description = "Port the local daemon's API listens on. The gateway connects to it to forward inference requests.";
          };
          ollama = {
            enable = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = ''
                Provision Ollama as the local daemon's inference driver and wire its endpoint
                automatically. Without a driver the daemon registers but can serve nothing.

                NixOS defaults Ollama to CPU inference; set services.ollama.package to
                pkgs.ollama-cuda or pkgs.ollama-rocm to use the GPU. Set this to false to
                supply a driver yourself through services.xinity-ai-daemon (vLLM, or an
                Ollama instance elsewhere).
              '';
            };
          };
        };

        caddy = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Run the bundled Caddy reverse proxy, which terminates TLS via ACME and routes each service by subdomain. Set to false to handle reverse proxying yourself, in which case no ports are opened for you and acmeEmail is not required.";
          };
        };

        redis = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Provision a local Redis and point the gateway at it. Off, the gateway keeps its cache in process unless secrets.redisUrlFile names an external Redis. Redis pays off once several gateways share one cache.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 6379;
            description = "Port for the Redis instance.";
          };
          redisPasswordFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing Redis password.";
          };
        };

        searxng = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Enable the bundled SearXNG metasearch engine. When enabled, the gateway automatically uses it for web-search-augmented generation.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 8888;
            description = "Port for the SearXNG instance.";
          };
        };

        seaweedfs = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Enable the bundled SeaweedFS instance for S3-compatible object storage. When enabled, the gateway and dashboard automatically use it for media uploads.";
          };
          s3Port = lib.mkOption {
            type = lib.types.port;
            default = 8333;
            description = "Port for the SeaweedFS S3 API.";
          };
          s3Config = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to an S3 configuration JSON file defining access keys and permissions for SeaweedFS. When null, anonymous S3 access is allowed.";
          };
          bucket = lib.mkOption {
            type = lib.types.str;
            default = "xinity-media";
            description = "Bucket media is stored in. Created on the bundled SeaweedFS and handed to the gateway and dashboard, so all three cannot disagree.";
          };
        };

        monitoring = {
          enable = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Enable the bundled monitoring stack (Prometheus), pre-wired to scrape the local gateway and dashboard. When enabled, the dashboard's PROMETHEUS_URL is set automatically so the Compute page shows live GPU metrics.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 9090;
            description = "Port for the Prometheus query API and web UI. Bound to localhost; the dashboard queries it over loopback.";
          };
          basicAuthUsername = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Username Prometheus authenticates as when scraping /metrics. Together with the password it forms a user:pass pair that MUST be present in METRICS_AUTH, or scrapes fail with 401 (add `prometheus:<password>` to METRICS_AUTH and set this to `prometheus`). Required when monitoring.enable is true.";
          };
          basicAuthPasswordFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to a file containing the scrape password for basicAuthUsername. Read at scrape time, so it never enters the Nix store. Recommended over basicAuthPassword.";
          };
          basicAuthPassword = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Scrape password for basicAuthUsername, inline. WARNING: exposes the secret in the Nix store; prefer basicAuthPasswordFile.";
          };
          grafana = {
            enable = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = "Provision Grafana alongside Prometheus, pre-wired with the local Prometheus datasource. On by default; set to false to run Prometheus alone.";
            };
            port = lib.mkOption {
              type = lib.types.port;
              default = 6121;
              description = "Port for the Grafana UI. Bound to localhost; Caddy serves it at grafana.<domain>.";
            };
            secretKeyFile = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Path to a file holding Grafana's secret_key, which encrypts datasource credentials in its database. Only worth setting once Grafana holds credentials worth encrypting. Forwarded to the monitoring module.";
            };
          };
          logs = {
            enable = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = "Collect the machine's systemd journal into a local Loki store and expose it as a Grafana datasource. Also points the dashboard's audit forwarder at that Loki instance. On by default; set to false to skip log collection.";
            };
          };
        };

        # --- Secret file options (recommended for production) ---
        # These use the _FILE env var pattern for secure secret injection.

        secrets = {
          derive = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = ''
              Provide the credentials below that this module can work out for itself, so
              the only one left to supply is the database password.

              Composed from values already declared here, and rewritten at every start under
              /run/xinity so they cannot drift:

              - `dbConnectionUrlFile`, from `database.user`, `database.name` and `database.pgPasswordFile`
              - `redisUrlFile`, from `redis.port` and `redis.redisPasswordFile`
              - `metricsAuthFile`, from `monitoring.basicAuthUsername` and `basicAuthPasswordFile`

              Created once and kept under /var/lib/xinity, having nothing to be composed from:

              - `redis.redisPasswordFile`, only where the local Redis is provisioned
              - `betterAuthSecretFile`
              - `tetherSecretFile`, only on the host running the tether
              - `monitoring.grafana.secretKeyFile`

              Setting any of them yourself, or providing the variable through
              `environmentFiles`, wins and stops that one being provided for you. What is
              left over, and has to come from you, is `database.pgPasswordFile` plus
              anything optional you want: the license key, S3 credentials and the mail URL.
            '';
          };

          dbConnectionUrlFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing DB connection URL. Applied to gateway and dashboard.";
          };
          redisUrlFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing Redis URL. Applied to gateway, which keeps its cache in process without one.";
          };
          betterAuthSecretFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing Better Auth secret. Applied to dashboard.";
          };
          mailUrlFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing SMTP mail URL. Applied to dashboard.";
          };
          tetherSecretFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing the tether shared secret. Applied to the tether and to the local daemon. Every additional inference node must be given the same secret as TETHER_SECRET; there is one shared secret per deployment, not one per node.";
          };
          metricsAuthFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing metrics auth. Applied to the gateway, dashboard, tether, daemon and infoserver.";
          };
          s3AccessKeyIdFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing S3 access key ID. Applied to gateway and dashboard.";
          };
          s3SecretAccessKeyFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing S3 secret access key. Applied to gateway and dashboard.";
          };
          licenseKeyFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing the license key. Applied to dashboard.";
          };
          secretKeyFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to file containing XINITY_SECRET_KEY, which encrypts dashboard-managed secrets at rest. Applied to the gateway, dashboard and local daemon. Every additional inference node must be given the same value; there is one key per deployment, not one per node.";
          };
        };

        environmentFiles = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = ''
            systemd EnvironmentFile paths loaded at service start for sensitive values
            (DB_CONNECTION_URL, REDIS_URL, BETTER_AUTH_SECRET, etc.).
            Applied to all services (gateway, dashboard, infoserver).

            This is the RECOMMENDED and SECURE way to provide credentials.
            Secrets in environment files are not exposed in the Nix store.
          '';
        };

        environmentFile = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          visible = false;
          description = "Deprecated: use environmentFiles instead.";
        };

        migrateOnStart = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = ''
            Run Drizzle database migrations automatically at boot before starting the gateway
            and dashboard. Disable this if you manage schema migrations out-of-band.

            Only applies to the bundled PostgreSQL instance. An external server is never
            migrated for you, so with database.enable = false you manage its schema yourself
            and this option has no effect.
          '';
        };

      };

      config =
        let
          infoserverUrl =
            if cfg.infoserverUrl != null then cfg.infoserverUrl
            else "http://127.0.0.1:${toString cfg.infoserver.port}";

          publicDashboardUrl = "https://${cfg.dashboardSubdomain}.${cfg.domain}";
          publicGatewayUrl = "https://${cfg.gatewaySubdomain}.${cfg.domain}";

          # A TLS-serving tether cannot be reached at 127.0.0.1 without failing hostname
          # verification, so the local daemon uses the same name remote nodes do.
          tetherUrl =
            if cfg.tether.tlsCertFile != null
            then "https://${cfg.domain}:${toString cfg.tether.port}"
            else "http://127.0.0.1:${toString cfg.tether.port}";

          routedTetherSubdomain = config.services.xinity-ai-caddy.tetherSubdomain;
          remoteTetherUrl =
            if cfg.caddy.enable && routedTetherSubdomain != null
            then "https://${routedTetherSubdomain}.${cfg.domain}"
            else if cfg.tether.tlsCertFile != null then tetherUrl
            else null;
          remoteInfoserverUrl =
            if cfg.infoserverUrl != null then cfg.infoserverUrl
            else if cfg.caddy.enable && cfg.infoserver.enable
            then "https://${cfg.infoserverSubdomain}.${cfg.domain}"
            else null;

          envFiles = cfg.environmentFiles
            ++ lib.optional (cfg.environmentFile != null) cfg.environmentFile;

          # Each of these carries "the operator set nothing here", so a value they did set
          # is simply what is left when nothing was composed for them.
          deriveDb = cfg.secrets.derive && cfg.secrets.dbConnectionUrlFile == null
            && cfg.database.enable && cfg.database.pgPasswordFile != null;
          # Only with the composed URL: one the operator supplied could not carry a password created here.
          generateRedisPassword = deriveRedis && cfg.redis.redisPasswordFile == null;
          deriveRedis = cfg.secrets.derive && cfg.secrets.redisUrlFile == null
            && cfg.redis.enable;
          deriveMetricsAuth = cfg.secrets.derive && cfg.secrets.metricsAuthFile == null
            && cfg.monitoring.enable && cfg.monitoring.basicAuthUsername != null
            && cfg.monitoring.basicAuthPasswordFile != null;
          generateGrafanaKey = cfg.secrets.derive && cfg.monitoring.enable
            && cfg.monitoring.grafana.enable
            && cfg.monitoring.grafana.secretKeyFile == null;
          generateBetterAuthSecret = cfg.secrets.derive && cfg.dashboard.enable
            && cfg.secrets.betterAuthSecretFile == null;
          # Only where the tether runs: a daemon pointed at a tether elsewhere has to be
          # given that tether's secret, not one generated here.
          generateTetherSecret = cfg.secrets.derive && cfg.tether.enable
            && cfg.secrets.tetherSecretFile == null;
          # Only where the dashboard runs: it is what seals these values, and a node
          # elsewhere has to be given that dashboard's key to read them back.
          generateSecretKey = cfg.secrets.derive && cfg.dashboard.enable
            && cfg.secrets.secretKeyFile == null;

          managed = config.services.xinity-ai-secrets.paths;
          pick = explicit: derived: path: if derived then path else explicit;

          dbConnectionUrlFile =
            pick cfg.secrets.dbConnectionUrlFile deriveDb managed.dbConnectionUrl;
          redisUrlFile = pick cfg.secrets.redisUrlFile deriveRedis managed.redisUrl;
          redisPasswordFile =
            pick cfg.redis.redisPasswordFile generateRedisPassword managed.redisPassword;
          metricsAuthFile =
            pick cfg.secrets.metricsAuthFile deriveMetricsAuth managed.metricsAuth;
          grafanaSecretKeyFile = pick cfg.monitoring.grafana.secretKeyFile
            generateGrafanaKey managed.grafanaSecretKey;
          betterAuthSecretFile = pick cfg.secrets.betterAuthSecretFile
            generateBetterAuthSecret managed.betterAuthSecret;
          tetherSecretFile = pick cfg.secrets.tetherSecretFile
            generateTetherSecret managed.tetherSecret;
          secretKeyFile = pick cfg.secrets.secretKeyFile
            generateSecretKey managed.secretKey;

          seaweedfsAcceptsAnyKey = cfg.seaweedfs.enable && cfg.seaweedfs.s3Config == null;
          anyS3KeyFile = "${pkgs.writeText "xinity-any-s3-key" "any"}";
          # Object storage stays off until both keys are set, even where any key is accepted.
          s3KeyFileOrAny = file: if file == null && seaweedfsAcceptsAnyKey then anyS3KeyFile else file;
          s3AccessKeyIdFile = s3KeyFileOrAny cfg.secrets.s3AccessKeyIdFile;
          s3SecretAccessKeyFile = s3KeyFileOrAny cfg.secrets.s3SecretAccessKeyFile;



          # An environment file could contain anything, and Nix cannot look inside one, so
          # the "you have not provided this" assertions only speak up when there is none.
          noEnvFiles = envFiles == [ ];
        in
        lib.mkIf cfg.enable {

          warnings = lib.optional (cfg.environmentFile != null)
            "services.xinity-ai.environmentFile is deprecated. Use services.xinity-ai.environmentFiles instead.";

          assertions = [
            {
              assertion = !cfg.caddy.enable || cfg.acmeEmail != null;
              message = ''
                services.xinity-ai.acmeEmail must be set so Caddy can register with ACME.
                Set it, or set services.xinity-ai.caddy.enable = false to handle reverse
                proxying yourself.
              '';
            }
            {
              assertion = cfg.infoserver.enable || cfg.infoserverUrl != null;
              message = ''
                services.xinity-ai.infoserver.enable is false, so services.xinity-ai.infoserverUrl
                must point at the infoserver to use (e.g. https://sysinfo.xinity.ai).
              '';
            }
            {
              assertion = !noEnvFiles || !cfg.database.enable
                || cfg.database.pgPasswordFile != null
                || cfg.secrets.dbConnectionUrlFile != null;
              message = ''
                Nothing provides the database credentials. Set
                services.xinity-ai.database.pgPasswordFile to a file holding the password,
                and the connection URL is composed from it for you.
              '';
            }
            {
              assertion = !noEnvFiles || !cfg.dashboard.enable
                || cfg.secrets.betterAuthSecretFile != null || generateBetterAuthSecret;
              message = ''
                Nothing provides BETTER_AUTH_SECRET, which signs dashboard sessions and
                cannot be worked out from anything else. Set
                services.xinity-ai.secrets.betterAuthSecretFile to a file holding a random
                string of 32 characters or more.
              '';
            }
            {
              assertion = !noEnvFiles || !(cfg.tether.enable || cfg.daemon.enable)
                || cfg.secrets.tetherSecretFile != null || generateTetherSecret;
              message = ''
                Nothing provides TETHER_SECRET, the one credential daemons authenticate to
                the tether with. This host runs a daemon against a tether somewhere else, so
                the secret belongs to that tether and cannot be created here. Set
                services.xinity-ai.secrets.tetherSecretFile to a file holding the same value
                that tether was given.
              '';
            }
            {
              assertion = !noEnvFiles
                || !(cfg.gateway.enable || cfg.dashboard.enable || cfg.daemon.enable)
                || cfg.secrets.secretKeyFile != null || generateSecretKey;
              message = ''
                Nothing provides XINITY_SECRET_KEY, which encrypts dashboard-managed secrets and
                which the gateway, dashboard and daemon all refuse to start without. It is created
                for you only where the dashboard runs, because it belongs to the deployment and a
                key created here would not match the one those secrets were sealed with. Set
                services.xinity-ai.secrets.secretKeyFile to a file holding the same value the
                dashboard was given.
              '';
            }
          ];


          # --- Managed credentials ---
          services.xinity-ai-secrets = {
            dbConnectionUrl = lib.mkIf deriveDb {
              enable = true;
              user = cfg.database.user;
              name = cfg.database.name;
              port = config.services.xinity-ai-database.postgres.port;
              passwordFile = cfg.database.pgPasswordFile;
            };
            redisUrl = lib.mkIf deriveRedis {
              enable = true;
              port = cfg.redis.port;
              passwordFile = cfg.redis.redisPasswordFile;
            };
            metricsAuth = lib.mkIf deriveMetricsAuth {
              enable = true;
              username = cfg.monitoring.basicAuthUsername;
              passwordFile = cfg.monitoring.basicAuthPasswordFile;
            };
            grafanaSecretKey.enable = generateGrafanaKey;
            redisPassword.enable = generateRedisPassword;
            betterAuthSecret.enable = generateBetterAuthSecret;
            tetherSecret.enable = generateTetherSecret;
            secretKey.enable = generateSecretKey;
            daemonOnboarding = lib.mkIf cfg.tether.enable {
              enable = true;
              tetherUrl = remoteTetherUrl;
              infoserverUrl = remoteInfoserverUrl;
              inherit tetherSecretFile secretKeyFile metricsAuthFile;
            };
            consumers =
              lib.optional cfg.gateway.enable "xinity-ai-gateway"
              ++ lib.optional cfg.dashboard.enable "xinity-ai-dashboard"
              ++ lib.optional cfg.tether.enable "xinity-tether"
              ++ lib.optional cfg.daemon.enable "xinity-ai-daemon"
              ++ lib.optional generateGrafanaKey "grafana"
              ++ lib.optional generateRedisPassword "redis-xinity";
          };

          # --- Delegate to database module ---
          services.xinity-ai-database = lib.mkIf (cfg.database.enable || cfg.redis.enable) {
            enable = true;
            postgres.enable = cfg.database.enable;
            redis.enable = cfg.redis.enable;
            name = lib.mkDefault cfg.database.name;
            user = lib.mkDefault cfg.database.user;
            listenMode = lib.mkDefault cfg.listenMode;
            redis.port = lib.mkDefault cfg.redis.port;
            pgPasswordFile = lib.mkDefault cfg.database.pgPasswordFile;
            redisPasswordFile = lib.mkDefault redisPasswordFile;
          };

          # --- Database initialization (password setup + migrations) ---
          services.xinity-ai-db-init.enable = cfg.migrateOnStart && cfg.database.enable;

          # --- Gateway ---
          services.xinity-ai-gateway = lib.mkIf cfg.gateway.enable {
            enable = true;
            port = lib.mkDefault cfg.gateway.port;
            backendTimeoutMs = lib.mkDefault cfg.gateway.backendTimeoutMs;
            infoserverUrl = lib.mkDefault infoserverUrl;
            webSearchCredential = lib.mkDefault (
              if cfg.searxng.enable
              then "http://127.0.0.1:${toString cfg.searxng.port}"
              else null
            );
            s3Endpoint = lib.mkDefault (
              if cfg.seaweedfs.enable
              then "http://127.0.0.1:${toString cfg.seaweedfs.s3Port}"
              else null
            );
            # Secret file options (mkDefault so direct submodule config can override)
            dbConnectionUrlFile = lib.mkDefault dbConnectionUrlFile;
            redisUrlFile = lib.mkDefault redisUrlFile;
            metricsAuthFile = lib.mkDefault metricsAuthFile;
            s3Bucket = lib.mkDefault cfg.seaweedfs.bucket;
            s3AccessKeyIdFile = lib.mkDefault s3AccessKeyIdFile;
            s3SecretAccessKeyFile = lib.mkDefault s3SecretAccessKeyFile;
            secretKeyFile = lib.mkDefault secretKeyFile;
            environmentFiles = lib.mkDefault envFiles;
          };

          # --- Dashboard ---
          services.xinity-ai-dashboard = lib.mkIf cfg.dashboard.enable {
            enable = true;
            port = lib.mkDefault cfg.dashboard.port;
            mcpEnabled = lib.mkDefault cfg.dashboard.mcpEnabled;
            licenseKey = lib.mkDefault cfg.dashboard.licenseKey;
            origin = lib.mkIf (!cfg.caddy.enable) (lib.mkDefault publicDashboardUrl);
            infoserverUrl = lib.mkDefault infoserverUrl;        # Internal URL for server-side fetching
            gatewayUrl = lib.mkDefault publicGatewayUrl;        # Public gateway base URL (no /v1 suffix)
            nodeEnv = lib.mkDefault "production";
            prometheusUrl = lib.mkDefault (
              if cfg.monitoring.enable
              then "http://127.0.0.1:${toString cfg.monitoring.port}"
              else null
            );
            auditSinkUrl = lib.mkDefault (
              if cfg.monitoring.enable && cfg.monitoring.logs.enable
              then "http://127.0.0.1:${toString config.services.xinity-ai-monitoring.logs.port}"
              else null
            );
            s3Endpoint = lib.mkDefault (
              if cfg.seaweedfs.enable
              then "http://127.0.0.1:${toString cfg.seaweedfs.s3Port}"
              else null
            );
            # Secret file options (mkDefault so direct submodule config can override)
            dbConnectionUrlFile = lib.mkDefault dbConnectionUrlFile;
            betterAuthSecretFile = lib.mkDefault betterAuthSecretFile;
            mailUrlFile = lib.mkDefault cfg.secrets.mailUrlFile;
            metricsAuthFile = lib.mkDefault metricsAuthFile;
            s3Bucket = lib.mkDefault cfg.seaweedfs.bucket;
            s3AccessKeyIdFile = lib.mkDefault s3AccessKeyIdFile;
            s3SecretAccessKeyFile = lib.mkDefault s3SecretAccessKeyFile;
            licenseKeyFile = lib.mkDefault cfg.secrets.licenseKeyFile;
            secretKeyFile = lib.mkDefault secretKeyFile;
            environmentFiles = lib.mkDefault envFiles;
          };

          # --- InfoServer ---
          services.xinity-infoserver = lib.mkIf cfg.infoserver.enable {
            enable = true;
            port = lib.mkDefault cfg.infoserver.port;
            modelInfoDir = lib.mkDefault cfg.infoserver.modelInfoDir;
            metricsAuthFile = lib.mkDefault metricsAuthFile;
            environmentFiles = lib.mkDefault envFiles;
          };

          # --- Tether ---
          services.xinity-tether = lib.mkIf cfg.tether.enable {
            enable = true;
            port = lib.mkDefault cfg.tether.port;
            dbConnectionUrlFile = lib.mkDefault dbConnectionUrlFile;
            tetherSecretFile = lib.mkDefault tetherSecretFile;
            metricsAuthFile = lib.mkDefault metricsAuthFile;
            openFirewall = lib.mkDefault cfg.tether.openFirewall;
            tlsCertFile = lib.mkDefault cfg.tether.tlsCertFile;
            tlsKeyFile = lib.mkDefault cfg.tether.tlsKeyFile;
            environmentFiles = lib.mkDefault envFiles;
          };

          # --- Daemon (local inference node) ---
          services.xinity-ai-daemon = lib.mkIf cfg.daemon.enable {
            enable = true;
            port = lib.mkDefault cfg.daemon.port;
            tetherUrl = lib.mkDefault tetherUrl;
            tetherSecretFile = lib.mkDefault tetherSecretFile;
            infoserverUrl = lib.mkDefault infoserverUrl;
            metricsAuthFile = lib.mkDefault metricsAuthFile;
            secretKeyFile = lib.mkDefault secretKeyFile;
            environmentFiles = lib.mkDefault envFiles;
            ollamaEnabled = lib.mkDefault cfg.daemon.ollama.enable;
          };

          # --- SearXNG ---
          services.xinity-ai-searxng = lib.mkIf cfg.searxng.enable {
            enable = true;
            port = lib.mkDefault cfg.searxng.port;
          };

          # --- SeaweedFS ---
          services.xinity-ai-seaweedfs = lib.mkIf cfg.seaweedfs.enable {
            buckets = lib.mkDefault [ cfg.seaweedfs.bucket ];
            enable = true;
            s3Port = lib.mkDefault cfg.seaweedfs.s3Port;
            s3Config = lib.mkDefault cfg.seaweedfs.s3Config;
          };

          # ordering extra effect in case that seaweed is enabled
          systemd.services = lib.mkIf cfg.seaweedfs.enable {
            xinity-ai-gateway.after = [ "xinity-ai-seaweedfs-buckets.service" ];
            xinity-ai-dashboard.after = [ "xinity-ai-seaweedfs-buckets.service" ];
          };

          # --- Monitoring ---
          services.xinity-ai-monitoring = lib.mkIf cfg.monitoring.enable {
            enable = true;
            port = lib.mkDefault cfg.monitoring.port;
            gatewayTarget = lib.mkDefault "localhost:${toString cfg.gateway.port}";
            dashboardTarget = lib.mkDefault "localhost:${toString cfg.dashboard.port}";
            tetherTarget = lib.mkDefault "localhost:${toString cfg.tether.port}";
            infoserverTarget = lib.mkIf cfg.infoserver.enable (lib.mkDefault "localhost:${toString cfg.infoserver.port}");
            basicAuthUsername = lib.mkDefault cfg.monitoring.basicAuthUsername;
            basicAuthPasswordFile = lib.mkDefault cfg.monitoring.basicAuthPasswordFile;
            basicAuthPassword = lib.mkDefault cfg.monitoring.basicAuthPassword;
            grafana.enable = lib.mkDefault cfg.monitoring.grafana.enable;
            grafana.port = lib.mkDefault cfg.monitoring.grafana.port;
            grafana.secretKeyFile = lib.mkDefault grafanaSecretKeyFile;
            grafana.domain = lib.mkIf (!cfg.caddy.enable) (lib.mkDefault "${cfg.grafanaSubdomain}.${cfg.domain}");
            logs.enable = lib.mkDefault cfg.monitoring.logs.enable;
          };

          # --- Caddy ---
          services.xinity-ai-caddy = lib.mkIf cfg.caddy.enable {
            enable = true;
            domain = lib.mkDefault cfg.domain;
            acmeEmail = lib.mkDefault cfg.acmeEmail;
            # Services running elsewhere are left unrouted rather than proxied to a dead port
            dashboardSubdomain =
              lib.mkDefault (if cfg.dashboard.enable then cfg.dashboardSubdomain else null);
            gatewaySubdomain =
              lib.mkDefault (if cfg.gateway.enable then cfg.gatewaySubdomain else null);
            infoserverSubdomain =
              lib.mkDefault (if cfg.infoserver.enable then cfg.infoserverSubdomain else null);
            tetherSubdomain = lib.mkDefault
              (if cfg.tether.enable && cfg.tether.tlsCertFile == null then cfg.tetherSubdomain else null);
            grafanaSubdomain = lib.mkDefault cfg.grafanaSubdomain;
            grafanaOrigin =
              if cfg.monitoring.enable && cfg.monitoring.grafana.enable
              then "localhost:${toString cfg.monitoring.grafana.port}"
              else null;
          };
        };
    };
}
