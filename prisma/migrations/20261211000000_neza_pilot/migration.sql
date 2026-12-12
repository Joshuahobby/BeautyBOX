-- Additive only; the build before this one keeps working against it (DR-037).

-- DR-108 Neza pilot (plan task 4). Settings stay append-only: the new columns default to
-- "off / no profile / no allowance", so every existing settings version reads as disabled.
-- Adding columns with constant defaults does not fire the settings immutability trigger.
ALTER TABLE "commerce"."settings_versions"
    ADD COLUMN "neza_enabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "neza_profile" TEXT,
    ADD COLUMN "neza_currency" TEXT,
    ADD COLUMN "neza_allowance_micros" BIGINT;

ALTER TABLE "commerce"."settings_versions"
    ADD CONSTRAINT "settings_versions_neza_allowance_check" CHECK ("neza_allowance_micros" IS NULL OR "neza_allowance_micros" >= 0),
    ADD CONSTRAINT "settings_versions_neza_currency_check" CHECK ("neza_currency" IS NULL OR "neza_currency" ~ '^[A-Z]{3}$'),
    ADD CONSTRAINT "settings_versions_neza_profile_check" CHECK ("neza_profile" IS NULL OR "neza_profile" ~ '^[a-z0-9][a-z0-9.-]{0,62}$');

-- One row per UTC billing month and billing currency. The allowance is read from the
-- current audited settings version at reservation time; this row only accumulates.
CREATE TABLE "commerce"."neza_months" (
    "month" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "reserved_micros" BIGINT NOT NULL DEFAULT 0,
    "charged_micros" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "neza_months_pkey" PRIMARY KEY ("month","currency"),
    CONSTRAINT "neza_months_reserved_check" CHECK ("reserved_micros" >= 0),
    CONSTRAINT "neza_months_charged_check" CHECK ("charged_micros" >= 0),
    CONSTRAINT "neza_months_first_day_check" CHECK (EXTRACT(DAY FROM "month") = 1),
    CONSTRAINT "neza_months_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

-- One interpreter dispatch per opaque turn key (hash of guest-session hash + turn UUID).
-- Unique across all months, so a replay after month-end finds the original reservation.
CREATE TABLE "commerce"."neza_reservations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "turn_key" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'RESERVED',
    "settings_version" INTEGER NOT NULL,
    "profile" TEXT NOT NULL,
    "tariff_version" TEXT NOT NULL,
    "maximum_micros" BIGINT NOT NULL,
    "charged_micros" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settled_at" TIMESTAMPTZ(3),

    CONSTRAINT "neza_reservations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "neza_reservations_turn_key_check" CHECK ("turn_key" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "neza_reservations_locale_check" CHECK ("locale" IN ('en', 'fr')),
    CONSTRAINT "neza_reservations_state_check" CHECK ("state" IN ('RESERVED', 'SETTLED', 'UNKNOWN')),
    CONSTRAINT "neza_reservations_maximum_check" CHECK ("maximum_micros" > 0),
    CONSTRAINT "neza_reservations_charge_check" CHECK (
        ("state" = 'SETTLED' AND "charged_micros" BETWEEN 0 AND "maximum_micros" AND "settled_at" IS NOT NULL)
        OR ("state" <> 'SETTLED' AND "charged_micros" IS NULL)
    )
);

CREATE UNIQUE INDEX "neza_reservations_turn_key_key" ON "commerce"."neza_reservations"("turn_key");
CREATE INDEX "neza_reservations_month_currency_locale_idx" ON "commerce"."neza_reservations"("month", "currency", "locale");
CREATE INDEX "neza_reservations_state_created_at_idx" ON "commerce"."neza_reservations"("state", "created_at");

ALTER TABLE "commerce"."neza_reservations" ADD CONSTRAINT "neza_reservations_month_currency_fkey"
    FOREIGN KEY ("month", "currency") REFERENCES "commerce"."neza_months"("month", "currency") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Daily aggregate counters keyed only by allowlisted codes.
CREATE TABLE "commerce"."neza_daily_counters" (
    "day" DATE NOT NULL,
    "locale" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "topic" TEXT NOT NULL DEFAULT '',
    "latency_bucket" TEXT NOT NULL DEFAULT '',
    "count" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "neza_daily_counters_pkey" PRIMARY KEY ("day","locale","event","topic","latency_bucket"),
    CONSTRAINT "neza_daily_counters_locale_check" CHECK ("locale" IN ('en', 'fr')),
    CONSTRAINT "neza_daily_counters_event_check" CHECK ("event" IN ('PRODUCT_OPEN', 'CRITERION_EDIT', 'GUIDED_FALLBACK', 'UNRESOLVED_TOPIC', 'TURN_COMPLETED')),
    CONSTRAINT "neza_daily_counters_topic_check" CHECK ("topic" ~ '^[a-z-]{0,32}$'),
    CONSTRAINT "neza_daily_counters_latency_check" CHECK ("latency_bucket" IN ('', 'LT_1S', 'LT_3S', 'LT_10S', 'GE_10S')),
    CONSTRAINT "neza_daily_counters_count_check" CHECK ("count" >= 0)
);

-- Runtime privileges: read, insert and update only (default privileges normally grant
-- these; repeated here so the ledger never depends on them). The ledger and counters are
-- never deleted by the application.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON "commerce"."neza_months", "commerce"."neza_reservations",
                                    "commerce"."neza_daily_counters" TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON "commerce"."neza_months", "commerce"."neza_reservations",
                               "commerce"."neza_daily_counters" FROM beautybox_runtime;
  END IF;
END $$;
