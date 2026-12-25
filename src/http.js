import jwt from 'jsonwebtoken';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function check(ok, status, code, message) {
  if (!ok) throw new ApiError(status, code, message);
}

export function handleError(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof z.ZodError) {
    return res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid input',
      fields: error.issues.map(i => ({ path: i.path.join('.'), message: i.message })) } });
  }
  if (error instanceof ApiError) {
    return res.status(error.status).json({ error: { code: error.code, message: error.message } });
  }
  if (error.type === 'entity.too.large' || error.type === 'entity.parse.failed' || error.status === 415) {
    return res.status(error.status).json({ error: { code: 'INVALID_BODY', message: 'Invalid or oversized JSON body' } });
  }
  console.error('Request failed', error.name, error.code);
  return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
}

export function issueToken(c, id, role) {
  return jwt.sign({ role }, c.JWT_SECRET, {
    algorithm: 'HS256', subject: id, issuer: 'tomato-live', audience: 'tomato-api', expiresIn: '24h',
  });
}

export function auth(c, ...roles) {
  return (req, res, next) => {
    try {
      const token = /^Bearer (\S+)$/i.exec(req.get('Authorization') || '')?.[1];
      req.actor = jwt.verify(token, c.JWT_SECRET, {
        algorithms: ['HS256'], issuer: 'tomato-live', audience: 'tomato-api',
      });
      if (typeof req.actor.sub !== 'string' || !req.actor.exp) throw new Error();
    } catch {
      throw new ApiError(401, 'UNAUTHORIZED', 'A valid bearer token is required');
    }
    check(roles.includes(req.actor.role), 403, 'FORBIDDEN', 'Role cannot perform this action');
    next();
  };
}

export function self(req, res, next) {
  check(req.params.id === req.actor.sub, 403, 'FORBIDDEN', 'Use your own rider ID');
  next();
}

// Per-process token buckets. Each API family gets a separate budget.
export function rateLimit(burst, perSecond) {
  const buckets = new Map();
  return (req, res, next) => {
    const key = req.actor?.sub ?? req.ip;
    const now = Date.now();
    const last = buckets.get(key) ?? { left: burst, at: now };
    const left = Math.min(burst, last.left + (now - last.at) * perSecond / 1000);
    if (left < 1) {
      res.set('Retry-After', String(Math.ceil((1 - left) / perSecond)));
      throw new ApiError(429, 'RATE_LIMITED', 'Please retry later');
    }
    buckets.delete(key);
    if (buckets.size >= 50_000) buckets.delete(buckets.keys().next().value);
    buckets.set(key, { left: left - 1, at: now });
    next();
  };
}
