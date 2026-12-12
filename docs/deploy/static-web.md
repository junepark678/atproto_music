# Standalone static web Fetch runtime

`npm run build:static-web` generates `web/public/_headers`, builds the ordinary SPA into `web/dist`, then bundles the adapter at `web/runtime/_worker.js`. The adapter output is deliberately outside `web/dist`: the Node server continues to load only the ordinary site directory. The bundle embeds an exact allowlist of files found in the completed SPA build and the parsed `_headers` policy; it cannot expose the adapter, `_headers`, `_redirects`, or files added later to a generic asset store.

A host can import the built module and provide two explicit bindings:

```ts
import runtime from './web/runtime/_worker.js';

export default {
  fetch(request: Request) {
    return runtime.fetch(request, {
      ASSETS: { fetch: (assetRequest) => staticSite.fetch(assetRequest) },
      API: { fetch: (apiRequest) => nodeApi.fetch(apiRequest) },
    });
  },
};
```

`ASSETS.fetch` must implement exact-path lookup and return 404 for a missing file; the runtime performs the SPA fallback using the bundled route table. The API binding is trusted and selected by host configuration, never by request input. It must honor `redirect: 'manual'`; the runtime itself also never follows API or asset redirects. Routed API requests preserve public URL, method, query, cookies, authorization and body while stripping forwarded/proxy/hop-by-hop metadata (including headers named by `Connection`). Static requests carry no caller headers or query. API responses are `no-store`, including CDN cache override headers; static responses receive the generated `_headers` rules even when the asset binding ignores that file. HEAD responses always have no body.

The runtime rejects `/internal` before dispatch and routes `/api/`, `/health/`, `/oauth/`, `/2.0`, `/2.0/`, `/1/`, `/audioscrobbler/`, and `GET`/`HEAD /?hs=true` to the API binding. API misses never reach the SPA. Static paths must pass the shared Node/Rust path policy and be either an exact manifest file or a known SPA route. The Fetch `Request` URL may already have normalized raw dot segments before the adapter receives it. A host requiring the Node host's raw-target guarantees must reject or preserve such targets at its HTTP boundary.

This is an importable host adapter, not a production deployment claim. A later roadmap slice can add scheduled jobs and authoritative on-demand data refreshes behind explicit host bindings, with separate acceptance for timing, retries, freshness, and failure behavior.

The public origin remains `https://music.214510.xyz`. The host must route all public requests through this adapter, keep the runtime module private, and supply a trusted API service that understands that public origin. Forwarded client IP headers are discarded: rate limiting must use trusted platform metadata through a separately reviewed adapter, not an attacker-supplied address. Bindings must enforce their own deadlines and honor manual redirect handling. The bridge does not remove the existing API's database, credentials, or background-process requirements; replacing those with event-triggered ingestion, scheduled reconciliation/retry jobs, and an on-demand authoritative data service is future work.

Offline verification for this slice: `npm run typecheck`; `vitest run --project web web/test/static-entry.test.ts --project worker-node worker/test/node/static-assets.test.ts worker/test/node/dispatch.test.ts` (14 tests); two repeated `npm run build:static-web` outputs compared byte-for-byte. The corpus imports the emitted module and covers exact-file SPA delivery, trusted routing, credentials, POST bodies, redirects, unsafe/reserved paths, HEAD, outage/missing bindings and per-user no-store responses. These are Node-hosted Fetch tests, not acceptance on a deployed provider. The full Node acceptance gate and live migration gates were not rerun or waived.
