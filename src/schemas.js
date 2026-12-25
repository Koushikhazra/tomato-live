import { z } from 'zod';

const id = z.string().trim().min(1).max(100);
const amount = z.number().positive().max(10_000_000)
  .refine(n => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Use at most two decimal places');

export const coordinate = z.object({
  lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
});
export const location = coordinate.extend({
  heading: z.number().min(0).max(360).optional(),
  speed: z.number().min(0).max(150).optional(),
});
const count = z.number().int().min(0).max(500);
export const seed = z.object({
  riders: count, restaurants: count, customers: count, near: coordinate,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});
const item = z.object({
  id: id.optional(), item_id: id.optional(), name: id.optional(),
  quantity: z.number().int().min(1).max(1000).optional(),
  qty: z.number().int().min(1).max(1000).optional(),
  price: amount.optional(), unit_price: amount.optional(),
});
export const newOrder = z.object({
  restaurant_id: id, customer_id: id.optional(),
  items: z.array(item).min(1).max(100).optional(), total: amount.optional(),
  delivery_location: coordinate.optional(), dropoff: coordinate.optional(),
  delivery_address: z.union([coordinate, z.string().trim().min(1).max(500)]).optional(),
}).refine(o => o.items || o.total, 'Provide items or total');
export const transition = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().trim().min(1).max(300).optional(),
});
export const payment = z.object({
  id, type: z.literal('payment.succeeded'), data: z.object({ order_id: id, amount }),
});
export const question = z.object({
  order_id: id, question: z.string().trim().min(1).max(500),
});
export const key = z.string().trim().min(1).max(128);
export const cents = value => Math.round(value * 100);
