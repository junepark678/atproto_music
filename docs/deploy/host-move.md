# Moving atmusic to another Linux host

Keep the desktop running while you try a candidate host. The app can stay on
one Node process with SQLite on local disk. The public hostname, OAuth client
ID and client configuration can stay the same. Only the final handoff needs
a maintenance window.

**Keep exactly one production writer.** Two copies of the database have
independent locks. Even without public traffic, startup jobs can rotate
OAuth tokens or send pending scrobbles.

## 1. Check an empty candidate

From a checkout on the candidate, run this as the intended service user.
It needs Python 3 and the repository files. No app installation, production
data, credentials or public route are required.

```sh
python3 scripts/check-host-readiness.py
```

To check disk space too, supply estimates in bytes. This example budgets
1 GiB for a release and 10 GiB for state. Replace these values with estimates
for your host, including backups and staged imports.

```sh
python3 scripts/check-host-readiness.py --release-bytes 1073741824 --state-bytes 10737418240
```

| Result | What to do |
| --- | --- |
| PASS | The observed condition matches the check. Continue with the rehearsal. |
| WARN | Resolve or investigate the unknown or advisory item before relying on it. |
| FAIL | Resolve the incompatibility or choose a different empty target. |

Exit codes are 0 for no failures, 1 for a failed check and 2 for invalid
arguments. An existing installation or occupied port is expected to fail
this **empty host** check. Leave the desktop installation in place.

- The checker probes the service's `/usr/bin/node` and in-memory
  `node:sqlite`, checks build tools and tests Python's pidfd support.
  Verify file-backed WAL and encrypted credentials during rehearsal.
- It checks systemd user units, the manager version, linger and clock sync.
  It reads listener tables under `/proc/net` without connecting to the port.
  It uses path metadata under the installer's default and XDG directories.
  It leaves state, credentials and services alone.
- Disk checks add a 2 GiB reserve per filesystem and combine estimates
  on shared storage. Budget extra space for release builds, retained
  releases, new backups, logs and growth. Check any custom storage paths
  separately. Omitted estimates contribute zero.

## 2. Rehearse without production access

Use a disposable user or VM with synthetic credentials and fixture data.
Keep production tunnels, deploy timers and outbound integrations disconnected.
Test [installation](local-node.md), a restart, local readiness, a backup and
a recovery drill. Verify that a test session and its listening history survive
a stopped copy into a fresh state directory. Rehearse the return trip as well.

Record the release commit, bundle digest, host and user. Confirm that the
target can load a credential encrypted for its own user and machine.
For the eventual move, use the **same keys** from the owner's secret manager
and [encrypt them on the target](../operations.md#secrets). Keep the original
secret document separate from the data transfer. The desktop's
`secrets.cred` is bound to its original host and user.

## 3. Plan the handoff

The [M6 deployment plan](../verification/milestones/m6-deployment-plan.md)
still records a **NO-GO**. A real transfer needs its outstanding evidence and
operator approval for the exact destination, release and downtime. The
checker performs no transfer.

1. Keep the same release on both ends. Verify configuration, including any
   custom storage locations, the [trusted proxy header](exposure.md), public
   origin and OAuth client ID. Keep the target service, socket, deploy timer
   and public route off.
2. Pause incoming traffic. Stop the desktop deploy timer and let any active
   deploy service finish. Stop the socket before stopping the service.
   Prevent restarts on boot or login and verify that no writer remains.
   Confirm the release again in case a deployment finished during shutdown.
3. Transfer the complete stopped state privately. Include SQLite and any WAL
   or journal sidecars, `revocations.log`, backups and staged imports. Check
   file hashes, ownership, permissions and database integrity at the target.
   Verify the release and bundle again. The installer requires an existing
   database with `--no-init`. Use that option only after the state is in
   place. Keep both hosts stopped until all checks match.
4. Start the target alone. Verify local `/health/ready`, then switch the
   public route to it and verify public readiness, `/oauth/client-metadata.json`
   and `/oauth/jwks.json`. Confirm that sessions, pending writes and scheduled
   backups work. Re-enable automatic deployment only after observation.

## Returning to the desktop

**Before the target starts**, confirm it never wrote state, prevent it from
starting and then reopen the desktop service and route.

**From the first target start**, treat the desktop's copy as stale, even if
the public route never switched. Keep the desktop stopped. Returning requires
a separately approved reverse handoff of the latest complete state from the
stopped target, including revocations and acknowledged writes. If the state is
uncertain, pause for a recovery decision. [Backup restore](../backup.md) is for
disaster recovery. Never use `--accept-loss` for a planned move.
