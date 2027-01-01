# Node release evidence

The Node service is one process with one SQLite database. It is not a multi-instance service. Sign-in is restricted by the operator's DID allowlist. The limits are 60 application mutations per minute per DID and 120 anonymous public reads per minute per trusted client IP, using separate fixed one-minute windows. At most 1,024 unacknowledged writes are admitted process-wide; the next request receives `503 service_busy` with `Retry-After`. See [ADR 0005 §3.6, §5.7 and §8.7](../adr/0005-local-node-host-and-compat-apis.md).

Relay and Jetstream coverage is bounded by the relay actually configured and evidence that it covers both independently operated PDSs. A connected socket or one observed event does not prove coverage or complete history. Public listens, follows, loves, signed settings preferences, and the anonymous per-account export may be copied by other servers. Local actions cannot erase repository records or those copies; see [account controls](../account-controls.md).

The owned namespace is `dev.pythonplayer123.music`. Ownership evidence is the `_lexicon.music.pythonplayer123.dev` TXT record. The production schema publication receipt, record CIDs and reviewed manifest digests are in [lexicon-publication/README.md](lexicon-publication/README.md). This receipt establishes namespace publication; it is not live application evidence.

## Capability evidence

Packaged tests below establish deterministic behavior. Production observations are unfilled until an operator records them against the deployed commit and bundle. No production observation is claimed here.

| Capability named by #109 | Packaged evidence | Production observation | Live status |
| --- | --- | --- | --- |
| OAuth sign-in and repository grant | `worker/test/node/bff/devenv-oauth.test.ts`; local fake-provider tests | **TO FILL:** two independently operated PDSs, accepted grant and sign-out/revocation evidence | Live gate not run (`oauth`) |
| Local and external writes | `scripts/test/node-live-gate.test.ts`; packaged scrobbler replay in `scripts/e2e/scrobbler-e2e.ts` | **TO FILL:** local app write and independent PDS write, indexed and reconciled | Live gate not run (`ingest`) |
| Follow and public feed | `worker/test/acceptance/federation.test.ts`; `worker/test/node/journey/follow-journey.test.ts` | **TO FILL:** production follow and feed visibility | Live gate not run (`ingest`) |
| Statistics | `worker/test/read/stats.test.ts`; `scripts/test/node-recovery.test.ts` | **TO FILL:** production statistics checked against records | Live gate not run (`ingest`) |
| Delete and verified absence | `worker/test/acceptance/federation.test.ts`; `scripts/test/node-live-gate.test.ts` | **TO FILL:** deleted records absent from PDS proof and public reads | Live gate not run (`ingest`, `pdsCompat`) |
| Backup and restore | `scripts/test/restore.test.ts`; `scripts/test/node-recovery.test.ts` | **TO FILL:** deployed release recovery evidence, if required for this release | Packaged tests only; no production restore observation |

The five required release gates are `oauth`, `ingest`, `pdsCompat`, `ssrfProbe`, and `socketSoak`. `ssrfProbe` and `socketSoak` remain blocked by the Node verifier because their acceptance contracts are not enabled. The checked-in [inventory](live-evidence.json) records each gate as blocked. A blocked gate is not a production failure or a pass.

Verify an inventory offline with an independently trusted release identity:

```sh
python3 scripts/verify_live_evidence.py --node --commit "$COMMIT" --bundle-sha256 "$BUNDLE_SHA256"
```

Exit 0 means supported evidence is complete, 1 means an attributable recorded live failure, and 2 means evidence or prerequisites are missing. The verifier makes no network request. See the [Node evidence schema](node-live.md).
