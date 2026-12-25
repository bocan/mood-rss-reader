-- Drop every WebSub secret and callback token, so each feed gets new ones. The
-- worker subscribes an 'inactive' feed again after its next poll, and the hub
-- gets 410 Gone for the old callback. A hub that said 'denied' stays denied.
UPDATE "feeds" SET
  "websub_secret" = NULL,
  "websub_callback_token" = NULL,
  "websub_lease_expires_at" = NULL,
  "websub_state" = CASE WHEN "websub_state" = 'denied' THEN 'denied' ELSE 'inactive' END
WHERE "websub_secret" IS NOT NULL OR "websub_callback_token" IS NOT NULL;
