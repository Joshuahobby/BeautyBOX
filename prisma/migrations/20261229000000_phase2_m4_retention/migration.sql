-- Phase 2 M4, DR-206: how long the words of a return request and the reports of a review are kept.
-- The clean-up runs with the job runner. Additive: two partial indexes and one privilege on tables of M4b.

SET LOCAL lock_timeout = '5s';

-- Closed requests that still hold words, by the time they were closed. A closed request is not changed again.
CREATE INDEX return_requests_words_idx ON commerce.return_requests (updated_at)
  WHERE state IN ('COMPLETED', 'DECLINED', 'CANCELLED') AND (details <> '' OR staff_message IS NOT NULL);
-- Handled reports, by the time staff handled them.
CREATE INDEX review_reports_resolved_idx ON commerce.review_reports (resolved_at) WHERE resolved_at IS NOT NULL;

-- M4b gave no DELETE on reports. The founder decided on 25 December 2026 that a handled one goes after 90 days (DR-009, DR-206).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beautybox_runtime') THEN
    GRANT DELETE ON commerce.review_reports TO beautybox_runtime;
  END IF;
END $$;
