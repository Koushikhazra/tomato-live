import { z } from 'zod';

const settings = z.object({
  MONGODB_URI: z.string().regex(/^mongodb(\+srv)?:\/\//),
  MONGODB_DB: z.string().min(1).optional(),
  JWT_SECRET: z.string().min(32).refine(s => !s.startsWith('replace-')),
  WEBHOOK_SECRET: z.string().min(16),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('127.0.0.1'),
  ENABLE_EVAL: z.enum(['true', 'false']).default('false'),
  DISPATCH_RADIUS_M: z.coerce.number().min(100).max(50000).default(5000),
  MAX_RADIUS_M: z.coerce.number().min(100).max(50000).default(10000),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
});

export function config(env = process.env) {
  const parsed = settings.safeParse(env);
  if (!parsed.success) {
    throw new Error('Missing or invalid settings: ' + parsed.error.issues.map(i => i.path.join('.')).join(', '));
  }
  const c = parsed.data;
  if (c.MAX_RADIUS_M < c.DISPATCH_RADIUS_M) throw new Error('MAX_RADIUS_M is below DISPATCH_RADIUS_M');
  if (c.ENABLE_EVAL === 'false' && c.WEBHOOK_SECRET === 'whsec_aiopen_r2_test') {
    throw new Error('Set a private WEBHOOK_SECRET outside evaluation mode');
  }
  return { ...c, evalEnabled: c.ENABLE_EVAL === 'true', offerMs: 30_000, offlineMs: 60_000 };
}
