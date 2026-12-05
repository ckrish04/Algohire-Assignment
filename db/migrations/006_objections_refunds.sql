CREATE TABLE objections (
  id UUID PRIMARY KEY,
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  question INTEGER NOT NULL CHECK (question > 0),
  fee_paise INTEGER NOT NULL DEFAULT 10000 CHECK (fee_paise = 10000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'upheld', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  UNIQUE (applicant_id, question)
);

CREATE TABLE objection_payments (
  id UUID PRIMARY KEY,
  objection_id UUID NOT NULL UNIQUE REFERENCES objections(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise = 10000),
  gateway_reference TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status = 'paid'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE objection_refunds (
  id UUID PRIMARY KEY,
  objection_id UUID NOT NULL UNIQUE REFERENCES objections(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise = 10000),
  gateway_reference TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status = 'completed'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
