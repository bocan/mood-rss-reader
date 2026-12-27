DROP INDEX "users_email_key";--> statement-breakpoint
DROP INDEX "users_username_key";--> statement-breakpoint
UPDATE "users" SET "email" = lower(btrim("email")), "username" = lower(btrim("username"));--> statement-breakpoint
UPDATE "invites" SET "email" = lower(btrim("email")) WHERE "email" IS NOT NULL;--> statement-breakpoint
WITH ranked AS (
  SELECT "id", row_number() OVER (PARTITION BY "email" ORDER BY "created_at", "id") AS rn
  FROM "users"
)
UPDATE "users" u
SET "email" = split_part(u."email", '@', 1) || '+dup-' || u."id" || '@' || split_part(u."email", '@', 2)
FROM ranked r
WHERE u."id" = r."id" AND r.rn > 1;--> statement-breakpoint
WITH ranked AS (
  SELECT "id", row_number() OVER (PARTITION BY "username" ORDER BY "created_at", "id") AS rn
  FROM "users"
)
UPDATE "users" u
SET "username" = u."username" || '-dup-' || u."id"
FROM ranked r
WHERE u."id" = r."id" AND r.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_key" ON "users" USING btree (lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "users_username_lower_key" ON "users" USING btree (lower("username"));
