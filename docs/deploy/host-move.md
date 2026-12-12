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

PASS/WARN/FAIL describe only observed conditions. The checker reads executable
versions and systemd unit compatibility, makes a TCP connect probe (never binds
the port), and checks whether standard destination paths exist using metadata
only. It never reads state/config contents or secrets, writes files, activates
units, or calls the installer. The `/usr/bin/node` runtime probe exercises the
`node:sqlite` APIs used by this service; a Node found on `PATH` may differ from
the service's absolute executable. `systemd-analyze --user verify` can validate
the unit parser on the candidate but does not prove the deployed user manager
will successfully decrypt `LoadCredentialEncrypted=`. That credential is
machine and UID bound; portability of the ciphertext is uncertain. Rewrap the
same plaintext secrets document for the destination UID and host using the
approved secrets procedure; never copy `secrets.cred` between hosts.

Python pidfd API presence is checked without launching an init child. Kernel
pidfd operation is ultimately exercised only by the separately rehearsed
installer path. A free loopback connect result means no accepting listener was
observed at that moment, not that the port is reserved. Clock synchronization
and linger are advisory operational checks and are not certified by this
program. It does not inspect environment values, database contents, or prove
available disk headroom unless explicit byte estimates are supplied.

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
5. Start the target only under the separately approved procedure. Its first
   possible writer includes startup background workers before traffic is
   routed. That is the rollback cut line: after it, never restart the stale
   desktop copy and never restore with `--accept-loss`. Recovery requires a
   fresh owner-approved decision that preserves revocations and acknowledged
   writes; backup restore is disaster recovery, not routine rollback.

Executable stop/install/restore steps remain those documented in
[local-node.md](local-node.md), [operations.md](../operations.md), and
[backup.md](../backup.md), and are gated by the M6 plan. This planning note does
not provide a cutover command sequence or transfer procedure.
