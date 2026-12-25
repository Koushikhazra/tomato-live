import { randomBytes } from 'node:crypto';
import { replica } from './replica.js';
import { config } from '../src/config.js';
import { serve } from '../src/server.js';

const mongo = await replica();
const c = config({
  MONGODB_URI: mongo.getUri('tomato_demo'), JWT_SECRET: randomBytes(48).toString('hex'),
  ENABLE_EVAL: 'true', WEBHOOK_SECRET: 'whsec_aiopen_r2_test', PORT: process.env.PORT,
});
try {
  await serve(c, () => mongo.stop());
} catch (error) {
  await mongo.stop();
  throw error;
}
