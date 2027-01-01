# LastUnit

**[Try the live simulator](https://lastunit.aayushsingla456.workers.dev/) · [Play a recorded run](https://lastunit.aayushsingla456.workers.dev/?replay) · [Aayush Singla](https://aayush-portfolio-website.netlify.app/#work)**

What happens when 500 shoppers try to buy the last pair of shoes? Run the race, advance the clock by 30 seconds and confirm the new holder. Then try a database outage with and without a queued confirmation. Expand the timeline entries to see how the server decided.

![LastUnit dashboard after the first production race](docs/dashboard.jpg)

## Why the item cannot sell twice

One run has one inventory writer. It commits a versioned result, its events and the simulated notification together in SQLite. A matching sequence replay returns the committed ledger. A sequence gap fails closed. The admission object writes each command and schedules recovery before calling the processor. A later command cannot overtake a pending one.

```mermaid
flowchart LR
  UI[Browser] --> API[TypeScript Worker]
  API --> B[Daily budget]
  API --> R[Run Durable Object]
  R <--> Q[(SQLite receipts, clock and snapshots)]
  R --> P[Processor Worker entrypoint]
  P --> I[Inventory Durable Object]
  I <--> S[(SQLite tickets, ledger, events and outbox)]
  R --> A[Alarm]
  A --> R
  UI --> F[Static replay]
```

- **Admission** assigns the command sequence and time at the run object. A 30-second hold accepts a matching receipt strictly before its deadline. A 29.850 s receipt wins even after delayed processing. At 30.000 s the next shopper wins a fresh hold. Browser clocks never decide.
- **Processing** uses a Worker service entrypoint in the same deployment. A race submits 500 internal reservation calls in groups of up to 32. The inventory object assigns admission positions once per ticket. Shopper numbers represent those positions. The hold clock starts after the last group. FIFO promotion advances one pointer through the remaining positions.
- **Persistence** uses the synchronous key-value interface on SQLite-backed Durable Objects. The admission log, pending job, recovery receipt, alarm and cached snapshot survive process restarts. The inventory transaction uses one aggregate per run and separate ticket and event records. No external broker is required.
- **Scope** is one fictional SKU per visitor. Faults target a single run and replace its scenario. The inbox is simulated. There is no payment, real email, user account or cross-product transaction.

## Failure matrix

| Control | Expected outcome |
| --- | --- |
| Traffic spike | One hold and 499 waiting after 500 attempts |
| Duplicate confirm | One sale and one inbox entry |
| Worker crash | Replaying a committed command after a lost acknowledgement keeps one sale |
| Database outage | A durable timely receipt wins on recovery. Without it the next shopper receives 30 seconds |
| Notification failure | Only delivery retries. Exhaust three attempts to expose manual retry |
| Late checkout | A confirmation exactly at expiry loses and shopper 2 gets the hold |

## Run locally

Use Node 22.21 or newer, npm and Chrome. No account or credentials are needed for local simulation.

```sh
npm ci
npm run check
npm test
npm run test:local
npm run test:restart
npm run dev
```

The isolated suite starts a fresh local Wrangler database for each group. It covers request conflicts, session isolation, natural expiry, all six fault modes, quotas and browser interaction at 320, 390, 768 and 1440 pixels. The restart suite stops the runtime mid-fault and reopens the same disk state. To refresh the recording, run `node tests/record.mjs` against a clean dev server on port 8787. The script removes session IDs, request UUIDs and tokens before writing the seven frames.

## HTTP interface

Send JSON with a new UUID v4 `requestId` on every POST. Use the returned `token` as a Bearer token for that run. Keep it in session storage. On a transport error, read the snapshot and retry the same ID and payload if necessary. Changing the payload under an existing ID returns 409. Snapshot events use monotonic sequence numbers.

| Method and path | Additional fields |
| --- | --- |
| POST /api/runs | None. Returns id and token |
| GET /api/runs/:id | Current snapshot, simulated clock, event cursor and metrics |
| GET /api/runs/:id/events?after=0 | Up to 100 events after the supplied cursor |
| POST /api/runs/:id/race | count of 2 or 500 |
| POST /api/runs/:id/advance | ms from 1 through 120000 |
| POST /api/runs/:id/confirm | holdId |
| POST /api/runs/:id/faults | kind of traffic, duplicate, crash, outage, notification or late. Optional queue for outage or exhaust for notification |
| POST /api/runs/:id/retry | Retry an exhausted delivery |
| POST /api/runs/:id/reset | Replace the session and invalidate its controls |

## Measurements and hosting

The first production Chrome check observed 444 attempts/s with 32 concurrent internal calls. The bundled local replay recorded 500 attempts in 640 ms. These figures describe individual simulations. They include scheduling and coordination and do not predict public HTTP capacity. Recovery measures retry start to inventory processing, excluding the simulated outage.

The [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) include separate account-wide limits for CPU, requests and storage. A 500-shopper run issues 500 ticket calls in 16 groups, with up to two application writes per new ticket plus receipts, events, scheduling and cleanup. The app budgets 3,200 units per race, 320 per small scenario, 100 per start or reset and 40 per clock advance. The daily guard is 60,000 units globally and 14,000 per hashed visitor address. These are conservative application estimates, independent of Cloudflare billing counters. Shared addresses share an allowance.

Runs expire after 15 minutes. Budget data expires after two days. Static assets include a separate replay that works with the API blocked. Use `?replay` to skip the API entirely. The demo never enables a paid plan. Live availability depends on remaining account capacity.

## Release

Review `wrangler.jsonc` and choose your own Worker name before deploying a fork. Authenticate with `npx wrangler login`, run `npx wrangler deploy --dry-run` and deploy with `npm run deploy`. Test the public URL with `node tests/browser.mjs https://your-worker.example`. This consumes one live race. Keep the previous Worker version for rollback and preserve the SQLite class migration history.
