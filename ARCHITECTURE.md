# How Tomato Live dispatches an order

I kept the API, dispatch worker and tracking gateway in one Node.js process. They share MongoDB, but each has a different job. The HTTP handler records that the food is ready. The worker finds a rider. The gateway tells the customer what changed.

The decision that shaped the rest of the design was where to put the queue. If I saved `READY` and then published a job separately, a crash between those writes could leave an order waiting forever. Here the job lives inside the order document. MongoDB saves `status` and `dispatch.due` in the same update.

```mermaid
flowchart LR
    C[Customer] -->|Place order| API[Express API]
    P[Payment provider] -->|Signed webhook| API
    R[Restaurant] -->|Mark ready| API
    D[Rider] -->|GPS, offers, acceptance| API
    API -->|Read and write| DB[(MongoDB)]
    W[Dispatch worker] -->|Claim jobs and reserve slots| DB
    DB -->|Change stream| G[Tracking gateway]
    G -->|SSE| C
```

## Two different kinds of acceptance

The restaurant accepts a paid order. Later a rider accepts an offer to deliver it. I keep those actions separate so the customer can tell whether the kitchen is still preparing the food or the food is waiting for pickup.

| From | To | Who can make the change |
| --- | --- | --- |
| `PLACED` | `ACCEPTED` | Owning restaurant after payment |
| `ACCEPTED` | `READY` | Owning restaurant |
| `READY` | `PICKED_UP` | Assigned rider |
| `PICKED_UP` | `DELIVERED` | Assigned rider |
| `PLACED` | `CANCELLED` | Customer or owning restaurant |
| `ACCEPTED` | `CANCELLED` | Owning restaurant |
| `READY` | `CANCELLED` | Admin only |

Admins can make any listed transition. Payment and assignment checks still apply. Delivery and cancellation are terminal. Rider acceptance sets `rider_id` and appends `ASSIGNED` to the history while the status stays `READY`.

### Retries at checkout

[orders.js](src/orders.js) uses a unique index on `(customer_id, key)`. Two customers can use the same idempotency key. If one customer retries the same request, the API returns the existing order. A different payload under that key gets `409 KEY_REUSED`. The database index also covers two requests that arrive before either has finished inserting.

[payments.js](src/payments.js) reads the raw body before Express parses JSON. The provider sends an event like this one.

```json
{"id":"evt-1","type":"payment.succeeded","data":{"order_id":"order-1","amount":240}}
```

The header is `X-Signature: t=<unix_seconds>,v1=<hex_digest>`. The digest is HMAC-SHA256 over the timestamp, a literal dot and the exact body bytes. Even a change in whitespace affects the signature. The server checks the five-minute tolerance and compares the digests in constant time.

A transaction inserts the event ID and marks the matching unpaid `PLACED` order paid. The amount must match in integer cents. Both the event ID and the payment's order ID are unique. Replaying an event or sending a second payment under another ID returns 409. An amount mismatch rolls back the event insert too.

## What happens when an order becomes ready

[dispatch.js](src/dispatch.js) runs four asynchronous polling loops by default. Each uses `findOneAndUpdate` to claim a due, unassigned `READY` order. The query sorts by the due time and then the time the food became ready.

A claim writes a random lease ID and moves the next due time 15 seconds ahead. If a worker dies, another loop can reclaim the job after that deadline. If the first worker resumes after a second worker has claimed it, the old lease ID no longer matches.

The worker uses `$geoNear` to look for riders near the restaurant. It skips stale positions, riders already tried in this round and riders with no spare capacity. The default search starts at 5 km. It expands to 10 km after five seconds, or immediately after an unsuccessful local search if at least five orders are waiting without offers. That backlog count covers the whole service. A neighbourhood with heavy demand can therefore widen searches elsewhere in the city.

### Two orders, one free slot

Suppose a rider can carry two orders and already has order A. Two workers independently select that rider for B and C. Both searches can legitimately see one free slot.

1. The worker for B starts a transaction. It checks the position again and adds B to the rider's `slots` only if B is absent and the array length is below `capacity`.
2. It writes B's offer only if B still belongs to its lease, has no rider and has no other offer. If that write fails, the transaction rolls back the slot reservation.
3. If B commits first, C's conditional update sees a full rider, either immediately or after a transaction retry. C goes back into the queue.

This is why I count pending offers against capacity. A rider can briefly have an empty space that another order can't use, but each offer represents a slot the rider can actually accept.

### One order, two acceptance requests

An order has one embedded offer. The acceptance update matches the offer ID, authenticated rider, `READY` status, empty `rider_id` and an expiry strictly later than the current time. The rider must also have a fresh position.

The first successful update assigns the rider and removes both `offer` and `dispatch`. A second request can't match that offer anymore. The reservation stays in `slots` until delivery or cancellation, so acceptance doesn't increment the load twice.

### What if the rider taps Accept at 31 seconds?

The server rejects the request with `409 OFFER_UNAVAILABLE` even if the worker hasn't removed the expired offer yet. The acceptance endpoint checks the deadline itself.

At expiry the worker removes the offer, frees the slot and records the rider in `dispatch.tried` in one transaction. It then searches again. Once there are no eligible candidates left, it clears the tried list and waits before starting another round. This lets an order recover when only one rider is nearby.

The 15-second worker lease and the 30-second offer deadline protect different things. Once the worker has issued an offer, the next due time is the offer expiry.

## Location writes and live tracking

[actors.js](src/actors.js) keeps one position document per rider. Each ping updates a GeoJSON point in `[longitude, latitude]` order and records server receipt time. The write filter prevents an older server timestamp from overwriting a newer one.

At one ping every five seconds, 100 online riders generate about 20 writes per second. At 10,000 riders that becomes 2,000 writes per second before counting index updates or tracking reads. These are estimates from the ping interval.

| Collection | What matters for this workload |
| --- | --- |
| `positions` | Rider ID for upserts, `2dsphere` for proximity, one-day TTL for cleanup |
| `actors` | One rider document holds capacity and reserved order IDs |
| `orders` | Due-time index for dispatch, unique offer ID, rider/status index for active routes |
| `payments` | Unique event ID and order ID for replay protection |

The 60-second offline rule comes from the query on `seenAt`. TTL cleanup can happen much later. If an assigned rider goes silent, the order stays assigned, the customer stops seeing stale coordinates and the ETA becomes unavailable. Losing a GPS signal alone doesn't tell me whether the rider still has the food.

### Why SSE

Riders already send positions over HTTP. The customer's tracking connection only needs to receive updates, so I used server-sent events. There is no separate socket server to deploy.

[tracking.js](src/tracking.js) opens one MongoDB change stream per process. An order update wakes subscribers for that order. A position update wakes subscribers following that rider. The gateway checks ownership, reads the latest state and sends a complete snapshot of the customer's order.

A slow connection can skip intermediate positions. The gateway keeps one pending refresh while the socket is blocked. Reconnecting gives the current state without replaying every GPS point. The gateway also refreshes quiet connections roughly every ten seconds. If the change stream fails, active connections fall back to polling every second. That fallback can become expensive with many subscribers.

### Two deliveries on one route

[routes.js](src/routes.js) builds pickup and delivery stops from the rider's active orders. For two orders awaiting pickup there are six valid sequences where each pickup precedes its delivery. I check all six and choose the shortest total distance from the latest GPS point. Once an order is picked up, only its delivery stop remains. Larger batches use the nearest feasible next stop.

For example, if A and B share a restaurant, picking up both before leaving can save a return trip. The rider sees the full route. Customer B sees an ETA that includes the time spent at earlier stops without seeing customer A's address.

Travel time uses straight-line distance multiplied by 1.25, a speed of 5.5 m/s, 90 seconds per pickup and 45 seconds per delivery. Before assignment the estimate includes a five-minute pickup allowance and, while the restaurant is preparing the order, up to ten minutes of prep time. These are assumptions. The service has no live traffic feed.

## Support and operations

[support.js](src/support.js) uses a small local Naive Bayes classifier to distinguish tracking questions from delay questions. The request supplies the order ID separately. The tools check access, read the order and calculate tracking details. A delay question also runs `classify_delay`.

For example, after 15 minutes in `ACCEPTED`, the service can report that the restaurant hasn't marked the order ready. It has no evidence about a kitchen problem or traffic. The response includes the tool names and, for delay questions, a reason code. The admin endpoint applies the same rules to the 1,000 oldest active orders by last update.

## What I'd change next

- **Measure tracking reads under load.** Every subscriber currently triggers its own route lookup. I'd test many simultaneous SSE clients and share route calculations for subscribers following the same rider if those reads become the bottleneck.
- **Improve the ETA.** I'd compare predictions with actual pickup and arrival times before tuning the travel model. The shortest route for a rider can still keep the first customer waiting too long.
- **Harden checkout and access controls.** The mock checkout accepts caller-supplied prices. A real checkout needs a server-owned menu and a refund flow. Rate limits are local to each process, so multiple instances would need a shared limit.

The [integration tests](test/api.test.js) cover the race conditions above. The expiry test moves the stored deadline into the past before running cleanup. That specifically checks the gap where an old offer still exists in MongoDB but can no longer be accepted.
