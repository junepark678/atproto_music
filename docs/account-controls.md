# Your account and your data

Your listens, follows, loves, signed indexing preferences, and public per-account export can be read without signing in. They are records in your repository. This server keeps an index of public records it has discovered; discovery and relay coverage do not guarantee that every account or every past record is present. The export contains the public data this index holds, not a copy of your whole repository.

The server stores private access data so it can act for your account: browser sessions, OAuth tokens and grants, app passwords, linked-service credentials, and queued work. These are not included in the public export. The API export is available without a session and contains only public fields ([export test](../worker/test/read/export.test.ts)).

## Stop indexing

This action writes a signed public preference to your repository asking this server to stop indexing your account. Once applied, your account disappears from public pages and its indexed records are removed from public reads. You can turn indexing back on later by changing that preference; the server then verifies your records before showing them again.

## Remove this server's access

This action removes this server's access to your account. It deletes your sessions, tokens, app passwords, linked accounts and their credentials, and cancels work that has not been sent. The server deletes its stored OAuth grant immediately, then makes one bounded attempt to ask the provider to revoke it. The provider may not confirm revocation, so a provider-side grant may remain active.

Removing access leaves your public records and this server's index as they are. It does not hide your account from public pages. Use “Stop indexing” separately if you also want that.

## What neither action does

Neither action deletes records from your repository, from copies held by other servers, or from existing backups. Other people and services may already have copied public records. To remove a record from your repository, use your provider's repository tools; this still cannot remove other copies or backups.

The export is defined by [`GET /api/v1/users/{did}/export`](planning/API.md). The two account actions are separate in [ADR 0005 §5.7](adr/0005-local-node-host-and-compat-apis.md).
