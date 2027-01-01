# Releases

A release is a green commit on `master` and the SHA-256 of
`worker/dist/node/main.mjs` built from that commit. Every green `master` commit
is installed automatically by `atmusic-deploy.timer`, which checks the
`Backend checks` workflow for that exact commit before deploying it. There is
no downloadable release archive.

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

The deploy timer checks every five minutes. It fast-forwards the dedicated
deployment checkout to `origin/master` only after CI passes for that commit,
then builds, switches `current`, restarts the service and checks readiness.
Deployment details and the manual fresh-install and upgrade commands are in
[deploy/local-node.md](deploy/local-node.md).

## Dependency audit findings

The Node candidate workflow runs `npm audit --omit=dev`. A finding blocks that
candidate gate. Update the dependency when a fix exists. If none does, record
in an issue which production code reaches the affected path, why it is or is
not exploitable, and when to check again. Never silence the audit to pass.

## Rollback

Stop the deploy timer first, or it installs the same bad commit again within
five minutes. Then point `current` at a retained release and restart:

```sh
systemctl --user stop atmusic-deploy.timer
rollback_dir="$(mktemp -d "$HOME/.local/lib/atmusic/.rollback.XXXXXXXX")"
ln -s 'releases/<old commit>' "$rollback_dir/current"
mv -Tf "$rollback_dir/current" "$HOME/.local/lib/atmusic/current"
rmdir "$rollback_dir"
systemctl --user restart atmusic
curl -sS -H 'Host: 127.2.0.1:8888' http://127.2.0.1:8888/health/ready
```

Start the timer again once `master` has the fix. Older releases run on the
newer database because migrations only add to it (ADR 0005 §14.3). Never
restore a backup to roll back code: it brings back revoked credentials and
loses accepted scrobbles.
