CREATE TABLE admit_cards (
  applicant_id TEXT PRIMARY KEY REFERENCES applicants(id),
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL CHECK (status IN ('generating', 'ready', 'invalid', 'failed')),
  pdf_key TEXT,
  verification_token UUID NOT NULL UNIQUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status != 'ready' OR pdf_key IS NOT NULL)
);
