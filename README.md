# Tomato Live

A backend-only service built with Node.js, Express and the MongoDB driver. One process hosts the API, a durable dispatch worker and a server-sent events (SSE) gateway. Swagger UI is at [`/docs`](http://127.0.0.1:3000/docs). The OpenAPI 3.1 document is at [`/openapi.json`](http://127.0.0.1:3000/openapi.json).

## Run

Use Node 22.13+ and `npm ci`. For a disposable demo run `npm run local`. This uses an isolated one-member MongoDB replica set with evaluation actors enabled. It looks for an installed `mongod` or downloads one through mongodb-memory-server. Set `MONGOMS_SYSTEM_BINARY` to select an existing executable. Demo data disappears on exit.

For persistent data, use Atlas or a replica set supporting transactions, change streams and 2dsphere indexes. A standalone mongod cannot provide the required atomicity. Copy `.env.example` to `.env` only if no local configuration exists. Set `MONGODB_URI` and a database name in the URI or `MONGODB_DB`. Generate `JWT_SECRET` with `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`. Start with `npm start`. Check `GET /health`.

| Setting | Purpose |
| --- | --- |
| `ENABLE_EVAL=true` | Enables the unauthenticated actor fixture. Defaults to false. Only enable for grading or a demo. |
| `WEBHOOK_SECRET` | Set to `whsec_aiopen_r2_test` for evaluation. Use a private value outside evaluation. |
| `HOST`, `PORT` | Defaults to loopback and 3000. Set HOST to `0.0.0.0` in a container. |
| `DISPATCH_RADIUS_M`, `MAX_RADIUS_M` | Local and maximum search radii, default 5000 and 10000 metres. |
| `TRUST_PROXY_HOPS` | Defaults to 0. Configure only for a known reverse proxy path. |

### Docker deployment

```sh
docker build -t tomato-live .
docker run --rm --env-file .env -e HOST=0.0.0.0 -p 3000:3000 tomato-live
```

The image includes production dependencies, the API and the admin token command. Supply secrets at runtime. Provide network access to the MongoDB cluster. Terminate TLS at the host, disable response buffering on tracking paths, and allow connections longer than the ten-second SSE heartbeat. Use the same JWT and webhook secrets across replicas. Keep evaluation instances separate from production.

## Exercise a complete order

Use JSON and `Authorization: Bearer <token>` on authenticated requests. For a scripted flow, see [scripts/client.js](scripts/client.js) and [scripts/simulate.js](scripts/simulate.js). All failures have the shape `{"error":{"code":"...","message":"..."}}` with optional validation fields. Authentication failures use 401, access violations 403, missing orders 404, conflicts 409, invalid input 422 and rate limits 429.

1. Call `POST /api/eval/actors` with the following fixture. Each actor has an `id` and a 24-hour JWT in `token`. Riders also have `capacity`. Customers and restaurants use `near` as their default position. Each rider must ping before becoming eligible.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":22.5726,"lng":88.3639},"rider_capacity":2}
```

2. As the rider, send `POST /api/riders/:id/location` every five seconds with `{"lat":22.573,"lng":88.364}`.
3. As the customer, send `POST /api/orders` with a unique `Idempotency-Key` header and the following body. Use the restaurant ID returned by the fixture.

```json
{
  "restaurant_id": "restaurant-id",
  "items": [{"name":"Dal","price":120,"quantity":2}],
  "delivery_location": {"lat":22.58,"lng":88.37}
}
```

The order starts at PLACED with `paid=false`. Save its `id` and `total`. The customer's JWT supplies the customer ID. A unique customer/key index prevents duplicates even under simultaneous requests. Identical retries return 200 with `Idempotency-Replayed: true`. Changing the request under the same key returns 409. In this mock checkout, item prices or an explicit total come from the caller. Amounts use decimal currency units with at most two fractional digits and are stored as integer cents. Production checkout should use a server-owned price catalogue.

4. Post the signed payment. The following Node example works against the local demo. Sign the precise UTF-8 bytes sent over HTTP.

```js
import { createHmac, randomUUID } from 'node:crypto';
const t = Math.floor(Date.now() / 1000);
const body = JSON.stringify({
  id: randomUUID(), type: 'payment.succeeded',
  data: { order_id: 'replace-with-order-id', amount: 240 }
});
const secret = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const v1 = createHmac('sha256', secret).update(t + '.' + body).digest('hex');
const response = await fetch('http://127.0.0.1:3000/api/payments/webhook', {
  method: 'POST', body,
  headers: { 'Content-Type': 'application/json', 'X-Signature': 't=' + t + ',v1=' + v1 }
});
console.log(response.status, await response.json());
```

The server checks the HMAC with a constant-time comparison and enforces a five-minute timestamp window. A transaction writes the unique event ID and the exact-amount payment to a PLACED order. Replays and second payments return 409 with no additional effect. Payment unlocks restaurant acceptance.

5. Send `POST /api/orders/:id/status` as the owning restaurant, first with `{"status":"ACCEPTED"}`, then `{"status":"READY"}`.
6. Poll `GET /api/riders/:id/offers` as the rider. Each item in `offers` has an `offer_id`, `order_id`, `expires_at`, pickup and distance. Call `POST /api/riders/:id/offers/:offerId/accept` within 30 seconds. Acceptance attaches `rider_id` and leaves the order READY.
7. As the assigned rider, use the same status endpoint to send PICKED_UP and then DELIVERED. Fetch `GET /api/riders/:id/route` for the remaining stop order, predicted times and estimated metres saved. Use `GET /api/orders/:id` as a participant for current state and history.

| Current | Next | Allowed actor |
| --- | --- | --- |
| PLACED | ACCEPTED | Owning restaurant after payment |
| ACCEPTED | READY | Owning restaurant |
| READY | PICKED_UP | Assigned rider |
| PICKED_UP | DELIVERED | Assigned rider |
| PLACED | CANCELLED | Customer or owning restaurant |
| ACCEPTED | CANCELLED | Owning restaurant |
| READY | CANCELLED | Admin only |

Admins can perform any listed transition subject to the same payment and assignment requirements. DELIVERED and CANCELLED are terminal. Cancellation can include `reason`. Refunds are outside the mock payment contract.

## Live tracking and support

Subscribe as the customer or admin. For instance, in a shell with the relevant environment variables set, run

```sh
curl -N -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

The stream sends `snapshot`, `status`, `assignment`, `location` and `eta` events. Each data frame includes `id`, `status`, `paid`, `rider_id`, `rider_location`, `eta_seconds` and `eta_at`. Reconnect to get a fresh snapshot. Slow clients coalesce updates. A single MongoDB change stream per process fans out by order and rider. On a stream failure, connected subscriptions fall back to polling. Terminal events have no rider coordinates and close the stream.

ETA before assignment uses remaining preparation and a five-minute pickup allowance. After assignment it uses the actual route from the latest rider position, a 1.25 road-distance multiplier, 5.5 m/s, 90 seconds per pickup and 45 per delivery. For two orders the planner searches every legal pickup/drop sequence. Larger capacities use the nearest feasible stop. Customers only receive their own ETA. Stale rider positions suppress ETA and coordinates. Estimates do not include live road traffic.

`POST /api/support/ask` accepts `{"order_id":"...","question":"Why is it late?"}` or `"Where is my order?"`. A small local Naive Bayes classifier selects the tracking or delay tools. The order lookup enforces ownership before returning facts. Response text is rendered from those facts, with `tool_calls` and a structured delay code where applicable. The model has a narrow English vocabulary and needs no external key. Unknown causes remain unknown.

Run `npm run admin` against the persistent configuration for an admin bearer token. Keep this token private. `POST /api/admin/actors` provisions the same actor shapes when evaluation is disabled. `GET /api/admin/ops` reports counts, online riders and delay reasons for the 1,000 oldest active orders.

## Concurrency and scaling

- **Durable queue.** READY and the embedded `dispatch.due` job are one MongoDB write. The request does no rider selection. Workers claim due jobs with an atomic update and a 15-second lease. A crashed worker's job becomes eligible again. Every worker update checks its lease.
- **Single assignment.** Only one live offer fits on an order. Reserving a slot on the rider and writing the offer on the order commit together. The rider update requires the current slot count to be below capacity. A lost lease aborts the entire transaction. Acceptance matches the rider, offer, READY state, unassigned order and unexpired deadline. Concurrent writers retry against the current state.
- **Late accepts.** The acceptance endpoint rejects expired offers with 409 even before cleanup. The worker releases the reservation and records the tried rider atomically. It tries the next nearest eligible rider, then starts another round after exhausting the candidates. Accepted slots persist through pickup until delivery or cancellation.
- **Position writes.** Each rider has one upserted GeoJSON Point in longitude/latitude order. A 2dsphere index serves nearest-first searches. Server receipt time determines freshness. Queries exclude silent riders at 60 seconds, independently of the one-day TTL cleanup. A rider who goes offline after accepting remains assigned. Ops can investigate a stale signal without creating a second assignment.
- **Surge and limits.** If no free local rider is found, five waiting jobs trigger immediate radius expansion. Other jobs expand after five seconds. The configured maximum is a hard search limit. Token buckets isolate riders, customers and routes. Anonymous routes use the client IP. Limits are per process and need a shared gateway for global quotas.

## Verification

```sh
npm test
npm run simulate
```

Tests and the simulator create isolated replica sets, ignoring the configured Atlas database. The simulator defaults to 200 orders and 100 moving riders with a five-second ping interval. Set `ORDERS=300`, `RIDERS=100` or `ARRIVAL_MS=0` for a burst. Setting `SIM_BASE_URL` explicitly sends real requests to that service and leaves fixtures in its database. Use only an isolated evaluation instance.

On Windows PowerShell, reproduce the 300-order run with

```powershell
$env:ORDERS = '300'
npm.cmd run simulate
```

A measured local run with 150 ms between arrivals completed 300 deliveries in 57.5 seconds with 100 riders, 1,200 pings, a maximum load of two, zero duplicate assignments and zero capacity violations. The 95th percentile READY-to-accept time was 2.375 seconds including simulator polling. These numbers describe a local test on a single MongoDB replica member. Hosted latency and sustained production capacity need separate measurement.
#   t o m a t o - l i v e  
 