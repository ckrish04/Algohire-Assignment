CREATE TABLE normalization_versions (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  parameters JSONB NOT NULL CHECK (jsonb_typeof(parameters) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO normalization_versions (version, parameters)
VALUES (
  1,
  '{
    "1": {"shiftMean": 0, "shiftStandardDeviation": 1, "overallMean": 0, "overallStandardDeviation": 1},
    "2": {"shiftMean": 0, "shiftStandardDeviation": 1, "overallMean": 0, "overallStandardDeviation": 1},
    "3": {"shiftMean": 0, "shiftStandardDeviation": 1, "overallMean": 0, "overallStandardDeviation": 1}
  }'::jsonb
)
ON CONFLICT (version) DO NOTHING;

CREATE TABLE result_snapshots (
  revision INTEGER NOT NULL REFERENCES result_revisions(revision),
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  sheet_id TEXT NOT NULL REFERENCES sheets(id),
  raw DOUBLE PRECISION NOT NULL,
  normalised DOUBLE PRECISION NOT NULL,
  wrong INTEGER NOT NULL CHECK (wrong >= 0),
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  normalization_version INTEGER NOT NULL REFERENCES normalization_versions(version),
  merit_rank INTEGER NOT NULL CHECK (merit_rank > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (revision, applicant_id),
  UNIQUE (revision, merit_rank)
);

CREATE TABLE result_read_model (
  applicant_id TEXT PRIMARY KEY REFERENCES applicants(id),
  revision INTEGER NOT NULL,
  sheet_id TEXT NOT NULL REFERENCES sheets(id),
  raw DOUBLE PRECISION NOT NULL,
  normalised DOUBLE PRECISION NOT NULL,
  wrong INTEGER NOT NULL CHECK (wrong >= 0),
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  normalization_version INTEGER NOT NULL REFERENCES normalization_versions(version),
  merit_rank INTEGER NOT NULL CHECK (merit_rank > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO result_snapshots
  (revision, applicant_id, sheet_id, raw, normalised, wrong, key_version, normalization_version, merit_rank)
SELECT state.revision, marks.applicant_id, marks.sheet_id, marks.raw, marks.normalised, marks.wrong,
       marks.key_version, marks.normalization_version,
       row_number() OVER (
         ORDER BY marks.normalised DESC, marks.raw DESC, applicants.application_time ASC, applicants.id ASC
       )::integer
FROM result_state state
JOIN marks ON state.published = TRUE
JOIN applicants ON applicants.id = marks.applicant_id
ON CONFLICT (revision, applicant_id) DO NOTHING;

INSERT INTO result_read_model
  (applicant_id, revision, sheet_id, raw, normalised, wrong, key_version, normalization_version, merit_rank)
SELECT applicant_id, revision, sheet_id, raw, normalised, wrong,
       key_version, normalization_version, merit_rank
FROM result_snapshots
WHERE revision = (SELECT revision FROM result_state WHERE id = 1 AND published = TRUE)
ON CONFLICT (applicant_id) DO NOTHING;

CREATE FUNCTION reject_result_snapshot_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'result snapshots are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER result_snapshots_immutable
BEFORE UPDATE OR DELETE ON result_snapshots
FOR EACH ROW EXECUTE FUNCTION reject_result_snapshot_mutation();
