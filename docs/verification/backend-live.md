# Node release evidence

This page answers #109: what is proven about the release, how, and what is not.

## The live tests were not run

On 2027-01-02 the owner decided not to run them: no dedicated test accounts on two independently operated PDSs will be provided. So nobody has recorded, with such accounts, a sign-in, a write, a record from another PDS, a delete, or an arrival time. The same decision covers [OAuth](oauth-live.md) (#61), [the scrobble lifecycle](scrobble-live.md) (#73), [federation](federation-live.md) (#85) and [the product](product-live.md) (#121).

The gates were not weakened to fit this. The verifier still answers **BLOCKED** (exit 2) for the checked-in [inventory](live-evidence.json), which records all five gates as blocked, names what each one lacks, and lists the same seven capabilities as the table below. A blocked gate is neither a pass nor a production failure. `oauth`, `ingest` and `pdsCompat` can be run later with two accounts; `ssrfProbe` and `socketSoak` cannot pass yet, because their acceptance rules for Node are not defined.

```sh
python3 scripts/verify_live_evidence.py --node --commit "$COMMIT" --bundle-sha256 "$BUNDLE_SHA256"
```

Exit 0 means supported evidence is complete, 1 means an attributable recorded live failure, and 2 means evidence or prerequisites are missing. The verifier makes no network request. See the [Node evidence schema](node-live.md).

## What was proven instead

Release: commit `97377e445f63b034568f1de94d4d928cb96d9fe4`, bundle SHA-256 `df2e6102…192c` (in full in the receipt). The bundle installed in production on 2027-01-03 has the same hash.

- **Packaged evidence:** the acceptance gate ran on this commit on 2027-01-03 and passed ([receipt](receipts/node-backend-97377e4-summary.json), [details](backend-node.md)). It uses the repository's own fake PDSs, relay and sign-in server.
- **Production reads:** on 2027-01-03 the same commit was serving https://music.214510.xyz, and the public pages were read without signing in. This shows what production serves. It does not show who wrote a record or how long it took to arrive.

| Capability named by #109 | Packaged evidence, passed on 2027-01-03 | Production, read on 2027-01-03 |
| --- | --- | --- |
| OAuth sign-in | `worker/test/node/bff/devenv-oauth.test.ts`, `worker/test/node/bff/oauth-client.test.ts` | The client metadata and public keys are served: a confidential client (`private_key_jwt`) with DPoP-bound tokens, and no private key in the key set. A sign-in was not observed. |
| Local write | `scripts/test/node-recovery.test.ts`, `scripts/e2e/scrobbler-e2e.ts` | The newest listen names the scrobbling app that submitted it. The submission itself was not watched. |
| External write | `worker/test/acceptance/federation.test.ts`, `scripts/test/node-recovery.test.ts` | Not observed. The index reported that it was current and caught up. |
| Follow and feed | `worker/test/node/journey/follow-journey.test.ts`, `worker/test/acceptance/federation.test.ts` | The public feed and both follow lists answered. The account that was read has no follows, so a follow was not observed. |
| Statistics | `worker/test/read/stats.test.ts`, `scripts/test/node-recovery.test.ts` | The all-time statistics answered: 122,502 listens, the same number as on the profile, by 201 artists. |
| Delete and verified absence | `worker/test/acceptance/federation.test.ts`, `scripts/test/node-recovery.test.ts` | Not observed: it needs a write. |
| Backup and restore | `scripts/test/restore.test.ts` | Not observed: no restore was run on the production database. |

## Operational limits

- **One instance.** The service is one process with one SQLite database. It cannot run as several instances.
- **The database disk must keep answering.** Database reads block the one process. If it can't report to systemd for 60 seconds, the watchdog kills and restarts it. On 2027-01-03 the disk of the production host was overloaded, and this happened 52 times between 01:01 and 04:55 KST, with the site down in between: 28 of them on the release on this page.
- **Who can sign in.** Sign-in is restricted by the operator's DID allowlist. Public pages need no sign-in.
- **Request limits.** An account can make 60 application mutations per minute, and a client IP 120 anonymous public reads per minute, both in fixed one-minute windows. At most 1,024 unacknowledged writes are admitted process-wide, and 128 per client; the next one gets `503 service_busy` with `Retry-After`. See the [API plan](../planning/API.md) and [ADR 0005 §3.6, §5.7 and §8.7](../adr/0005-local-node-host-and-compat-apis.md).
- **Index coverage.** The index holds the accounts it discovered through the configured Jetstream and relay, and through sign-in. A connected socket or one observed event does not prove that a PDS is covered or that its history is complete. If Jetstream silently leaves an account out, the service gets no signal. An hourly snapshot limits this, but only for accounts that are signed in here.
- **Public data.** Listens, follows, loves, signed indexing preferences and the export for each account can be read by anyone and copied by other servers. Local actions cannot erase repository records or those copies; see [account controls](../account-controls.md).
- **Namespace.** The owned namespace is `dev.pythonplayer123.music`. Ownership evidence is the `_lexicon.music.pythonplayer123.dev` TXT record; the schema publication receipt is in [lexicon-publication/README.md](lexicon-publication/README.md). It proves the publication of the namespace, not a working application.
