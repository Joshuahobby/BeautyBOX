-- DR-114: Neza's support chat counts its own events. The allowlist only grows: the earlier
-- events stay valid, so the previous build keeps writing its counters after this is applied.
ALTER TABLE "commerce"."neza_daily_counters" DROP CONSTRAINT "neza_daily_counters_event_check";
ALTER TABLE "commerce"."neza_daily_counters" ADD CONSTRAINT "neza_daily_counters_event_check" CHECK ("event" IN (
  'MESSAGE_ANSWERED', 'MESSAGE_FIXED', 'MESSAGE_UNAVAILABLE', 'PRODUCT_OPEN', 'ORDER_CHECK', 'PERSON_OPEN',
  'CRITERION_EDIT', 'GUIDED_FALLBACK', 'UNRESOLVED_TOPIC', 'TURN_COMPLETED'
));
