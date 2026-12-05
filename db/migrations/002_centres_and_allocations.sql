CREATE TABLE centres (
  id TEXT PRIMARY KEY,
  district TEXT NOT NULL,
  seats INTEGER NOT NULL CHECK (seats >= 0),
  ground_floor_seats INTEGER NOT NULL DEFAULT 0 CHECK (ground_floor_seats >= 0),
  scribe_seats INTEGER NOT NULL DEFAULT 0 CHECK (scribe_seats >= 0)
);

CREATE TABLE seat_allocations (
  applicant_id TEXT PRIMARY KEY REFERENCES applicants(id),
  centre_id TEXT NOT NULL REFERENCES centres(id),
  shift INTEGER NOT NULL CHECK (shift BETWEEN 1 AND 3),
  version INTEGER NOT NULL CHECK (version > 0),
  valid BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX seat_allocations_centre_shift_idx
  ON seat_allocations (centre_id, shift)
  WHERE valid = TRUE;
