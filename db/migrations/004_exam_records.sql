CREATE TABLE sheets (
  id TEXT PRIMARY KEY,
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  shift INTEGER NOT NULL CHECK (shift BETWEEN 1 AND 3),
  answers JSONB NOT NULL CHECK (jsonb_typeof(answers) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'scored', 'manual-review', 'absent', 'corrupt')),
  upload_key TEXT NOT NULL UNIQUE,
  image_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX sheets_status_shift_idx ON sheets (status, shift);

CREATE TABLE answer_keys (
  id UUID PRIMARY KEY,
  shift INTEGER NOT NULL CHECK (shift BETWEEN 1 AND 3),
  version INTEGER NOT NULL CHECK (version > 0),
  answers JSONB NOT NULL CHECK (jsonb_typeof(answers) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shift, version)
);

CREATE TABLE marks (
  applicant_id TEXT PRIMARY KEY REFERENCES applicants(id),
  sheet_id TEXT NOT NULL REFERENCES sheets(id),
  raw DOUBLE PRECISION NOT NULL,
  normalised DOUBLE PRECISION NOT NULL,
  wrong INTEGER NOT NULL CHECK (wrong >= 0),
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  normalization_version INTEGER NOT NULL CHECK (normalization_version > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE result_state (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  published BOOLEAN NOT NULL DEFAULT FALSE,
  publish_minute TEXT NOT NULL
);

INSERT INTO result_state (id, revision, published, publish_minute)
VALUES (1, 0, FALSE, '2099-12-31T10:00:00.000Z')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE result_revisions (
  revision INTEGER PRIMARY KEY CHECK (revision > 0),
  event_type TEXT NOT NULL CHECK (event_type IN ('published', 'revised')),
  minute TEXT NOT NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
