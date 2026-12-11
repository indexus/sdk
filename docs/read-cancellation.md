# Read lifetime

`Network.readBlocks`, `readZone` and `readRecords` (with or without
`cache`) accept `{signal, timeoutMs}` options.
The default total deadline is 15 seconds, including queueing and redirects.
Each HTTP request also keeps its own 15-second timeout (30 seconds for
`GET /records`).

A shared read owns its transport controller. Each caller joins independently.
Canceling one caller rejects only that caller; the transport is aborted once
all consumers leave. Batched `/blocks` requests follow the same rule. A
request already sent cannot discard individual zones while another consumer
needs its answer. Queued requests without consumers never reach the server.

Cancellation preserves cached data and peer knowledge. Late results from an
aborted transport do not populate the cache. A deadline is not evidence that a
peer left. No write operation is covered by these read cancellation scopes.

The heat worker (`src/map/heat/worker.js`) gives each batch of zones
it asks for its own controller and aborts the batches the view no longer
needs. Blocks already in the store remain intact. Hidden maps and leaving the sum surface
cancel the traversal; returning restarts an incomplete traversal. Point record
reads stay alive across zooms while their geographic prefixes still intersect
the viewport; offscreen prefixes are canceled. Nearby search uses a separate
scope canceled when hidden or leaving Nearby.

Tests: `npm test`, particularly `src/network/cancellation.test.mjs` and
`src/api/cancellation.test.mjs` (real HTTP disconnects).
