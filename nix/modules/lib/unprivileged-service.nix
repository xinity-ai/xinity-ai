# Each service runs as its own system user, so one compromised service cannot read another's
# credentials. The shared group lets services that point logDir at the same directory append to
# the same daily file, which they did as root before.
{ lib, pkgs }:

let
  group = "xinity-ai";

  # Runs as root before every start: earlier versions left root-owned files behind, and an
  # activation-time tmpfiles rule is not ordered before the service restart.
  prepareLogDir = logDir: pkgs.writeShellScript "xinity-prepare-log-dir" ''
    set -eu
    dir=${lib.escapeShellArg logDir}
    ${pkgs.coreutils}/bin/mkdir -p "$dir"
    ${pkgs.coreutils}/bin/chgrp ${group} "$dir"
    ${pkgs.coreutils}/bin/chmod g+rwxs "$dir"
    ${pkgs.findutils}/bin/find "$dir" -maxdepth 1 -type f -name '*.log.jsonl' \
      -exec ${pkgs.coreutils}/bin/chgrp ${group} {} + \
      -exec ${pkgs.coreutils}/bin/chmod g+rw {} +
  '';
in {
  users = user: {
    users.${user} = {
      isSystemUser = true;
      inherit group;
    };
    groups.${group} = { };
  };

  serviceConfig = { user, port, logDir }: {
    User = user;
    Group = group;
    UMask = "0007";
    NoNewPrivileges = true;
    ProtectSystem = "strict";
    # read-only rather than hidden, so a modelInfoDir or logDir under /home keeps working
    ProtectHome = "read-only";
    PrivateTmp = true;
    AmbientCapabilities = lib.optional (port < 1024) "CAP_NET_BIND_SERVICE";
    ReadWritePaths = lib.optional (logDir != null) logDir;
    ExecStartPre = lib.optional (logDir != null) "+${prepareLogDir logDir}";
  };
}
