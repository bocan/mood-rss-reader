import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply } from 'fastify';
import { ZodError, z } from 'zod';
import { env, isProd, isTest } from './env.js';
import { normalizeHttpOrigin } from './lib/http-origin.js';
import { redactWebSubCallbackToken } from './lib/request-log.js';
import { registerAuth } from './plugins/auth.js';
import { registerRoutes } from './routes/index.js';
import { publicRoutes } from './routes/public.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function headerOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function forbiddenOrigin(reply: FastifyReply): FastifyReply {
  return reply.code(403).send({
    error: 'Forbidden',
    message: 'Invalid request origin',
    statusCode: 403,
  });
}

// The SPA uses same-origin scripts and API calls, inline style props, external
// feed images, podcast media, and the article Web view in an iframe. Inline
// styles are needed by the app and the zero-JS public pages.
const CONTENT_SECURITY_POLICY = {
  useDefaults: false,
  directives: {
    'default-src': ["'self'"],
    'script-src': ["'self'"],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:', 'https:', 'http:'],
    'media-src': ["'self'", 'blob:', 'https:', 'http:'],
    'frame-src': ["'self'", 'https:', 'http:'],
    'connect-src': ["'self'"],
    'font-src': ["'self'"],
    'worker-src': ["'self'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'self'"],
  },
};

function resolveWebDist(): string | null {
  const candidates = [
    process.env.WEB_DIST,
    resolve(__dirname, '../../web/dist'), // monorepo layout
    resolve(__dirname, '../web'), // container layout (see Dockerfile)
  ].filter(Boolean) as string[];
  return candidates.find((p) => existsSync(join(p, 'index.html'))) ?? null;
}

export async function buildApp(): Promise<FastifyInstance> {
  const appOrigin = normalizeHttpOrigin(env.APP_ORIGIN);
  if (!appOrigin) throw new Error('APP_ORIGIN must be an http(s) origin');
  const trustedProxies =
    env.TRUSTED_PROXIES?.split(',')
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];
  const app = Fastify({
    logger: isTest
      ? false
      : {
          level: isProd ? 'info' : 'debug',
          transport: isProd
            ? undefined
            : {
                target: 'pino-pretty',
                options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
              },
          serializers: {
            req(request) {
              const version = request.headers?.['accept-version'];
              return {
                method: request.method,
                url: redactWebSubCallbackToken(request.url),
                version: Array.isArray(version) ? version[0] : version,
                host: request.host,
                remoteAddress: request.ip,
                remotePort: request.socket ? request.socket.remotePort : undefined,
              };
            },
          },
        },
    trustProxy: trustedProxies.length > 0 ? trustedProxies : false,
  });

  await app.register(helmet, {
    contentSecurityPolicy: CONTENT_SECURITY_POLICY,
  });
  await app.register(cors, {
    origin: appOrigin,
    credentials: true,
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
  });

  // Explicit CSRF check for state-changing API requests. A browser Origin,
  // when sent, must match APP_ORIGIN; fall back to Referer and Fetch Metadata
  // when Origin is absent. WebSub callback POSTs are exempt: hubs do not send
  // the app origin.
  app.addHook('onRequest', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    if (!request.url.startsWith('/api/')) return;
    if (request.url.startsWith('/api/websub/callback/')) return;

    const origin = headerValue(request.headers.origin);
    if (origin !== undefined) {
      if (origin !== appOrigin) return forbiddenOrigin(reply);
      return;
    }
    const refererOrigin = headerOrigin(headerValue(request.headers.referer));
    if (refererOrigin !== null) {
      if (refererOrigin !== appOrigin) return forbiddenOrigin(reply);
      return;
    }
    const site = headerValue(request.headers['sec-fetch-site']);
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      return forbiddenOrigin(reply);
    }
  });

  // API responses are user-specific. The browser HTTP cache must not store
  // them; the service worker keeps only an explicit offline-reading allowlist.
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });

  registerAuth(app);

  // Uniform error shape. Zod validation failures become 400s.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: 'BadRequest',
        message: z.prettifyError(error),
        statusCode: 400,
      });
    }
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 500) request.log.error(error);
    return reply.code(statusCode).send({
      error: error.name || 'InternalServerError',
      message: statusCode >= 500 ? 'Internal server error' : error.message,
      statusCode,
    });
  });

  await app.register(registerRoutes, { prefix: '/api' });

  // Unauthenticated public share pages/feeds (SPEC-019) live at the root
  // scope: explicit /u/:slug routes take precedence over the SPA fallback.
  await app.register(publicRoutes);

  // In production the built SPA is served from the same origin; client-side
  // routes fall back to index.html. API misses always get a structured 404.
  const webDist = resolveWebDist();
  if (webDist) {
    await app.register(fastifyStatic, { root: webDist });
    app.log.info(`Serving web client from ${webDist}`);
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.raw.url?.startsWith('/api') || !webDist) {
      return reply
        .code(404)
        .send({ error: 'NotFound', message: 'Route not found', statusCode: 404 });
    }
    return reply.sendFile('index.html');
  });

  return app;
}
