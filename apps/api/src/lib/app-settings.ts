import { eq } from 'drizzle-orm';
import { db, type Database } from '../db/index.js';
import { appSettings, type AppSettings } from '../db/schema.js';

/** The pool or a transaction: anything that can read and seed the row. */
export type SettingsReader = Pick<Database, 'select' | 'insert'>;

/**
 * The instance settings row (id = 1), seeded on first read so a fresh DB never
 * 500s. The singleton CHECK constraint keeps this the only row.
 *
 * Pass a transaction handle when called inside db.transaction: using the global
 * pool there can wait for a second connection while every connection is held by
 * transactions, which stalls the pool.
 */
export async function getAppSettings(reader: SettingsReader = db): Promise<AppSettings> {
  const [existing] = await reader.select().from(appSettings).where(eq(appSettings.id, 1)).limit(1);
  if (existing) return existing;

  // Concurrent first reads race here; onConflictDoNothing makes the loser a
  // no-op and the re-select below returns the winner's row.
  await reader.insert(appSettings).values({ id: 1 }).onConflictDoNothing();
  const [seeded] = await reader.select().from(appSettings).where(eq(appSettings.id, 1)).limit(1);
  return seeded!;
}
