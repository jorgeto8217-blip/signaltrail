-- Per-repository GitHub webhook secret. GitHub signs each delivery with
-- HMAC-SHA256 under this secret, so the API needs the secret itself (a hash
-- would not do); it is returned only once, when it is set or rotated.
ALTER TABLE "repository_connections"
    ADD COLUMN "webhook_secret" TEXT,
    ADD COLUMN "webhook_secret_set_at" TIMESTAMPTZ(3);

-- Both set or both empty, and only secrets the API generates.
ALTER TABLE "repository_connections"
    ADD CONSTRAINT "repository_connections_webhook_secret_check" CHECK (
        ("webhook_secret" IS NULL) = ("webhook_secret_set_at" IS NULL)
        AND ("webhook_secret" IS NULL OR "webhook_secret" ~ '^whsec_[0-9a-f]{64}$')
    );
