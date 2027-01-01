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
candidate gate. Review the advisory, affected production dependency path, reachable code and exploit
conditions; update the dependency when a fix is available. If no fix is
available, record the reasoned disposition and affected release evidence for
review. Do not suppress a finding or treat a local build as a passing audit.

## Rollback

Stop `atmusic-deploy.timer` before manual maintenance. Switch `current` back
to the retained release through a private temporary directory, then restart
and check `/health/ready`:

```sh
rollback_dir="$(mktemp -d "$HOME/.local/lib/atmusic/.rollback.XXXXXXXX")"
ln -s 'releases/<old commit>' "$rollback_dir/current"
mv -Tf "$rollback_dir/current" "$HOME/.local/lib/atmusic/current"
rmdir "$rollback_dir"
systemctl --user restart atmusic
```

ADR 0005 §14.3 defines rollback as a release-link switch followed by a
restart. Never restore a backup to roll back code; database restore is for
disaster recovery.
