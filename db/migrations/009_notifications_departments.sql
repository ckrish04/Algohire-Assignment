CREATE TABLE notification_requests (
  idempotency_key TEXT PRIMARY KEY,
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  notification_type TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE notification_attempts (
  id UUID PRIMARY KEY,
  idempotency_key TEXT NOT NULL REFERENCES notification_requests(idempotency_key),
  channel TEXT NOT NULL CHECK (channel IN ('sms', 'whatsapp')),
  status TEXT NOT NULL CHECK (status IN ('delivered', 'failed', 'rate-limited')),
  provider_reference TEXT NOT NULL UNIQUE,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX notification_attempts_rate_limit_idx
  ON notification_attempts (channel, attempted_at, idempotency_key);

CREATE TABLE department_deliveries (
  id UUID PRIMARY KEY,
  endpoint TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  signature TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (endpoint, revision)
);
