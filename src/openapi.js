import { z } from 'zod';
import * as fields from './schemas.js';

const schema = item => {
  const { $schema, ...shape } = z.toJSONSchema(item, { io: 'input' });
  return shape;
};
const header = name => ({ in: 'header', name, required: true, schema: { type: 'string' } });
const json = schema => ({ 'application/json': { schema } });
const ref = name => ({ $ref: '#/components/schemas/' + name });

export function openapi(c) {
  const paths = {};
  function endpoint(method, path, summary, { body, example, response, headers = [], open, stream, code = 200 } = {}) {
    const parameters = [...path.matchAll(/{(\w+)}/g)].map(([, name]) => ({
      name, in: 'path', required: true, schema: { type: 'string' },
    }));
    const content = stream ? { 'text/event-stream': { schema: { type: 'string' } } } :
      json(response ? ref(response) : { type: 'object' });
    paths[path] = { [method]: {
      summary, parameters: [...parameters, ...headers], ...(open && { security: [] }),
      ...(body && { requestBody: { required: true,
        content: { 'application/json': { schema: schema(body), example } } } }),
      responses: {
        [code]: { description: stream ? 'SSE snapshot, status, assignment, location and eta' : 'Success', content },
        ...(code === 201 && { 200: { description: 'Idempotent replay', content } }),
        default: { description: 'Request failed', content: json(ref('Error')) },
      },
    } };
  }
  const near = { lat: 22.5726, lng: 88.3639 };
  const seed = { body: fields.seed, example: { riders: 2, restaurants: 1, customers: 1, near, rider_capacity: 2 } };
  if (c.evalEnabled) endpoint('post', '/api/eval/actors', 'Create evaluation actors and JWTs', { ...seed, open: true });
  endpoint('post', '/api/admin/actors', 'Admin · Provision actors', seed);
  endpoint('get', '/api/admin/ops', 'Admin · Active delays, online riders and order counts');
  endpoint('post', '/api/orders', 'Customer · Create an order', {
    body: fields.newOrder, code: 201, response: 'Order', headers: [header('Idempotency-Key')],
    example: { restaurant_id: 'restaurant-id', items: [{ name: 'Dal', quantity: 2, price: 120 }],
      delivery_location: { lat: 22.58, lng: 88.37 } },
  });
  endpoint('get', '/api/orders/{id}', 'Order participants · Read order and ETA', { response: 'Order' });
  endpoint('post', '/api/orders/{id}/status', 'Participant · Advance or cancel an order', {
    body: fields.transition, example: { status: 'ACCEPTED' }, response: 'Order',
  });
  endpoint('get', '/api/orders/{id}/track', 'Customer · Subscribe to live tracking', { stream: true });
  endpoint('post', '/api/payments/webhook', 'Provider · HMAC-SHA256 over timestamp, dot and raw JSON', {
    body: fields.payment, headers: [header('X-Signature')], open: true,
    example: { id: 'evt-1', type: 'payment.succeeded', data: { order_id: 'order-id', amount: 240 } },
  });
  endpoint('post', '/api/riders/{id}/location', 'Rider · Send a ping every five seconds', {
    body: fields.location, example: near,
  });
  endpoint('get', '/api/riders/{id}/offers', 'Rider · List pending offers');
  endpoint('post', '/api/riders/{id}/offers/{offerId}/accept', 'Rider · Accept within 30 seconds');
  endpoint('get', '/api/riders/{id}/route', 'Rider · Optimized stops and ETA');
  endpoint('post', '/api/support/ask', 'Customer · Ask about tracking or delays', {
    body: fields.question, example: { order_id: 'order-id', question: 'Why is it late?' },
  });
  endpoint('get', '/health', 'Database readiness', { open: true });
  return {
    openapi: '3.1.0', info: { title: 'Tomato Live', version: '1.0.0' }, paths,
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      schemas: {
        Order: schema(z.object({
          id: z.string(), total: z.number(), status: fields.transition.shape.status, paid: z.boolean(),
          rider_id: z.string().nullable(), customer_id: z.string(), restaurant_id: z.string(),
          created_at: z.string(), updated_at: z.string(),
        })),
        Error: schema(z.object({ error: z.object({ code: z.string(), message: z.string() }) })),
      },
    },
  };
}
