-- Phase 2 Milestone 3c, Task 1: Neza 2.0 schema.
-- The marketplace switch for Neza, four more counted events, and the knowledge entries staff write
-- and publish for Neza to answer from.
--
-- Runs in one transaction (DR-037). The new settings column has a constant default, the counter
-- allowlist only grows and the new table is unknown to the live M3b-2 build, so that build keeps
-- reading and writing exactly as before.

-- Acquire table locks up front with NOWAIT so a settings save or a counter write in flight can
-- never form a lock cycle with ALTER TABLE or foreign-key validation. On contention, the migration
-- rolls back immediately with 55P03 and can be retried cleanly.
LOCK TABLE commerce.settings_versions, commerce.neza_daily_counters IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE commerce.staff_members IN SHARE ROW EXCLUSIVE MODE NOWAIT;

-- ---------------------------------------------------------------- settings_versions

-- Off by default: Neza keeps answering about BeautyBOX's own shelf only until staff switch this on.
-- It is independent of marketplace_enabled; a hidden shop stays hidden whatever this says.
ALTER TABLE commerce.settings_versions
  ADD COLUMN neza_marketplace_enabled boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- neza_daily_counters

-- The allowlist only grows: every earlier event stays valid, so the live build keeps counting.
ALTER TABLE commerce.neza_daily_counters DROP CONSTRAINT neza_daily_counters_event_check;
ALTER TABLE commerce.neza_daily_counters ADD CONSTRAINT neza_daily_counters_event_check CHECK (event IN (
  'MESSAGE_ANSWERED', 'MESSAGE_FIXED', 'MESSAGE_UNAVAILABLE', 'PRODUCT_OPEN', 'ORDER_CHECK', 'PERSON_OPEN',
  'CRITERION_EDIT', 'GUIDED_FALLBACK', 'UNRESOLVED_TOPIC', 'TURN_COMPLETED',
  'ZERO_MATCH_CATEGORY', 'NOT_SURE', 'HANDOVER', 'VENDOR_ONBOARDING'
));

-- ---------------------------------------------------------------- neza_knowledge_entries

CREATE TYPE commerce."NezaKnowledgeStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- One piece of shop information in one language. Neza reads only PUBLISHED entries. The text is
-- plain words written by staff: the application refuses markup, web addresses and personal details
-- before a row is written; the checks here hold the shape whoever writes it.
CREATE TABLE commerce.neza_knowledge_entries (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  locale text NOT NULL,
  topic text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  cta_href text,
  cta_label text,
  status commerce."NezaKnowledgeStatus" NOT NULL DEFAULT 'DRAFT',
  version integer NOT NULL DEFAULT 1,
  created_by_staff_id uuid NOT NULL,
  updated_by_staff_id uuid NOT NULL,
  published_by_staff_id uuid,
  published_at timestamptz(3),
  archived_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT neza_knowledge_entries_pkey PRIMARY KEY (id),
  CONSTRAINT neza_knowledge_entries_created_by_staff_id_fkey FOREIGN KEY (created_by_staff_id)
    REFERENCES commerce.staff_members (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT neza_knowledge_entries_updated_by_staff_id_fkey FOREIGN KEY (updated_by_staff_id)
    REFERENCES commerce.staff_members (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT neza_knowledge_entries_published_by_staff_id_fkey FOREIGN KEY (published_by_staff_id)
    REFERENCES commerce.staff_members (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT neza_knowledge_entries_slug_check CHECK (
    slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(slug) BETWEEN 2 AND 80
  ),
  CONSTRAINT neza_knowledge_entries_locale_check CHECK (locale IN ('en', 'fr')),
  CONSTRAINT neza_knowledge_entries_topic_check CHECK (
    topic IN ('DELIVERY', 'PAYMENT', 'RETURNS', 'MARKETPLACE', 'SHOPS', 'SELLERS', 'POLICY', 'FAQ')
  ),
  -- Spaces, tabs and line breaks are all trimmed before the length is counted, so a title, body or
  -- label of white space alone is refused (btrim with one argument trims spaces only).
  CONSTRAINT neza_knowledge_entries_title_check CHECK (char_length(btrim(title, E' \t\n\r')) BETWEEN 3 AND 140),
  CONSTRAINT neza_knowledge_entries_body_check CHECK (char_length(btrim(body, E' \t\n\r')) BETWEEN 10 AND 2000),
  -- An address inside this site only: one leading slash, never "//host" or "/\host" (browsers read a
  -- backslash as a slash), no white space. Written without a lookahead, which PostgreSQL's regular
  -- expressions do not all support the way JavaScript's do.
  CONSTRAINT neza_knowledge_entries_cta_href_check CHECK (
    cta_href IS NULL OR (
      left(cta_href, 1) = '/'
      AND left(cta_href, 2) <> '//'
      AND strpos(cta_href, chr(92)) = 0
      AND cta_href !~ '[[:space:]]'
      AND char_length(cta_href) <= 200
    )
  ),
  CONSTRAINT neza_knowledge_entries_cta_label_check CHECK (
    cta_label IS NULL OR char_length(btrim(cta_label, E' \t\n\r')) BETWEEN 1 AND 80
  ),
  CONSTRAINT neza_knowledge_entries_cta_pair_check CHECK ((cta_href IS NULL) = (cta_label IS NULL)),
  CONSTRAINT neza_knowledge_entries_version_check CHECK (version >= 1)
);

-- One entry per slug in each language.
CREATE UNIQUE INDEX neza_knowledge_entries_slug_locale_key ON commerce.neza_knowledge_entries (slug, locale);

-- Neza's read: the published entries of one language, by topic, the latest first.
CREATE INDEX neza_knowledge_entries_locale_status_topic_updated_idx
  ON commerce.neza_knowledge_entries (locale, status, topic, updated_at DESC, id DESC);

-- ---------------------------------------------------------------- runtime privileges (DR-009)

-- Entries are archived, never deleted. Leave the schema owner's default privileges unchanged.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON commerce.neza_knowledge_entries TO beautybox_runtime;
    REVOKE DELETE, TRUNCATE ON commerce.neza_knowledge_entries FROM beautybox_runtime;
  END IF;
END $$;
