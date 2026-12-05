ALTER TABLE processed_events
  ADD COLUMN IF NOT EXISTS event_type TEXT,
  ADD COLUMN IF NOT EXISTS event_version INTEGER,
  ADD COLUMN IF NOT EXISTS handler_name TEXT;

INSERT INTO schema_migrations (version)
VALUES ('010_domain_event_handlers')
ON CONFLICT (version) DO NOTHING;
