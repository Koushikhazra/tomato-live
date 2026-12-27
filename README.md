# Tomato Live

Tomato Live handles the part of a food order between checkout and delivery. A restaurant marks the food ready, a worker offers it to a nearby rider, and the customer can follow the delivery over a live HTTP connection.

The tricky case for me was a rider with one free slot and two restaurants marking orders ready at the same time. I reserve the slot when I send the offer. That way both restaurants can't get a yes from the same rider for that last slot. [ARCHITECTURE.md](ARCHITECTURE.md) walks through the race and what happens if the rider never responds.

I used Node.js, Express and MongoDB. There is no frontend. Swagger UI is available at [`/docs`](http://127.0.0.1:3000/docs) and the OpenAPI document is at [`/openapi.json`](http://127.0.0.1:3000/openapi.json).

## Run it locally

With Node.js 22.13 or newer, run these commands from the project root.

```sh
npm ci
npm run local
```

This starts the API and a temporary MongoDB replica set. You can skip the Atlas setup for this demo. The first run may download MongoDB if it can't find a local `mongod`. You can also set `MONGOMS_SYSTEM_BINARY` to the executable path.

Open [`/health`](http://127.0.0.1:3000/health). A successful database ping returns `{"status":"ok"}`. The root path `/` returns 404. Stopping the demo clears its data.

## Try one delivery

I use the same [HTTP client](scripts/client.js) for this example and the simulator. Leave the demo running, open a second terminal in the project folder, type `node` and paste the following into the Node REPL.

```js
const { client } = await import('./scripts/client.js')
const api = client('http://127.0.0.1:3000', 'whsec_aiopen_r2_test')
const near = { lat: 22.5726, lng: 88.3639 }
const actors = await api.ok('/api/eval/actors', {
  body: { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2, near }
})
const [rider] = actors.riders
const [customer] = actors.customers
const [restaurant] = actors.restaurants
const destination = { lat: 22.58, lng: 88.37 }
await api.ping(rider, near)
const order = await api.ready(customer, restaurant, destination)
console.log(order.id, order.status, order.total)
```

`api.ready` creates an order, signs the mock payment webhook and sends the restaurant's `ACCEPTED` and `READY` updates. The worker picks up the order asynchronously. Wait a second, then run the next block in the same REPL.

```js
const [offer] = await api.offers(rider)
await api.accept(rider, offer)
await api.status(rider, order, 'PICKED_UP')
await api.ping(rider, { lat: 22.576, lng: 88.367 })
await api.ok('/api/orders/' + order.id, { actor: customer })
```

Check `rider_location` and `eta_seconds`. To finish the delivery, run `await api.status(rider, order, 'DELIVERED')`. If you miss the 30-second offer window, send another ping and fetch a fresh offer. The old offer ID won't work.

## API notes

Use `Authorization: Bearer <token>` for authenticated requests. The evaluation endpoint returns a separate 24-hour JWT for each actor. In Swagger, use **Authorize** with the token of the actor making the request.

| Method and path | Who calls it | Details |
| --- | --- | --- |
| `POST /api/eval/actors` | Evaluation client | Creates test actors when `ENABLE_EVAL=true` |
| `POST /api/orders` | Customer | Requires `Idempotency-Key`. Returns `id`, `status` and `total` |
| `POST /api/payments/webhook` | Mock payment provider | Requires `X-Signature` over the raw request body |
| `POST /api/orders/:id/status` | Order participant or admin | Send a status such as `{"status":"READY"}` |
| `GET /api/orders/:id` | Order participant or admin | Returns the order, history and ETA |
| `POST /api/riders/:id/location` | Rider | Send `lat` and `lng` every five seconds |
| `GET /api/riders/:id/offers` | Rider | Lists unexpired offers |
| `POST /api/riders/:id/offers/:offerId/accept` | Rider | Accepts an offer addressed to this rider |
| `GET /api/riders/:id/route` | Rider | Pickup and drop-off sequence with estimated times |
| `GET /api/orders/:id/track` | Customer or admin | Server-sent events (SSE) |
| `POST /api/support/ask` | Customer or admin | Send `order_id` and `question`, e.g. "Why is it late?" |
| `GET /api/admin/ops` | Admin | Online riders, order counts and delay reasons |
| `POST /api/admin/actors` | Admin | Creates actors without enabling the public evaluation endpoint |

For live tracking, use the customer's token and order ID while the order is active. On Windows use `curl.exe` if PowerShell aliases `curl`.

```sh
curl -N -H "Authorization: Bearer CUSTOMER_TOKEN" http://127.0.0.1:3000/api/orders/ORDER_ID/track
```

The first event is a `snapshot`. Subsequent events are `status`, `assignment`, `location` or `eta`. Each event contains the current state. The connection closes on delivery or cancellation.

Errors use `{"error":{"code":"...","message":"..."}}`. Validation errors also include a `fields` array. A `409` on an expired offer means the rider should fetch the current offers.

## Tests and simulator

```sh
npm test
npm run simulate
```

The [integration tests](test/api.test.js) exercise the HTTP API against a real temporary replica set. The simulator defaults to 200 orders and 100 moving riders. To repeat the larger run in PowerShell, use

```powershell
$env:ORDERS = '300'
npm run simulate
```

In one local run, 100 riders completed 300 deliveries in 57.5 seconds. There were 1,200 location pings, zero duplicate assignments and no rider carried more than two orders. The 95th percentile from `READY` to acceptance was 2.375 seconds, including the time riders spent polling for offers.

I spaced arrivals 150 ms apart for that run. Set `ARRIVAL_MS=0` for a burst. These figures are from a single local MongoDB replica member. I haven't measured the same load on Render.

By default the simulator runs in isolation. Setting `SIM_BASE_URL` sends requests to that server and leaves test data in its database. Use a dedicated evaluation database for this.

## Persistent setup and deployment

For Atlas or a local replica set, copy [`.env.example`](.env.example) to `.env` if you don't already have one. A standalone MongoDB instance lacks the transactions and change streams this app uses.

| Variable | Value |
| --- | --- |
| `MONGODB_URI` | Connection string for the replica set or Atlas cluster |
| `MONGODB_DB` | Optional database name override, e.g. `tomato_live` |
| `JWT_SECRET` | A private random value of at least 32 characters |
| `ENABLE_EVAL` | `true` for evaluation only. Defaults to `false` |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` for grading. Use a private secret of at least 16 characters otherwise |
| `HOST` | Defaults to `127.0.0.1`. Use `0.0.0.0` on Render |
| `PORT` | Defaults to `3000` locally. Let Render supply it |
| `DISPATCH_RADIUS_M` / `MAX_RADIUS_M` | Default search radii of 5,000 and 10,000 metres |
| `TRUST_PROXY_HOPS` | Defaults to 0. Set according to your reverse proxy setup |

Start with `npm start`. Run `npm run admin` with the same configuration to issue an admin token. Keep both the token and `.env` private.

I deployed the API as one Render web service using the Node runtime, `npm ci` for the build and `npm start` for startup. The setting that tripped me up was `HOST`. The logs showed the app listening on port 3000, but Render couldn't reach it until I set `HOST=0.0.0.0`. I use `/health` to check the deployment.

For Docker, run the following with the default local port.

```sh
docker build -t tomato-live .
docker run --rm --env-file .env -e HOST=0.0.0.0 -p 3000:3000 tomato-live
```

Keep the public actor fixture and shared webhook secret confined to an evaluation instance. Anyone with access to that instance can create test accounts and sign mock payments.
