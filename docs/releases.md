# Releases

A release is a green commit on `master` and the SHA-256 of
`worker/dist/node/main.mjs` built from that commit. Roughly every five minutes,
`atmusic-deploy.timer` checks the current tip of `master` and installs that tip
if its `Backend checks` workflow passed. It does not deploy every green commit
in between checks. There is no downloadable release archive.

The installed directory is `~/.local/lib/atmusic/releases/<commit>` and
`~/.local/lib/atmusic/current` points to it. Read the release directory used
by the running process, then ask that bundle for its commit:

```sh
pid="$(systemctl --user show atmusic.service --property=MainPID --value)"
release="$(readlink -f "/proc/$pid/cwd")"
node "$release/worker/dist/node/main.mjs" --version
```

To read the bundle checksum for that installed release:

```sh
pid="$(systemctl --user show atmusic.service --property=MainPID --value)"
release="$(readlink -f "/proc/$pid/cwd")"
sha256sum "$release/worker/dist/node/main.mjs"
```

For a fresh build, `npx tsx scripts/check-node-bundle.ts` checks the bundle
and prints its SHA-256. The same checksum is recorded in release-bound
acceptance evidence. The commit and checksum together identify the release.

The deploy timer checks roughly every five minutes. It fast-forwards the
dedicated deployment checkout to the current `origin/master` tip only after CI passes for that commit,
then builds, switches `current`, restarts the service and checks readiness.
Deployment details and the manual fresh-install and upgrade commands are in
[deploy/local-node.md](deploy/local-node.md).

## Dependency audit findings

The Node candidate workflow runs `npm audit --omit=dev`. A finding blocks that
candidate gate. Update the dependency when a fix exists. If none does, record
in an issue which production code reaches the affected path, why it is or is
not exploitable, and when to check again. Never silence the audit to pass.

## Rollback

Use this procedure during an incident. It disables and stops the timer, waits
for any in-progress deployment to release the same lock used by
`scripts/deploy-master.sh`, and leaves the timer disabled until the fix is on
`master`. The parentheses run the steps in a subshell, so the first failure
stops them without closing your terminal.

```sh
(
set -eu
systemctl --user disable --now atmusic-deploy.timer
flock "$XDG_RUNTIME_DIR/atmusic-deploy.lock" -c true
prefix="$HOME/.local/lib/atmusic"
old_sha='<40-character retained commit SHA>'
release="$prefix/releases/$old_sha"
test -d "$release"
test "$(basename "$release")" = "$old_sha"
test "$(node "$release/worker/dist/node/main.mjs" --version)" = "$old_sha"
rollback_dir="$(mktemp -d "$prefix/.rollback.XXXXXXXX")"
ln -s "releases/$old_sha" "$rollback_dir/current"
mv -Tf "$rollback_dir/current" "$prefix/current"
rmdir "$rollback_dir"
systemctl --user daemon-reload
systemctl --user restart atmusic.service
pid="$(systemctl --user show atmusic.service --property=MainPID --value)"
test "$pid" -gt 0
test "$(readlink -f "/proc/$pid/cwd")" = "$release"
test "$(node "$release/worker/dist/node/main.mjs" --version)" = "$old_sha"
curl --fail --silent --show-error --noproxy '*' --max-time 5 --retry 10 --retry-delay 2 --retry-all-errors --retry-max-time 30 \
  -H 'Host: 127.2.0.1:8888' http://127.2.0.1:8888/health/ready
)
```

The final command must print `{"status":"ready"}`. If any command fails,
leave the timer disabled and investigate. An older release can start only when
the migrated database's schema floor allows it: `readSchemaState` returns ready
only when `schema_compat.min_compatible_version` is no greater than that
release's migration version (ADR 0005 §3.2). Never restore a backup for a code
rollback; it can restore revoked credentials and lose accepted scrobbles.

After the fix is on `master`, re-enable the timer with
`systemctl --user enable --now atmusic-deploy.timer`.
