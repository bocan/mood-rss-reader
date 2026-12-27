-- Existing rows hold plaintext bearer tokens; the app now looks up SHA-256 hashes.
DELETE FROM "sessions";--> statement-breakpoint
CREATE INDEX "sessions_expires_at_idx" ON "sessions" USING btree ("expires_at");
