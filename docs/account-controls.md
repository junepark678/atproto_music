# Your account and your data

Your listens, follows, loves and signed indexing preferences are records in your repository and can be read without signing in. This server keeps an index of public records it has discovered; discovery and relay coverage do not guarantee that every account or every past record is present. It also offers a public export for each account. The export contains the public data this index holds, not a copy of your whole repository.

The server stores private access data so it can act for your account: browser sessions, OAuth tokens and grants, app passwords, linked-service credentials, and queued work. These are not included in the public export. The API export is available without a session and contains only public fields ([export test](../worker/test/read/export.test.ts)).

The two actions below are on the Settings page. Each asks first and offers the export, and each reports its own result. Download the export before either action if you want a copy: it answers “not found” while indexing is off.

## Stop indexing

“Stop indexing…” under “Indexing” writes a signed public preference to your repository asking this server to stop indexing your account. Once applied, your account disappears from public pages and its indexed records are removed from public reads. “Turn indexing back on” in the same place changes that preference; the server then verifies your records before showing them again.

## Remove this server's access

“Remove this server’s access…” under “This server’s access” removes this server's access to your account. It deletes your sessions, tokens, app passwords, API keys, and this server's connections to Last.fm and ListenBrainz with their credentials, but not your accounts there. Scrobblers that use those credentials stop working. Changes that this server has not started to send to your repository are cancelled. One that it has started, such as a deletion it is preparing, is not: it can still finish if you sign in again. Not everything private is deleted: cancelled changes, and import jobs with the listens they have collected, stay stored here. An unfinished import writes nothing more to your repository while this server has no access. If you sign in again, what is left of it can continue, without the listens whose changes were cancelled. An import that had stopped for another reason, such as a rejected Last.fm connection, stays paused until you fix that and resume it under “Import history”. The server deletes its stored OAuth grant immediately, then makes one bounded attempt to ask the provider to revoke it. The provider may not confirm revocation, so a provider-side grant may remain active. Your provider may also still list the app; you can remove it there.

Removing access leaves your public records and this server's index as they are. It does not hide your account from public pages. Use “Stop indexing” separately if you also want that, and do it first: wait until your public profile says “Profile not found” before you remove access, because removing access signs you out and cancels a preference that has not been sent. An empty profile is not enough; it can also mean that your listens were deleted. The indexing line on the Settings page can be out of date when the setting was changed in another tab or on another device.

Afterwards every open tab of the browser is signed out, what the app kept there for your account (unsent drafts and the state of recent changes) is deleted, and the feed says once that access was removed. If the request fails, the page stays open, says that the removal is not confirmed and lets you try again. If your session had already ended, the page says so and that the removal is not confirmed, and deletes nothing in the browser: sign in again and repeat it unless you have removed access before.

## What neither action does

Neither action deletes records from your repository, from copies held by other servers, or from existing backups. Other people and services may already have copied public records. To remove a record from your repository, use your provider's repository tools; this still cannot remove other copies or backups.

The export is defined by [`GET /api/v1/users/{did}/export`](planning/API.md). The two account actions are separate in [ADR 0005 §5.7](adr/0005-local-node-host-and-compat-apis.md).
