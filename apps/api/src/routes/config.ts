import type { FastifyInstance } from 'fastify';
import { env } from '../env.js';

/** Public runtime limits the browser needs before it uploads a file. */
export async function configRoutes(app: FastifyInstance): Promise<void> {
  app.get('/config', async () => ({ opmlMaxBytes: env.OPML_MAX_BYTES }));
}
