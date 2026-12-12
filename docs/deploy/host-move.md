# Candidate host move (planning only)

No destination host has been selected. This document records observations and
the migration constraints; it does not authorize deployment. The current
[M6 deployment safety plan](../verification/milestones/m6-deployment-plan.md)
remains **NO-GO**, and its gates still apply.

## Candidate observations

From a checkout on the candidate Linux host, run the one read-only checker:

```sh
python3 scripts/check-host-readiness.py
```

Optional disk estimates can be supplied explicitly, in bytes:

```sh
python3 scripts/check-host-readiness.py --release-bytes <estimate> --state-bytes <estimate>
```

Exit status is 0 when there are no FAIL results (WARN is advisory/unknown), 1
when any check fails, and 2 for invalid CLI arguments. The checker uses only
injected host observations in tests. On a real host, it reads executable
versions, `/proc/net/tcp*`, path metadata, and filesystem capacity; it does not
open a TCP connection, write files, activate units, or call the installer.
Existing configured target paths (including symlinks, via `lstat`) FAIL the
empty-target check; inaccessible metadata is WARN. The checker honors `HOME`,
`XDG_CONFIG_HOME`, and `XDG_STATE_HOME` for the standard release/config/state
destinations. `/usr/bin/node` is checked because that is
the service executable; PATH `node`, `git`, and `npm` are installer
prerequisites. Its in-memory `node:sqlite` probe checks `DatabaseSync`, STRICT
tables and JSON support; it does not exercise file-backed WAL behavior.

The listener check parses TCP LISTEN rows for the requested address and port,
including wildcard listeners. An occupied candidate is FAIL; unavailable or
unparseable proc data is WARN. `systemd-analyze --user verify` warnings naming
unknown lvalues/keys/directives fail even if the tool exits zero. The manager
version must be at least 254 for the unit features used here. Neither check
proves that the live manager can decrypt `LoadCredentialEncrypted=`. That
credential is machine and UID bound; rewrap the same plaintext secrets document
for the destination UID and host using the approved secrets procedure; never
copy `secrets.cred` between hosts.

The pidfd check opens a pidfd for this process and sends signal 0, matching the
safe kernel capability used by `run_init.py`; it does not launch an init child.
Clock synchronization and linger are advisory. Optional nonnegative release
and state byte estimates are checked against the nearest existing ancestors of
the actual release and state destinations, adding a 2 GiB reserve. Estimates
on a shared filesystem are summed; split filesystems are checked separately.
Without estimates, disk capacity is not assessed. The checker does not inspect
environment values, database contents, or secret material.

## Rehearsal and cutover constraints

1. First perform a synthetic rehearsal in an isolated environment with copied
   non-production fixtures and no public tunnel. Exercise installation,
   encrypted credential rewrapping, service/socket behavior, health checks,
   backup/restore handling, and recovery. Record exact candidate host, release
   commit and bundle digest. Do not use production state or credentials in this
   rehearsal.
2. A production cutover requires a separate, explicit approval after every M6
   NO-GO gate is satisfied for the exact target and impact. Preserve the same
   public origin and OAuth client ID, and deploy the exact release selected for
   cutover. Rewrap the same secrets document for the destination host UID.
3. Preserve all state as one coherent set: SQLite database and any `-wal`,
   `-shm`, or journal sidecars; `revocations.log`; backups; staged import files;
   release identity; non-secret configuration; and the plaintext secrets
   document through the approved secret manager process. Copying only the main
   database file while it is active is not a valid migration procedure. This
   plan provides no transfer automation.
4. Fence every possible desktop writer durably: disable/stop the deploy timer,
   stop and confirm the deploy service including any in-flight deployment,
   then stop socket and service. Also fence autostart, tunnel/proxy routing,
   and manual writers. Stop the timer first and wait for or stop the deploy
   service before stopping the remaining units. Confirm the source cannot
   restart or receive traffic before final state capture.
5. Record a final coherent source capture checkpoint: timer/deploy job fenced,
   socket/service stopped, no manual writer or route, database and sidecars
   captured together, and hashes/identities for the capture and release. At
   the target, record destination ownership/modes, complete state-file list and
   hashes, release commit and bundle digest, unit/config identity, and successful
   secret rewrap for the target UID/host. Verify all records and target
   integrity before startup. Do not start if any item differs or is unknown.
6. Before the target's first writer, rollback is possible only after fencing
   the target again, confirming no target writer ran, and refencing the source
   against traffic and autostart. Record both fences before restoring source
   service. The target's first possible writer includes startup background
   workers before traffic is routed. After that point, never restart the stale
   desktop copy and never restore with `--accept-loss`; recovery requires a
   fresh owner-approved decision preserving revocations and acknowledged
   writes. Backup restore is disaster recovery, not routine rollback.

Executable stop/install/restore steps remain those documented in
[local-node.md](local-node.md), [operations.md](../operations.md), and
[backup.md](../backup.md), and are gated by the M6 plan. This planning note does
not provide a cutover command sequence or transfer procedure.
