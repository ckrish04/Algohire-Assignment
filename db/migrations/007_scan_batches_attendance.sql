CREATE TABLE scan_batches (
  id TEXT PRIMARY KEY,
  total_items INTEGER NOT NULL CHECK (total_items > 0),
  processed_items INTEGER NOT NULL DEFAULT 0 CHECK (processed_items >= 0),
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (processed_items <= total_items)
);

CREATE TABLE scan_batch_items (
  batch_id TEXT NOT NULL REFERENCES scan_batches(id),
  upload_key TEXT NOT NULL,
  sheet_id TEXT NOT NULL REFERENCES sheets(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, upload_key)
);

CREATE TABLE attendance_records (
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  shift INTEGER NOT NULL CHECK (shift BETWEEN 1 AND 3),
  status TEXT NOT NULL CHECK (status IN ('present', 'absent')),
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (applicant_id, shift)
);

CREATE INDEX attendance_records_shift_status_idx
  ON attendance_records (shift, status);
