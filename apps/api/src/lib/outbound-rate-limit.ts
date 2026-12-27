import type { FastifyRequest } from 'fastify';

/**
 * Rate-limit config for routes that make outbound requests. Signed-in users
 * are limited per account so rotating source IPs does not multiply the budget.
 */
export function outboundRateLimit(max: number, timeWindow: string) {
  return {
    max,
    timeWindow,
    keyGenerator: (request: FastifyRequest) => request.user?.id ?? request.ip,
    onExceeded: (request: FastifyRequest) =>
      request.log.warn(
        { ip: request.ip, userId: request.user?.id },
        'outbound fetch rate limit exceeded',
      ),
  };
}
