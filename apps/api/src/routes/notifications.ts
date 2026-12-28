import {
  updateNotificationSettingsSchema,
  type NotificationMode,
  type NotificationSettingsDto,
} from '@rss/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { db } from '../db/index.js';
import { notificationSettings } from '../db/schema.js';
import { sendTestNotification } from '../lib/notifications.js';
import { outboundRateLimit } from '../lib/outbound-rate-limit.js';

export const NOTIFICATION_RATE_LIMITS = {
  test: outboundRateLimit(5, '1 minute'),
} as const;

const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettingsDto = {
  mode: 'off',
  targetUrl: null,
  quietHoursStart: null,
  quietHoursEnd: null,
  timezone: 'UTC',
};

function toDto(row: typeof notificationSettings.$inferSelect): NotificationSettingsDto {
  return {
    mode: row.mode as NotificationMode,
    targetUrl: row.targetUrl,
    quietHoursStart: row.quietHoursStart,
    quietHoursEnd: row.quietHoursEnd,
    timezone: row.timezone,
  };
}

async function loadSettings(userId: string): Promise<NotificationSettingsDto> {
  const [row] = await db
    .select()
    .from(notificationSettings)
    .where(eq(notificationSettings.userId, userId))
    .limit(1);
  return row ? toDto(row) : DEFAULT_NOTIFICATION_SETTINGS;
}

export async function notificationRoutes(app: FastifyInstance): Promise<void> {
  const auth = { preHandler: app.requireAuth };

  app.get('/notifications', auth, async (request) => loadSettings(request.user!.id));

  app.put('/notifications', auth, async (request, reply) => {
    const input = updateNotificationSettingsSchema.parse(request.body);
    const userId = request.user!.id;
    const current = await loadSettings(userId);
    const next: NotificationSettingsDto = {
      mode: input.mode ?? current.mode,
      targetUrl: input.targetUrl !== undefined ? input.targetUrl : current.targetUrl,
      quietHoursStart:
        input.quietHoursStart !== undefined ? input.quietHoursStart : current.quietHoursStart,
      quietHoursEnd:
        input.quietHoursEnd !== undefined ? input.quietHoursEnd : current.quietHoursEnd,
      timezone: input.timezone ?? current.timezone,
    };

    if (next.mode !== 'off' && !next.targetUrl) {
      return reply.code(400).send({
        error: 'missing_notification_target',
        message: 'Add a notification URL before turning notifications on.',
        statusCode: 400,
      });
    }
    if ((next.quietHoursStart === null) !== (next.quietHoursEnd === null)) {
      return reply.code(400).send({
        error: 'invalid_quiet_hours',
        message: 'Set both quiet hour fields, or leave both blank.',
        statusCode: 400,
      });
    }

    const now = new Date();
    await db
      .insert(notificationSettings)
      .values({ userId, ...next, updatedAt: now })
      .onConflictDoUpdate({
        target: notificationSettings.userId,
        set: { ...next, updatedAt: now },
      });
    return next;
  });

  // Remove the saved target and turn notifications off in one action.
  app.delete('/notifications/target', auth, async (request) => {
    const userId = request.user!.id;
    await db
      .insert(notificationSettings)
      .values({ userId, mode: 'off', targetUrl: null })
      .onConflictDoUpdate({
        target: notificationSettings.userId,
        set: { mode: 'off', targetUrl: null, updatedAt: new Date() },
      });
    return loadSettings(userId);
  });

  // Send a test notification to the saved target. The URL is never logged.
  app.post(
    '/notifications/test',
    { ...auth, config: { rateLimit: NOTIFICATION_RATE_LIMITS.test } },
    async (request, reply) => {
      const userId = request.user!.id;
      const settings = await loadSettings(userId);
      if (!settings.targetUrl) {
        return reply.code(400).send({
          error: 'no_notification_target',
          message: 'Add and save a notification URL first.',
          statusCode: 400,
        });
      }
      const ok = await sendTestNotification(settings.targetUrl);
      if (!ok) {
        request.log.warn({ userId }, 'test notification delivery failed');
        return reply.code(502).send({
          error: 'notification_failed',
          message: 'Could not send the test notification. Check the URL and try again.',
          statusCode: 502,
        });
      }
      return { ok: true };
    },
  );
}
