ALTER TABLE "feeds" ADD COLUMN "orphaned_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "feeds_orphaned_at_idx" ON "feeds" USING btree ("orphaned_at");--> statement-breakpoint
UPDATE "feeds" SET "orphaned_at" = now() WHERE NOT EXISTS (SELECT 1 FROM "subscriptions" WHERE "subscriptions"."feed_id" = "feeds"."id");