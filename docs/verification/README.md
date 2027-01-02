# Evidence inventory

[live-evidence.json](live-evidence.json) records what the live gates of the Node release need and have. It contains no accepted live run: on 2027-01-02 the owner decided not to run the live tests. [backend-live.md](backend-live.md) says what was proven instead.

```sh
python3 scripts/verify_live_evidence.py --node --commit "$COMMIT" --bundle-sha256 "$BUNDLE_SHA256"
python3 scripts/test_live_evidence.py
```

The first command intentionally exits **2, blocked** and names every missing prerequisite and piece of evidence. The second runs regression tests of the verifier; they do not establish live interoperability. Do not convert the blocked exit into a successful release gate.

What a live run would have to record is described for [OAuth](oauth-live.md), [the scrobble lifecycle](scrobble-live.md), [federation between two PDSs](federation-live.md) and [the product](product-live.md). The schema, the trust boundary and the commands of the Node gates are in [node-live.md](node-live.md). Keep codes, cookies, tokens, encryption keys and private signing keys out of this file.

The verifier checks the completeness, provenance and release binding of an inventory. It does not sign in, create records or establish that cited evidence is authentic; inspect the referenced artifacts before accepting a live gate. Evidence marked as fixture-only is rejected even when all fields are present. [TESTING.md](../planning/TESTING.md) has the requirements for version, date, result and independent record verification.
