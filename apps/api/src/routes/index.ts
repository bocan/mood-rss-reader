import type { FastifyInstance } from 'fastify';
import { adminRoutes } from './admin.js';
import { articleRoutes } from './articles.js';
import { authRoutes } from './auth.js';
import { configRoutes } from './config.js';
import { countsRoutes } from './counts.js';
import { eventRoutes } from './events.js';
import { feedRoutes } from './feeds.js';
import { healthRoutes } from './health.js';
import { notificationRoutes } from './notifications.js';
import { opmlRoutes } from './opml.js';
import { profileRoutes } from './profile.js';
import { ruleRoutes } from './rules.js';
import { searchRoutes } from './searches.js';
import { settingsRoutes } from './settings.js';
import { websubRoutes } from './websub.js';

/** Registers every API route under the given instance (mounted at /api). */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(healthRoutes);
  await app.register(configRoutes);
  await app.register(authRoutes);
  await app.register(adminRoutes);
  await app.register(feedRoutes);
  await app.register(articleRoutes);
  await app.register(countsRoutes);
  await app.register(eventRoutes);
  await app.register(opmlRoutes);
  await app.register(settingsRoutes);
  await app.register(notificationRoutes);
  await app.register(profileRoutes);
  await app.register(websubRoutes);
  await app.register(searchRoutes);
  await app.register(ruleRoutes);
}
