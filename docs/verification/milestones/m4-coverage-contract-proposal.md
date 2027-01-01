# M4 #83 coverage-failure contract

**Decision:** Option A is accepted. The harness carries the coverage failure requirement. `current` means reconciled to the last observed signed state.

## Scope and evidence

The local issue audit records M4 #83 (`M4.4.1`, independent-writer federation harness) as open and describes its named `coverage_failure` outcome as: *“second PDS absent from configured relay” → “explicit indexing-unavailable evidence, never a federation pass.”* This document records the accepted qualification for that outcome.

The accepted design is Jetstream commit **hints**, followed by current-head signed-record proof or verified range snapshots; it does not use relay events as authority. ADR 0004 §5.5 and §5.7 specify persisted cursor/gap recovery and snapshots for known DIDs, while §16.2 explicitly limits coverage to the configured relay/Jetstream population and notes that PDSs outside crawl coverage need another discovery/notify path. ADR 0005 §3.4 carries the Jetstream socket design onto the Node host. Neither ADR defines a per-DID Jetstream coverage signal.

The controlled test `worker/test/acceptance/federation.test.ts › an external commit omitted by configured Jetstream DID coverage remains unindexed without a gap signal` shows this limitation concretely: the fake PDS accepts Carol's independent XRPC create, but the test Jetstream omits Carol's commit from replay/live delivery; no hint or proof request is produced, the projection/feed stays unchanged, and `users.indexing_state` remains `current`. There is no input from which the runtime can infer that a record changed. This is a negative characterization of the current architecture, **not** evidence of successful coverage detection. The separate live preflight blocks when it lacks `ATMUSIC_LIVE_JETSTREAM_COVERAGE_REF`; that variable is an operator-supplied prerequisite, not proof that the stream actually carried each DID.

## Exact reconciliation needed

The phrase “absent from configured relay” currently conflates three different states:

1. **No coverage evidence/configuration.** The acceptance runner can and should refuse before live network activity, report `blocked`/`indexing unavailable`, and never emit a federation pass. The existing missing-reference offline regression checks this fail-closed behavior.
2. **Known unsupported PDS or explicitly excluded DID.** An operator/source can report that coverage does not include the acceptance identity. The harness can classify this as unsupported/blocked using that external evidence; the app cannot derive it from absent events.
3. **Silent per-DID omission despite an asserted coverage claim.** The app receives no event or error. With commit hints alone, its local observations are indistinguishable from a DID whose repository had no change. It cannot truthfully mark a gap or `indexing unavailable` for that DID without another observation channel.

Thus the negative fixture is not equivalent to the named `coverage_failure` acceptance expectation if that expectation requires the runtime to detect state 3. Treating a configured host, coverage reference, offline preflight, or fixture omission as proof of actual source coverage would also be incorrect.

## Accepted direction: retain event-driven Jetstream

Keep Jetstream as a best-effort event hint source and signed proof/snapshot as authority. The accepted contract requires:

- **Preflight:** missing, unsupported, or unverified external coverage evidence blocks the live run before any write/interruption and is recorded as `blocked` / `indexing unavailable`; it is never a federation pass.
- **Deterministic negative:** controlled per-DID omission proves the current runtime does not detect a silent omission; no test claims runtime `recovering`, `unavailable`, or complete coverage from this fixture.
- **Live evidence:** report the provider/source's coverage statement and independently observe test mutations from both PDSs under the same release; a reference alone is not proof. Retain all independent-writer, mutation, process-recovery, latency, cleanup, and release-binding requirements.
- **Status semantics:** define `current` narrowly as “locally reconciled to the last observed signed repository state,” not “all external changes are guaranteed observed.” Do not use it as a coverage attestation.

This accepted direction preserves the event-driven architecture and cannot promise detection of every silent provider omission. The live harness reports an indexing timeout only after valid status responses consistently show that the record is not indexed; transport and terminal-status failures retain their own causes.

## Current disposition

- #83 remains **OPEN** for implementation and live evidence; the coverage contract direction is decided.
- The deterministic omission test and offline preflight are accurately mapped as separate fixture/preflight evidence; neither closes the full named acceptance case.
- The public deployment is not an acceptance target: the observed tunnel currently has no healthy app behind it, production schema publication is incomplete, and production Jetstream configuration is absent. No live network mutation or production action is authorized by this proposal.
- #84's broader process-level fault/convergence matrix and #85's current-Node live runner plus genuine two-PDS/Jetstream evidence remain separate blockers.
