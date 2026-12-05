import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Pool } from "pg";
import { v4 as uuid } from "uuid";
import { allocateApplicants, reassignCancelledCentre } from "./allocation.js";
import { scoreAnswers, type NormalizationParameters } from "./scoring.js";
import { dispatchDomainEvent, resolveDomainEventHandler } from "./domain-events.js";
import type { AdmitCard, AnswerKey, Applicant, Centre, Seat, Sheet } from "./types.js";

type PaymentRecord = {
  applicantId: string;
  status: "pending" | "paid";
  gatewayId?: string;
  razorpayOrderId?: string;
  amountPaise?: number;
};

type ApplicantRow = {
  id: string;
  name: string;
  phone: string | null;
  photo_url: string | null;
  district_preferences: string[];
  accessibility: Applicant["accessibility"] | null;
  application_time: Date | string;
  date_of_birth: Date | string;
  payment_status: PaymentRecord["status"];
  gateway_id: string | null;
};

export type OutboxEvent = {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  eventVersion: number;
  payload: unknown;
  correlationId: string;
  occurredAt: string;
};

type OutboxEventRow = {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  event_version: number;
  payload: unknown;
  correlation_id: string;
  occurred_at: Date | string;
};

type CentreRow = {
  id: string;
  district: string;
  seats: number;
  ground_floor_seats: number;
  scribe_seats: number;
};

type SheetRow = {
  id: string;
  applicant_id: string;
  shift: number;
  answers: number[];
  status: Sheet["status"];
  upload_key: string;
  image_url: string | null;
  attendance_status?: "present" | "absent";
};

export type ScanBatch = {
  id: string;
  status: "processing" | "completed";
  totalItems: number;
  processedItems: number;
};

type AnswerKeyRow = {
  id: string;
  version: number;
  shift: number;
  answers: AnswerKey["answers"];
};

type MarkRow = {
  applicant_id: string;
  sheet_id: string;
  raw: number;
  normalised: number;
  wrong: number;
  key_version: number;
  normalization_version: number;
};

type NormalizationVersionRow = {
  version: number;
  parameters: Record<string, Omit<NormalizationParameters, "shift">>;
};

type AdmitCardRow = {
  applicant_id: string;
  version: number;
  status: AdmitCard["status"];
  pdf_key: string | null;
  verification_token: string;
};

export type ExamState = {
  sheets: Sheet[];
  keys: AnswerKey[];
  marks: Array<{
    applicantId: string;
    sheetId: string;
    raw: number;
    normalised: number;
    wrong: number;
    keyVersion: number;
    normalizationVersion: number;
  }>;
  revision: number;
  published: boolean;
  publishMinute: string;
};

export type ObjectionRecord = {
  id: string;
  applicantId: string;
  question: number;
  fee: 100;
  paid: true;
  status: "pending" | "upheld" | "rejected";
  refunded: boolean;
  refundId?: string;
};

export type NotificationDelivery = {
  delivered: boolean;
  duplicate: boolean;
  channel: "sms" | "whatsapp";
  attempts: number;
};

export type NotificationSender = (
  phone: string | null,
  channel: "sms" | "whatsapp"
) => Promise<{ delivered: boolean; reference: string }>;

export type DepartmentDelivery = {
  delivered: boolean;
  duplicate: boolean;
  attempts: number;
  signature: string;
};

export class PostgresRepository {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async migrate() {
    const migrationDirectory = fileURLToPath(new URL("../db/migrations/", import.meta.url));
    await this.pool.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`
    );
    const files = (await readdir(migrationDirectory))
      .filter(file => /^\d+_.+\.sql$/.test(file))
      .sort();

    for (const file of files) {
      const version = file.slice(0, -4);
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(1289417724::bigint)");
        const applied = await client.query(
          "SELECT 1 FROM schema_migrations WHERE version = $1",
          [version]
        );
        if (applied.rowCount) {
          await client.query("COMMIT");
          continue;
        }
        const migration = await readFile(join(migrationDirectory, file), "utf8");
        await client.query(migration);
        await client.query(
          "INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING",
          [version]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
  }

  async seedApplicants(applicants: Applicant[], payments: PaymentRecord[]) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const applicant of applicants) {
        await client.query(
          `INSERT INTO applicants
            (id, name, phone, photo_url, district_preferences, accessibility, application_time, date_of_birth)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO NOTHING`,
          [
            applicant.id,
            applicant.name,
            applicant.phone ?? null,
            applicant.photoUrl ?? null,
            JSON.stringify(applicant.districtPreferences),
            applicant.accessibility ?? null,
            applicant.applicationTime,
            applicant.dateOfBirth
          ]
        );
      }
      for (const payment of payments) {
        await client.query(
          `INSERT INTO payments (applicant_id, status, gateway_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (applicant_id) DO NOTHING`,
          [payment.applicantId, payment.status, payment.gatewayId ?? null]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async loadApplicants() {
    const result = await this.pool.query<ApplicantRow>(
      `SELECT a.id, a.name, a.phone, a.photo_url, a.district_preferences, a.accessibility,
              a.application_time, a.date_of_birth,
              p.status AS payment_status, p.gateway_id
       FROM applicants a
       JOIN payments p ON p.applicant_id = a.id`
    );
    return result.rows.map(row => this.mapApplicantRow(row));
  }

  async seedCentres(centres: Centre[]) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const marker = await client.query(
        `INSERT INTO application_metadata (key, value)
         VALUES ('demo-centres-v1', 'seeded')
         ON CONFLICT (key) DO NOTHING
         RETURNING key`
      );
      if (marker.rowCount) {
        const existing = await client.query<{ has_centres: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM centres) AS has_centres"
        );
        if (!existing.rows[0].has_centres) {
          for (const centre of centres) {
            await client.query(
              `INSERT INTO centres (id, district, seats, ground_floor_seats, scribe_seats)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (id) DO NOTHING`,
              [centre.id, centre.district, centre.seats, centre.groundFloorSeats, centre.scribeSeats]
            );
          }
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async loadCentresAndSeats() {
    const [centreRows, seatRows] = await Promise.all([
      this.pool.query<CentreRow>(
        "SELECT id, district, seats, ground_floor_seats, scribe_seats FROM centres ORDER BY id"
      ),
      this.pool.query<Seat>(
        "SELECT applicant_id AS \"applicantId\", centre_id AS \"centreId\", shift, version, valid FROM seat_allocations WHERE valid = TRUE"
      )
    ]);
    return {
      centres: centreRows.rows.map(row => ({
        id: row.id,
        district: row.district,
        seats: row.seats,
        groundFloorSeats: row.ground_floor_seats,
        scribeSeats: row.scribe_seats
      } satisfies Centre)),
      seats: seatRows.rows
    };
  }

  async loadExamState(): Promise<ExamState> {
    const [sheets, keys, marks, state] = await Promise.all([
      this.pool.query<SheetRow>(
        `SELECT id, applicant_id, shift, answers, status, upload_key, image_url
         FROM sheets ORDER BY created_at, id`
      ),
      this.pool.query<AnswerKeyRow>(
        "SELECT id, version, shift, answers FROM answer_keys ORDER BY shift, version"
      ),
      this.pool.query<MarkRow>(
        `SELECT applicant_id, sheet_id, raw, normalised, wrong, key_version, normalization_version
         FROM marks ORDER BY applicant_id`
      ),
      this.pool.query<{ revision: number; published: boolean; publish_minute: string }>(
        "SELECT revision, published, publish_minute FROM result_state WHERE id = 1"
      )
    ]);
    const resultState = state.rows[0];
    if (!resultState) throw new Error("result state is missing");
    return {
      sheets: sheets.rows.map(row => this.mapSheetRow(row)),
      keys: keys.rows.map(row => this.mapAnswerKeyRow(row)),
      marks: marks.rows.map(row => this.mapMarkRow(row)),
      revision: resultState.revision,
      published: resultState.published,
      publishMinute: resultState.publish_minute
    };
  }

  async loadAdmitCards() {
    const result = await this.pool.query<AdmitCardRow>(
      `SELECT applicant_id, version, status, pdf_key, verification_token
       FROM admit_cards ORDER BY applicant_id`
    );
    return result.rows.map(row => this.mapAdmitCardRow(row));
  }

  async getAdmitCard(applicantId: string) {
    const result = await this.pool.query<AdmitCardRow>(
      `SELECT applicant_id, version, status, pdf_key, verification_token
       FROM admit_cards WHERE applicant_id = $1`,
      [applicantId]
    );
    return result.rows[0] ? this.mapAdmitCardRow(result.rows[0]) : undefined;
  }

  async reserveAdmitCard(applicantId: string, force = false) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417726::bigint)");
      const candidate = await client.query<{
        id: string;
        name: string;
        photo_url: string | null;
        centre_id: string;
        shift: number;
      }>(
        `SELECT a.id, a.name, a.photo_url, s.centre_id, s.shift
         FROM applicants a
         JOIN payments p ON p.applicant_id = a.id AND p.status = 'paid'
         JOIN seat_allocations s ON s.applicant_id = a.id AND s.valid = TRUE
         WHERE a.id = $1
         FOR UPDATE OF a, p, s`,
        [applicantId]
      );
      if (!candidate.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }
      const current = await client.query<AdmitCardRow>(
        `SELECT applicant_id, version, status, pdf_key, verification_token
         FROM admit_cards WHERE applicant_id = $1 FOR UPDATE`,
        [applicantId]
      );
      const row = current.rows[0];
      if (row && !force && (row.status === "ready" || row.status === "generating")) {
        await client.query("COMMIT");
        return {
          card: this.mapAdmitCardRow(row),
          verificationToken: row.verification_token,
          shouldQueue: row.status === "generating"
        };
      }
      const version = (row?.version || 0) + 1;
      const verificationToken = uuid();
      const card = await client.query<AdmitCardRow>(
        `INSERT INTO admit_cards (applicant_id, version, status, pdf_key, verification_token)
         VALUES ($1, $2, 'generating', NULL, $3)
         ON CONFLICT (applicant_id) DO UPDATE SET
           version = EXCLUDED.version,
           status = EXCLUDED.status,
           pdf_key = NULL,
           verification_token = EXCLUDED.verification_token,
           updated_at = now()
         RETURNING applicant_id, version, status, pdf_key, verification_token`,
        [applicantId, version, verificationToken]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "admit-card",
        aggregateId: applicantId,
        eventType: "admit-card.requested",
        payload: { applicantId, version }
      });
      await client.query("COMMIT");
      return {
        card: this.mapAdmitCardRow(card.rows[0]),
        verificationToken,
        shouldQueue: true
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getAdmitCardJob(applicantId: string, version: number) {
    const result = await this.pool.query<{
      id: string;
      name: string;
      photo_url: string | null;
      centre_id: string;
      shift: number;
      verification_token: string;
    }>(
      `SELECT a.id, a.name, a.photo_url, seat.centre_id, seat.shift, card.verification_token
       FROM admit_cards card
       JOIN applicants a ON a.id = card.applicant_id
       JOIN seat_allocations seat ON seat.applicant_id = a.id AND seat.valid = TRUE
       WHERE card.applicant_id = $1 AND card.version = $2 AND card.status = 'generating'`,
      [applicantId, version]
    );
    const row = result.rows[0];
    if (!row) return undefined;
    return {
      applicantId: row.id,
      candidateName: row.name,
      photoUrl: row.photo_url ?? undefined,
      centreId: row.centre_id,
      shift: row.shift,
      version,
      verificationToken: row.verification_token,
      urgent: false
    };
  }

  async completeAdmitCard(applicantId: string, version: number, pdfKey: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query<AdmitCardRow>(
        `UPDATE admit_cards SET status = 'ready', pdf_key = $3, updated_at = now()
         WHERE applicant_id = $1 AND version = $2 AND status = 'generating'
         RETURNING applicant_id, version, status, pdf_key, verification_token`,
        [applicantId, version, pdfKey]
      );
      if (!updated.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }
      await this.insertOutboxEvent(client, {
        aggregateType: "admit-card",
        aggregateId: applicantId,
        eventType: "admit-card.generated",
        payload: { applicantId, version }
      });
      await client.query("COMMIT");
      return this.mapAdmitCardRow(updated.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async failAdmitCard(applicantId: string, version: number, reason: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE admit_cards SET status = 'failed', updated_at = now()
         WHERE applicant_id = $1 AND version = $2 AND status = 'generating'
         RETURNING applicant_id`,
        [applicantId, version]
      );
      if (updated.rowCount) {
        await this.insertOutboxEvent(client, {
          aggregateType: "admit-card",
          aggregateId: applicantId,
          eventType: "admit-card.failed",
          payload: { applicantId, version, reason: reason.slice(0, 500) }
        });
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async isAdmitCardTokenValid(token: string) {
    const result = await this.pool.query(
      `SELECT 1 FROM admit_cards
       WHERE verification_token = $1 AND status = 'ready'`,
      [token]
    );
    return (result.rowCount || 0) > 0;
  }

  async getAdmitCardPdfKey(applicantId: string) {
    const result = await this.pool.query<{ pdf_key: string | null }>(
      `SELECT pdf_key FROM admit_cards
       WHERE applicant_id = $1 AND status = 'ready'`,
      [applicantId]
    );
    return result.rows[0]?.pdf_key ?? undefined;
  }

  async updateApplicantPhoto(applicantId: string, photoUrl: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417726::bigint)");
      const updated = await client.query(
        "UPDATE applicants SET photo_url = $2 WHERE id = $1 RETURNING id",
        [applicantId, photoUrl]
      );
      if (!updated.rowCount) {
        await client.query("COMMIT");
        return false;
      }
      const card = await client.query<AdmitCardRow>(
        `SELECT applicant_id, version, status, pdf_key, verification_token
         FROM admit_cards WHERE applicant_id = $1 FOR UPDATE`,
        [applicantId]
      );
      if (card.rowCount) {
        const nextVersion = card.rows[0].version + 1;
        const verificationToken = uuid();
        await client.query(
          `UPDATE admit_cards SET version = $2, status = 'generating', pdf_key = NULL,
             verification_token = $3, updated_at = now()
           WHERE applicant_id = $1`,
          [applicantId, nextVersion, verificationToken]
        );
        await this.insertOutboxEvent(client, {
          aggregateType: "admit-card",
          aggregateId: applicantId,
          eventType: "admit-card.invalidated",
          payload: { applicantId, version: card.rows[0].version, reason: "photo-updated" }
        });
        await this.insertOutboxEvent(client, {
          aggregateType: "admit-card",
          aggregateId: applicantId,
          eventType: "admit-card.requested",
          payload: { applicantId, version: nextVersion, urgent: true }
        });
      }
      await this.insertOutboxEvent(client, {
        aggregateType: "applicant",
        aggregateId: applicantId,
        eventType: "applicant.photo-updated",
        payload: { applicantId }
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createSheet(sheet: Sheet) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const inserted = await client.query<SheetRow>(
        `INSERT INTO sheets (id, applicant_id, shift, answers, status, upload_key, image_url)
         VALUES ($1, $2, $3, $4,
           CASE WHEN EXISTS (
             SELECT 1 FROM attendance_records
             WHERE applicant_id = $2 AND shift = $3 AND status = 'absent'
           ) THEN 'absent' ELSE $5 END,
           $6, $7)
         ON CONFLICT (upload_key) DO NOTHING
         RETURNING id, applicant_id, shift, answers, status, upload_key, image_url`,
        [
          sheet.id, sheet.applicantId, sheet.shift, JSON.stringify(sheet.answers),
          sheet.status, sheet.uploadKey, sheet.imageUrl ?? null
        ]
      );
      if (inserted.rowCount) {
        await this.insertOutboxEvent(client, {
          aggregateType: "sheet",
          aggregateId: sheet.id,
          eventType: "sheet.uploaded",
          payload: { sheetId: sheet.id, applicantId: sheet.applicantId, uploadKey: sheet.uploadKey }
        });
        await client.query("COMMIT");
        return { sheet: this.mapSheetRow(inserted.rows[0]), duplicate: false };
      }
      const existing = await client.query<SheetRow>(
        `SELECT id, applicant_id, shift, answers, status, upload_key, image_url
         FROM sheets WHERE upload_key = $1`,
        [sheet.uploadKey]
      );
      if (!existing.rowCount) throw new Error("sheet upload conflict could not be resolved");
      if (
        existing.rows[0].applicant_id !== sheet.applicantId ||
        existing.rows[0].shift !== sheet.shift
      ) {
        await client.query("ROLLBACK");
        return { conflict: true as const };
      }
      await client.query("COMMIT");
      return { sheet: this.mapSheetRow(existing.rows[0]), duplicate: true };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async beginScanBatch(id: string, totalItems: number) {
    await this.pool.query(
      `INSERT INTO scan_batches (id, total_items)
       VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
      [id, totalItems]
    );
    const result = await this.pool.query<{
      id: string;
      total_items: number;
      processed_items: number;
      status: ScanBatch["status"];
    }>(
      "SELECT id, total_items, processed_items, status FROM scan_batches WHERE id = $1",
      [id]
    );
    const row = result.rows[0];
    if (row.total_items !== totalItems) return undefined;
    return this.mapScanBatch(row);
  }

  async processScanBatchItem(batchId: string, sheet: Sheet) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const batch = await client.query<{
        id: string;
        total_items: number;
        processed_items: number;
        status: ScanBatch["status"];
      }>(
        "SELECT id, total_items, processed_items, status FROM scan_batches WHERE id = $1 FOR UPDATE",
        [batchId]
      );
      if (!batch.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }

      const priorItem = await client.query<{ sheet_id: string; applicant_id: string; shift: number }>(
        `SELECT i.sheet_id, s.applicant_id, s.shift
         FROM scan_batch_items i JOIN sheets s ON s.id = i.sheet_id
         WHERE i.batch_id = $1 AND i.upload_key = $2`,
        [batchId, sheet.uploadKey]
      );
      if (priorItem.rowCount) {
        if (
          priorItem.rows[0].applicant_id !== sheet.applicantId ||
          priorItem.rows[0].shift !== sheet.shift
        ) {
          await client.query("ROLLBACK");
          return { conflict: true as const };
        }
        const existing = await client.query<SheetRow>(
          `SELECT id, applicant_id, shift, answers, status, upload_key, image_url
           FROM sheets WHERE id = $1`,
          [priorItem.rows[0].sheet_id]
        );
        await client.query("COMMIT");
        return {
          sheet: this.mapSheetRow(existing.rows[0]),
          duplicate: true,
          batch: this.mapScanBatch(batch.rows[0])
        };
      }
      if (batch.rows[0].status === "completed" || batch.rows[0].processed_items >= batch.rows[0].total_items) {
        await client.query("COMMIT");
        return { conflict: true as const };
      }

      const inserted = await client.query<SheetRow>(
        `INSERT INTO sheets (id, applicant_id, shift, answers, status, upload_key, image_url)
         VALUES ($1, $2, $3, $4,
           CASE WHEN EXISTS (
             SELECT 1 FROM attendance_records
             WHERE applicant_id = $2 AND shift = $3 AND status = 'absent'
           ) THEN 'absent' ELSE $5 END,
           $6, $7)
         ON CONFLICT (upload_key) DO NOTHING
         RETURNING id, applicant_id, shift, answers, status, upload_key, image_url`,
        [
          sheet.id, sheet.applicantId, sheet.shift, JSON.stringify(sheet.answers),
          sheet.status, sheet.uploadKey, sheet.imageUrl ?? null
        ]
      );
      let savedSheet: Sheet;
      const duplicate = !inserted.rowCount;
      if (inserted.rowCount) {
        savedSheet = this.mapSheetRow(inserted.rows[0]);
        await this.insertOutboxEvent(client, {
          aggregateType: "sheet",
          aggregateId: sheet.id,
          eventType: "sheet.uploaded",
          payload: { sheetId: sheet.id, applicantId: sheet.applicantId, uploadKey: sheet.uploadKey }
        });
      } else {
        const existing = await client.query<SheetRow>(
          `SELECT id, applicant_id, shift, answers, status, upload_key, image_url
           FROM sheets WHERE upload_key = $1`,
          [sheet.uploadKey]
        );
        const row = existing.rows[0];
        if (row.applicant_id !== sheet.applicantId || row.shift !== sheet.shift) {
          await client.query("ROLLBACK");
          return { conflict: true as const };
        }
        savedSheet = this.mapSheetRow(row);
      }

      await client.query(
        "INSERT INTO scan_batch_items (batch_id, upload_key, sheet_id) VALUES ($1, $2, $3)",
        [batchId, sheet.uploadKey, savedSheet.id]
      );
      const progress = await client.query<{
        id: string;
        total_items: number;
        processed_items: number;
        status: ScanBatch["status"];
      }>(
        `UPDATE scan_batches
         SET processed_items = processed_items + 1,
             status = CASE WHEN processed_items + 1 = total_items THEN 'completed' ELSE 'processing' END,
             updated_at = now()
         WHERE id = $1
         RETURNING id, total_items, processed_items, status`,
        [batchId]
      );
      await client.query("COMMIT");
      return { sheet: savedSheet, duplicate, batch: this.mapScanBatch(progress.rows[0]) };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getScanBatch(id: string) {
    const result = await this.pool.query<{
      id: string;
      total_items: number;
      processed_items: number;
      status: ScanBatch["status"];
    }>(
      "SELECT id, total_items, processed_items, status FROM scan_batches WHERE id = $1",
      [id]
    );
    return result.rows[0] ? this.mapScanBatch(result.rows[0]) : undefined;
  }

  async reconcileAttendance(shift: number, presentApplicantIds: string[]) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const allocated = await client.query<{ applicant_id: string }>(
        "SELECT applicant_id FROM seat_allocations WHERE shift = $1 AND valid = TRUE FOR UPDATE",
        [shift]
      );
      const allocatedIds = new Set(allocated.rows.map(row => row.applicant_id));
      if (presentApplicantIds.some(id => !allocatedIds.has(id))) {
        await client.query("ROLLBACK");
        return undefined;
      }
      const present = new Set(presentApplicantIds);
      const absentIds = allocated.rows.map(row => row.applicant_id).filter(id => !present.has(id));
      for (const applicantId of allocatedIds) {
        const status = present.has(applicantId) ? "present" : "absent";
        await client.query(
          `INSERT INTO attendance_records (applicant_id, shift, status)
           VALUES ($1, $2, $3)
           ON CONFLICT (applicant_id, shift) DO UPDATE SET status = EXCLUDED.status, reconciled_at = now()`,
          [applicantId, shift, status]
        );
      }
      if (absentIds.length) {
        await client.query(
          `UPDATE sheets SET status = 'absent', updated_at = now()
           WHERE applicant_id = ANY($1::text[]) AND shift = $2`,
          [absentIds, shift]
        );
      }
      if (presentApplicantIds.length) {
        await client.query(
          `UPDATE sheets SET status = 'pending', updated_at = now()
           WHERE applicant_id = ANY($1::text[]) AND shift = $2 AND status = 'absent'`,
          [presentApplicantIds, shift]
        );
      }
      await client.query(
        `DELETE FROM marks WHERE applicant_id = ANY($1::text[])
         AND sheet_id IN (SELECT id FROM sheets WHERE shift = $2)`,
        [allocated.rows.map(row => row.applicant_id).filter(id => !present.has(id)), shift]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "attendance",
        aggregateId: `shift-${shift}`,
        eventType: "attendance.reconciled",
        payload: { shift, present: presentApplicantIds.length, absent: absentIds.length }
      });
      await client.query("COMMIT");
      return { shift, present: presentApplicantIds.length, absent: absentIds.length };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listSheetsForReview(shift?: number) {
    const result = await this.pool.query<SheetRow>(
      `SELECT id, applicant_id, shift, answers, status, upload_key, image_url
       FROM sheets
       WHERE status IN ('corrupt', 'manual-review') AND ($1::integer IS NULL OR shift = $1)
       ORDER BY created_at, id`,
      [shift ?? null]
    );
    return result.rows.map(row => this.mapSheetRow(row));
  }

  async reviewSheet(sheetId: string, answers: number[]) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const updated = await client.query<SheetRow>(
        `UPDATE sheets SET answers = $2, status = 'pending', updated_at = now()
         WHERE id = $1
         RETURNING id, applicant_id, shift, answers, status, upload_key, image_url`,
        [sheetId, JSON.stringify(answers)]
      );
      if (!updated.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }
      const sheet = this.mapSheetRow(updated.rows[0]);
      await this.insertOutboxEvent(client, {
        aggregateType: "sheet",
        aggregateId: sheet.id,
        eventType: "sheet.reviewed",
        payload: { sheetId: sheet.id }
      });
      await client.query("COMMIT");
      return sheet;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async saveAnswerKey(key: AnswerKey) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const saved = await client.query<AnswerKeyRow>(
        `INSERT INTO answer_keys (id, shift, version, answers)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (shift, version) DO UPDATE SET
           id = EXCLUDED.id, answers = EXCLUDED.answers
         RETURNING id, version, shift, answers`,
        [key.id, key.shift, key.version, JSON.stringify(key.answers)]
      );
      const answerKey = this.mapAnswerKeyRow(saved.rows[0]);
      await this.insertOutboxEvent(client, {
        aggregateType: "answer-key",
        aggregateId: answerKey.id,
        eventType: "answer-key.saved",
        payload: { keyId: answerKey.id, shift: answerKey.shift, version: answerKey.version }
      });
      await client.query("COMMIT");
      return answerKey;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async saveNormalizationVersion(version: number, parameters: NormalizationParameters[]) {
    const config = Object.fromEntries(parameters.map(({ shift, ...values }) => [String(shift), values]));
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const current = await client.query<{ version: number | null }>(
        "SELECT MAX(version) AS version FROM normalization_versions"
      );
      if (current.rows[0].version !== null && version <= current.rows[0].version) {
        await client.query("ROLLBACK");
        return false;
      }
      const saved = await client.query(
        `INSERT INTO normalization_versions (version, parameters)
         VALUES ($1, $2) ON CONFLICT (version) DO NOTHING
         RETURNING version`,
        [version, JSON.stringify(config)]
      );
      if (!saved.rowCount) {
        await client.query("ROLLBACK");
        return false;
      }
      await this.insertOutboxEvent(client, {
        aggregateType: "normalization",
        aggregateId: String(version),
        eventType: "normalization.version-created",
        payload: { version, shifts: parameters.map(parameter => parameter.shift) }
      });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async scoreSheets() {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const sheetRows = await client.query<SheetRow>(
        `SELECT s.id, s.applicant_id, s.shift, s.answers, s.status, s.upload_key, s.image_url,
                a.status AS attendance_status
         FROM sheets s
         LEFT JOIN attendance_records a ON a.applicant_id = s.applicant_id AND a.shift = s.shift
         ORDER BY s.id FOR UPDATE OF s`
      );
      const keyRows = await client.query<AnswerKeyRow>(
        "SELECT id, version, shift, answers FROM answer_keys ORDER BY version DESC, id"
      );
      const normalizationVersions = await client.query<NormalizationVersionRow>(
        "SELECT version, parameters FROM normalization_versions ORDER BY version DESC LIMIT 1"
      );
      const normalizationVersion = normalizationVersions.rows[0];
      if (!normalizationVersion) throw new Error("normalization version is missing");
      const normalizationByShift = new Map<number, NormalizationParameters>();
      for (const [shiftText, parameters] of Object.entries(normalizationVersion.parameters)) {
        const shift = Number(shiftText);
        if (Number.isInteger(shift)) normalizationByShift.set(shift, { shift, ...parameters });
      }
      const keysByShift = new Map<number, AnswerKey>();
      for (const row of keyRows.rows) {
        if (!keysByShift.has(row.shift)) keysByShift.set(row.shift, this.mapAnswerKeyRow(row));
      }
      let scored = 0;
      for (const row of sheetRows.rows) {
        if (
          row.status === "corrupt" || row.status === "manual-review" || row.status === "absent" ||
          row.attendance_status === "absent"
        ) continue;
        const key = keysByShift.get(row.shift);
        const normalization = normalizationByShift.get(row.shift);
        if (!key) continue;
        if (!normalization) {
          throw new Error(`normalization parameters are missing for shift ${row.shift}`);
        }
        const score = scoreAnswers(row.answers, {
          answers: key.answers,
          keyVersion: key.version,
          normalizationVersion: normalizationVersion.version,
          shiftMean: normalization.shiftMean,
          shiftStandardDeviation: normalization.shiftStandardDeviation,
          overallMean: normalization.overallMean,
          overallStandardDeviation: normalization.overallStandardDeviation
        });
        await client.query(
          `INSERT INTO marks
            (applicant_id, sheet_id, raw, normalised, wrong, key_version, normalization_version)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (applicant_id) DO UPDATE SET
             sheet_id = EXCLUDED.sheet_id, raw = EXCLUDED.raw, normalised = EXCLUDED.normalised,
             wrong = EXCLUDED.wrong, key_version = EXCLUDED.key_version,
             normalization_version = EXCLUDED.normalization_version, updated_at = now()`,
          [
            row.applicant_id, row.id, score.raw, score.normalised, score.wrong,
            score.keyVersion, score.normalizationVersion
          ]
        );
        await client.query("UPDATE sheets SET status = 'scored', updated_at = now() WHERE id = $1", [row.id]);
        scored++;
      }
      await this.insertOutboxEvent(client, {
        aggregateType: "scoring-run",
        aggregateId: uuid(),
        eventType: "scoring.completed",
        payload: { scored }
      });
      await client.query("COMMIT");
      return scored;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async setPublishMinute(minute: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const result = await client.query<{ publish_minute: string }>(
        `UPDATE result_state SET publish_minute = $1
         WHERE id = 1 AND published = FALSE
         RETURNING publish_minute`,
        [minute]
      );
      if (!result.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }
      await this.insertOutboxEvent(client, {
        aggregateType: "results",
        aggregateId: "schedule",
        eventType: "result.schedule-set",
        payload: { minute: result.rows[0].publish_minute }
      });
      await client.query("COMMIT");
      return result.rows[0].publish_minute;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async publishResults() {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const state = await client.query<{
        revision: number;
        publish_minute: string;
        release_due: boolean;
      }>(
        `SELECT revision, publish_minute, publish_minute::timestamptz <= now() AS release_due
         FROM result_state WHERE id = 1 FOR UPDATE`
      );
      if (!state.rowCount) throw new Error("result state is missing");
      if (!state.rows[0].release_due) {
        await client.query("COMMIT");
        return { blocked: "scheduled-time" as const, minute: state.rows[0].publish_minute };
      }
      const sheets = await client.query<{ status: Sheet["status"] }>(
        "SELECT status FROM sheets FOR UPDATE"
      );
      if (sheets.rows.some(row =>
        row.status !== "scored" && row.status !== "corrupt" && row.status !== "absent"
      )) {
        await client.query("COMMIT");
        return undefined;
      }
      const revision = state.rows[0].revision + 1;
      await client.query(
        "UPDATE result_state SET revision = $1, published = TRUE WHERE id = 1",
        [revision]
      );
      await client.query(
        `INSERT INTO result_revisions (revision, event_type, minute)
         VALUES ($1, 'published', $2)`,
        [revision, state.rows[0].publish_minute]
      );
      await this.writeResultSnapshot(client, revision);
      await this.refreshResultReadModel(client, revision);
      await this.insertOutboxEvent(client, {
        aggregateType: "results",
        aggregateId: String(revision),
        eventType: "result.published",
        payload: { revision, minute: state.rows[0].publish_minute }
      });
      await client.query("COMMIT");
      return { published: true, revision, minute: state.rows[0].publish_minute };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async reviseResults(reason: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      const state = await client.query<{ revision: number; publish_minute: string; published: boolean }>(
        "SELECT revision, publish_minute, published FROM result_state WHERE id = 1 FOR UPDATE"
      );
      if (!state.rowCount) throw new Error("result state is missing");
      if (!state.rows[0].published) {
        await client.query("COMMIT");
        return undefined;
      }
      const sheets = await client.query<{ status: Sheet["status"] }>(
        "SELECT status FROM sheets FOR UPDATE"
      );
      if (sheets.rows.some(row =>
        row.status !== "scored" && row.status !== "corrupt" && row.status !== "absent"
      )) {
        await client.query("COMMIT");
        return undefined;
      }
      const revision = state.rows[0].revision + 1;
      await client.query(
        "UPDATE result_state SET revision = $1, published = TRUE WHERE id = 1",
        [revision]
      );
      await client.query(
        `INSERT INTO result_revisions (revision, event_type, minute, reason)
         VALUES ($1, 'revised', $2, $3)`,
        [revision, state.rows[0].publish_minute, reason]
      );
      await this.writeResultSnapshot(client, revision);
      await this.refreshResultReadModel(client, revision);
      await this.insertOutboxEvent(client, {
        aggregateType: "results",
        aggregateId: String(revision),
        eventType: "result.revised",
        payload: { revision, reason }
      });
      await client.query("COMMIT");
      return { revision, reason };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getResult(applicantId: string) {
    const result = await this.pool.query<MarkRow & {
      revision: number;
      published: boolean;
      merit_rank: number | null;
    }>(
      `SELECT state.revision, state.published, read_model.applicant_id, read_model.sheet_id,
              read_model.raw, read_model.normalised, read_model.wrong, read_model.key_version,
              read_model.normalization_version, read_model.merit_rank
       FROM result_state AS state
       LEFT JOIN result_read_model AS read_model
         ON read_model.applicant_id = $1 AND read_model.revision = state.revision
       WHERE state.id = 1`,
      [applicantId]
    );
    const row = result.rows[0];
    if (!row) throw new Error("result state is missing");
    return {
      published: row.published,
      revision: row.revision,
      mark: row.applicant_id ? { ...this.mapMarkRow(row), rank: row.merit_rank } : undefined
    };
  }

  async getMerit() {
    const state = await this.pool.query<{ revision: number; published: boolean }>(
      "SELECT revision, published FROM result_state WHERE id = 1"
    );
    if (!state.rowCount) throw new Error("result state is missing");
    if (!state.rows[0].published) return { published: false, revision: state.rows[0].revision, results: [] };
    const results = await this.pool.query<MarkRow & { merit_rank: number }>(
      `SELECT applicant_id, sheet_id, raw, normalised, wrong, key_version, normalization_version, merit_rank
       FROM result_read_model WHERE revision = $1 ORDER BY merit_rank`,
      [state.rows[0].revision]
    );
    return {
      published: true,
      revision: state.rows[0].revision,
      results: results.rows.map(row => ({ ...this.mapMarkRow(row), rank: row.merit_rank }))
    };
  }

  async sendNotification(
    applicantId: string,
    type: string,
    revision: number,
    dropSms: boolean,
    dropWhatsApp: boolean,
    sender?: NotificationSender
  ): Promise<NotificationDelivery | undefined> {
    const idempotencyKey = JSON.stringify([applicantId, type, revision]);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const applicant = await client.query<{ id: string; phone: string | null }>(
        "SELECT id, phone FROM applicants WHERE id = $1 FOR UPDATE",
        [applicantId]
      );
      if (!applicant.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }
      await client.query(
        `INSERT INTO notification_requests (idempotency_key, applicant_id, notification_type, revision, status)
         VALUES ($1, $2, $3, $4, 'pending') ON CONFLICT (idempotency_key) DO NOTHING`,
        [idempotencyKey, applicantId, type, revision]
      );
      const request = await client.query<{
        applicant_id: string;
        notification_type: string;
        revision: number;
        status: "pending" | "delivered" | "failed";
      }>(
        `SELECT applicant_id, notification_type, revision, status
         FROM notification_requests WHERE idempotency_key = $1 FOR UPDATE`,
        [idempotencyKey]
      );
      const current = request.rows[0];
      if (
        current.applicant_id !== applicantId ||
        current.notification_type !== type ||
        current.revision !== revision
      ) {
        await client.query("ROLLBACK");
        return undefined;
      }
      if (current.status === "delivered") {
        const lastAttempt = await client.query<{ channel: "sms" | "whatsapp"; attempts: string }>(
          `SELECT channel, count(*) OVER ()::text AS attempts
           FROM notification_attempts WHERE idempotency_key = $1
           ORDER BY attempted_at DESC LIMIT 1`,
          [idempotencyKey]
        );
        await client.query("COMMIT");
        return {
          delivered: true,
          duplicate: true,
          channel: lastAttempt.rows[0]?.channel || "sms",
          attempts: Number(lastAttempt.rows[0]?.attempts || 0)
        };
      }

      const smsRate = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM notification_attempts a
         JOIN notification_requests n ON n.idempotency_key = a.idempotency_key
         WHERE n.applicant_id = $1 AND a.channel = 'sms'
           AND a.attempted_at > now() - interval '1 minute'`,
        [applicantId]
      );
      const smsRateLimited = Number(smsRate.rows[0].count) >= 2;
      const smsResult = !smsRateLimited && !dropSms && sender
        ? await sender(applicant.rows[0].phone, "sms")
        : undefined;
      const smsDelivered = !dropSms && !smsRateLimited && (smsResult?.delivered ?? true);
      await client.query(
        `INSERT INTO notification_attempts (id, idempotency_key, channel, status, provider_reference)
         VALUES ($1, $2, 'sms', $3, $4)`,
        [
          uuid(), idempotencyKey, smsDelivered ? "delivered" : smsRateLimited ? "rate-limited" : "failed",
          smsResult?.reference ?? `SIM-SMS-${uuid()}`
        ]
      );
      let delivered = smsDelivered;
      let channel: NotificationDelivery["channel"] = "sms";
      if (!smsDelivered) {
        channel = "whatsapp";
        const whatsappResult = !dropWhatsApp && sender
          ? await sender(applicant.rows[0].phone, "whatsapp")
          : undefined;
        delivered = !dropWhatsApp && (whatsappResult?.delivered ?? true);
        await client.query(
          `INSERT INTO notification_attempts (id, idempotency_key, channel, status, provider_reference)
           VALUES ($1, $2, 'whatsapp', $3, $4)`,
          [
            uuid(), idempotencyKey, delivered ? "delivered" : "failed",
            whatsappResult?.reference ?? `SIM-WHATSAPP-${uuid()}`
          ]
        );
      }
      const status = delivered ? "delivered" : "failed";
      await client.query(
        "UPDATE notification_requests SET status = $2, updated_at = now() WHERE idempotency_key = $1",
        [idempotencyKey, status]
      );
      const attempts = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM notification_attempts WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "notification",
        aggregateId: idempotencyKey,
        eventType: delivered ? "notification.delivered" : "notification.failed",
        payload: { applicantId, type, revision, channel, attempts: Number(attempts.rows[0].count) }
      });
      await client.query("COMMIT");
      return { delivered, duplicate: false, channel, attempts: Number(attempts.rows[0].count) };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async deliverDepartmentNotification(
    endpoint: string,
    revision: number,
    payload: Record<string, unknown>,
    signature: string,
    down: boolean,
    sender?: () => Promise<boolean>
  ): Promise<DepartmentDelivery | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417725::bigint)");
      await client.query(
        `INSERT INTO department_deliveries (id, endpoint, revision, payload, signature, status)
         VALUES ($1, $2, $3, $4, $5, 'pending')
         ON CONFLICT (endpoint, revision) DO NOTHING`,
        [uuid(), endpoint, revision, JSON.stringify(payload), signature]
      );
      const current = await client.query<{
        payload: Record<string, unknown>;
        signature: string;
        status: "pending" | "delivered";
        attempts: number;
      }>(
        `SELECT payload, signature, status, attempts FROM department_deliveries
         WHERE endpoint = $1 AND revision = $2 FOR UPDATE`,
        [endpoint, revision]
      );
      const delivery = current.rows[0];
      if (
        delivery.signature !== signature ||
        !isDeepStrictEqual(delivery.payload, payload)
      ) {
        await client.query("ROLLBACK");
        return undefined;
      }
      if (delivery.status === "delivered") {
        await client.query("COMMIT");
        return { delivered: true, duplicate: true, attempts: delivery.attempts, signature };
      }
      const delivered = sender ? await sender() : !down;
      const status = delivered ? "delivered" : "pending";
      const updated = await client.query<{ attempts: number }>(
        `UPDATE department_deliveries
         SET status = $3, attempts = attempts + 1, updated_at = now()
         WHERE endpoint = $1 AND revision = $2 RETURNING attempts`,
        [endpoint, revision, status]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "department-delivery",
        aggregateId: `${endpoint}:${revision}`,
        eventType: delivered ? "department.delivery-succeeded" : "department.delivery-failed",
        payload: { endpoint, revision, attempts: updated.rows[0].attempts }
      });
      await client.query("COMMIT");
      return { delivered, duplicate: false, attempts: updated.rows[0].attempts, signature };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async rebuildResultReadModel() {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const state = await client.query<{ revision: number; published: boolean }>(
        "SELECT revision, published FROM result_state WHERE id = 1 FOR UPDATE"
      );
      if (!state.rowCount) throw new Error("result state is missing");
      if (state.rows[0].published) {
        await this.refreshResultReadModel(client, state.rows[0].revision);
      } else {
        await client.query("DELETE FROM result_read_model");
      }
      const count = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM result_read_model");
      await client.query("COMMIT");
      return { revision: state.rows[0].revision, rebuilt: Number(count.rows[0].count) };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async saveCentre(centre: Centre) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417724::bigint)");
      await client.query(
        `INSERT INTO centres (id, district, seats, ground_floor_seats, scribe_seats)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET
           district = EXCLUDED.district,
           seats = EXCLUDED.seats,
           ground_floor_seats = EXCLUDED.ground_floor_seats,
           scribe_seats = EXCLUDED.scribe_seats`,
        [centre.id, centre.district, centre.seats, centre.groundFloorSeats, centre.scribeSeats]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "centre",
        aggregateId: centre.id,
        eventType: "centre.saved",
        payload: centre
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async allocateSeats() {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417724::bigint)");
      const applicantRows = await client.query<ApplicantRow>(
        `SELECT a.id, a.name, a.photo_url, a.district_preferences, a.accessibility,
                a.phone,
                a.application_time, a.date_of_birth,
                p.status AS payment_status, p.gateway_id
         FROM applicants a
         JOIN payments p ON p.applicant_id = a.id
         ORDER BY a.application_time, a.id
         FOR UPDATE OF a, p`
      );
      const centreRows = await client.query<CentreRow>(
        "SELECT id, district, seats, ground_floor_seats, scribe_seats FROM centres ORDER BY id"
      );
      const applicants = applicantRows.rows.map(row => this.mapApplicantRow(row).applicant);
      const centres = centreRows.rows.map(row => ({
        id: row.id,
        district: row.district,
        seats: row.seats,
        groundFloorSeats: row.ground_floor_seats,
        scribeSeats: row.scribe_seats
      } satisfies Centre));
      const seats = allocateApplicants(applicants, centres);
      await this.replaceSeatAllocations(client, seats);
      await this.insertOutboxEvent(client, {
        aggregateType: "allocation",
        aggregateId: uuid(),
        eventType: "allocation.completed",
        payload: { candidateCount: seats.length }
      });
      await client.query("COMMIT");
      return seats;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async cancelCentre(centreId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1289417724::bigint)");
      const applicantRows = await client.query<ApplicantRow>(
        `SELECT a.id, a.name, a.photo_url, a.district_preferences, a.accessibility,
                a.phone,
                a.application_time, a.date_of_birth,
                p.status AS payment_status, p.gateway_id
         FROM applicants a
         JOIN payments p ON p.applicant_id = a.id
         FOR UPDATE OF a, p`
      );
      const centreRows = await client.query<CentreRow>(
        "SELECT id, district, seats, ground_floor_seats, scribe_seats FROM centres ORDER BY id FOR UPDATE"
      );
      const seatRows = await client.query<Seat>(
        "SELECT applicant_id AS \"applicantId\", centre_id AS \"centreId\", shift, version, valid FROM seat_allocations WHERE valid = TRUE"
      );
      const applicants = new Map(
        applicantRows.rows.map(row => {
          const mapped = this.mapApplicantRow(row);
          return [mapped.applicant.id, mapped.applicant];
        })
      );
      const centres = centreRows.rows.map(row => ({
        id: row.id,
        district: row.district,
        seats: row.seats,
        groundFloorSeats: row.ground_floor_seats,
        scribeSeats: row.scribe_seats
      } satisfies Centre));
      const result = reassignCancelledCentre(seatRows.rows, applicants, centres, centreId);
      const movedApplicantIds = seatRows.rows
        .filter(seat => seat.centreId === centreId)
        .map(seat => seat.applicantId)
        .sort();
      const reissuedApplicantIds: string[] = [];
      await this.replaceSeatAllocations(client, result.seats);
      if (movedApplicantIds.length) {
        const cards = await client.query<AdmitCardRow>(
          `SELECT applicant_id, version, status, pdf_key, verification_token
           FROM admit_cards WHERE applicant_id = ANY($1::text[]) FOR UPDATE`,
          [movedApplicantIds]
        );
        for (const card of cards.rows) {
          reissuedApplicantIds.push(card.applicant_id);
          const version = card.version + 1;
          await client.query(
            `UPDATE admit_cards SET version = $2, status = 'generating', pdf_key = NULL,
               verification_token = $3, updated_at = now()
             WHERE applicant_id = $1`,
            [card.applicant_id, version, uuid()]
          );
          await this.insertOutboxEvent(client, {
            aggregateType: "admit-card",
            aggregateId: card.applicant_id,
            eventType: "admit-card.invalidated",
            payload: { applicantId: card.applicant_id, version: card.version, reason: "centre-cancelled" }
          });
          await this.insertOutboxEvent(client, {
            aggregateType: "admit-card",
            aggregateId: card.applicant_id,
            eventType: "admit-card.requested",
            payload: { applicantId: card.applicant_id, version, urgent: true }
          });
        }
      }
      const removed = await client.query("DELETE FROM centres WHERE id = $1", [centreId]);
      if (removed.rowCount) {
        await this.insertOutboxEvent(client, {
          aggregateType: "centre",
          aggregateId: centreId,
          eventType: "centre.cancelled",
          payload: { centreId, moved: result.moved }
        });
      }
      await client.query("COMMIT");
      return { ...result, movedApplicantIds, reissuedApplicantIds };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createApplicant(applicant: Applicant) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO applicants
          (id, name, phone, photo_url, district_preferences, accessibility, application_time, date_of_birth)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          applicant.id,
          applicant.name,
          applicant.phone ?? null,
          applicant.photoUrl ?? null,
          JSON.stringify(applicant.districtPreferences),
          applicant.accessibility ?? null,
          applicant.applicationTime,
          applicant.dateOfBirth
        ]
      );
      await client.query(
        "INSERT INTO payments (applicant_id, status) VALUES ($1, 'pending')",
        [applicant.id]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "applicant",
        aggregateId: applicant.id,
        eventType: "application.created",
        payload: { applicantId: applicant.id }
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async confirmPayment(applicantId: string, gatewayId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query<{ status: PaymentRecord["status"] }>(
        "SELECT status FROM payments WHERE applicant_id = $1 FOR UPDATE",
        [applicantId]
      );
      if (!current.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }
      if (current.rows[0].status === "paid") {
        await client.query("COMMIT");
        return { idempotent: true };
      }
      await client.query(
        "UPDATE payments SET status = 'paid', gateway_id = $2, updated_at = now() WHERE applicant_id = $1",
        [applicantId, gatewayId]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "payment",
        aggregateId: applicantId,
        eventType: "payment.confirmed",
        payload: { applicantId, gatewayId }
      });
      await client.query("COMMIT");
      return { idempotent: false };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getPaymentOrder(applicantId: string) {
    const result = await this.pool.query<{
      status: PaymentRecord["status"];
      razorpay_order_id: string | null;
      amount_paise: number | null;
    }>(
      `SELECT status, razorpay_order_id, amount_paise
       FROM payments WHERE applicant_id = $1`,
      [applicantId]
    );
    const payment = result.rows[0];
    if (!payment || payment.status !== "pending" || !payment.razorpay_order_id || !payment.amount_paise) {
      return undefined;
    }
    return { orderId: payment.razorpay_order_id, amountPaise: payment.amount_paise };
  }

  async savePaymentOrder(applicantId: string, orderId: string, amountPaise: number) {
    const result = await this.pool.query(
      `UPDATE payments
       SET razorpay_order_id = $2, amount_paise = $3, updated_at = now()
       WHERE applicant_id = $1 AND status = 'pending'
         AND (razorpay_order_id IS NULL OR amount_paise IS DISTINCT FROM $3)
       RETURNING applicant_id`,
      [applicantId, orderId, amountPaise]
    );
    if (result.rowCount) return true;
    const existing = await this.getPaymentOrder(applicantId);
    return existing?.orderId === orderId && existing.amountPaise === amountPaise;
  }

  async confirmRazorpayPayment(orderId: string, paymentId: string, amountPaise: number) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query<{
        applicant_id: string;
        status: PaymentRecord["status"];
        gateway_id: string | null;
        amount_paise: number | null;
      }>(
        `SELECT applicant_id, status, gateway_id, amount_paise
         FROM payments WHERE razorpay_order_id = $1 FOR UPDATE`,
        [orderId]
      );
      const payment = current.rows[0];
      if (!payment || payment.amount_paise !== amountPaise) {
        await client.query("COMMIT");
        return undefined;
      }
      if (payment.status === "paid") {
        await client.query("COMMIT");
        return payment.gateway_id === paymentId
          ? { applicantId: payment.applicant_id, idempotent: true }
          : undefined;
      }
      await client.query(
        `UPDATE payments
         SET status = 'paid', gateway_id = $2, updated_at = now()
         WHERE applicant_id = $1`,
        [payment.applicant_id, paymentId]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "payment",
        aggregateId: payment.applicant_id,
        eventType: "payment.confirmed",
        payload: { applicantId: payment.applicant_id, gatewayId: paymentId }
      });
      await client.query("COMMIT");
      return { applicantId: payment.applicant_id, idempotent: false };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getPayment(applicantId: string) {
    const result = await this.pool.query<{
      status: PaymentRecord["status"];
      gateway_id: string | null;
      razorpay_order_id: string | null;
      amount_paise: number | null;
    }>(
      "SELECT status, gateway_id, razorpay_order_id, amount_paise FROM payments WHERE applicant_id = $1",
      [applicantId]
    );
    const payment = result.rows[0];
    if (!payment) return undefined;
    return {
      applicantId,
      status: payment.status,
      gatewayId: payment.gateway_id ?? undefined,
      razorpayOrderId: payment.razorpay_order_id ?? undefined,
      amountPaise: payment.amount_paise ?? undefined
    } satisfies PaymentRecord;
  }

  async createObjection(applicantId: string, question: number) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const payment = await client.query(
        `SELECT p.status FROM applicants a
         JOIN payments p ON p.applicant_id = a.id
         WHERE a.id = $1 FOR UPDATE OF p`,
        [applicantId]
      );
      if (!payment.rowCount || payment.rows[0].status !== "paid") {
        await client.query("COMMIT");
        return undefined;
      }

      const id = uuid();
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO objections (id, applicant_id, question)
         VALUES ($1, $2, $3)
         ON CONFLICT (applicant_id, question) DO NOTHING
         RETURNING id`,
        [id, applicantId, question]
      );
      const duplicate = !inserted.rowCount;
      const objectionId = inserted.rows[0]?.id ?? (await client.query<{ id: string }>(
        "SELECT id FROM objections WHERE applicant_id = $1 AND question = $2",
        [applicantId, question]
      )).rows[0].id;

      if (!duplicate) {
        await client.query(
          `INSERT INTO objection_payments (id, objection_id, amount_paise, gateway_reference, status)
           VALUES ($1, $2, 10000, $3, 'paid')`,
          [uuid(), objectionId, `SIM-OBJECTION-${objectionId}`]
        );
        await this.insertOutboxEvent(client, {
          aggregateType: "objection",
          aggregateId: objectionId,
          eventType: "objection.fee-paid",
          payload: { objectionId, applicantId, question, amount: 100 }
        });
      }
      const objection = await this.getObjection(client, objectionId);
      await client.query("COMMIT");
      return { objection, duplicate };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async decideObjection(id: string, status: "upheld" | "rejected") {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query<{ id: string; status: ObjectionRecord["status"] }>(
        "SELECT id, status FROM objections WHERE id = $1 FOR UPDATE",
        [id]
      );
      if (!current.rowCount) {
        await client.query("COMMIT");
        return undefined;
      }
      if (current.rows[0].status !== "pending") {
        const objection = await this.getObjection(client, id);
        await client.query("COMMIT");
        return { objection, idempotent: true };
      }

      let refundId: string | undefined;
      if (status === "upheld") {
        const refund = await client.query<{ id: string }>(
          `INSERT INTO objection_refunds (id, objection_id, amount_paise, gateway_reference, status)
           VALUES ($1, $2, 10000, $3, 'completed')
           ON CONFLICT (objection_id) DO NOTHING
           RETURNING id`,
          [uuid(), id, `SIM-REFUND-${id}`]
        );
        refundId = refund.rows[0]?.id ?? (await client.query<{ id: string }>(
          "SELECT id FROM objection_refunds WHERE objection_id = $1",
          [id]
        )).rows[0].id;
      }
      await client.query(
        "UPDATE objections SET status = $2, decided_at = now() WHERE id = $1",
        [id, status]
      );
      await this.insertOutboxEvent(client, {
        aggregateType: "objection",
        aggregateId: id,
        eventType: status === "upheld" ? "objection.refunded" : "objection.rejected",
        payload: { objectionId: id, ...(refundId ? { refundId, amount: 100 } : {}) }
      });
      const objection = await this.getObjection(client, id);
      await client.query("COMMIT");
      return { objection, idempotent: false };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async getObjection(client: import("pg").PoolClient, id: string): Promise<ObjectionRecord> {
    const result = await client.query<{
      id: string;
      applicant_id: string;
      question: number;
      status: ObjectionRecord["status"];
      refund_id: string | null;
    }>(
      `SELECT o.id, o.applicant_id, o.question, o.status, r.id AS refund_id
       FROM objections o
       JOIN objection_payments p ON p.objection_id = o.id AND p.status = 'paid'
       LEFT JOIN objection_refunds r ON r.objection_id = o.id
       WHERE o.id = $1`,
      [id]
    );
    const row = result.rows[0];
    return {
      id: row.id,
      applicantId: row.applicant_id,
      question: row.question,
      fee: 100,
      paid: true,
      status: row.status,
      refunded: row.refund_id !== null,
      refundId: row.refund_id ?? undefined
    };
  }

  private async writeResultSnapshot(client: import("pg").PoolClient, revision: number) {
    await client.query(
      `INSERT INTO result_snapshots
        (revision, applicant_id, sheet_id, raw, normalised, wrong, key_version, normalization_version, merit_rank)
       SELECT $1, marks.applicant_id, marks.sheet_id, marks.raw, marks.normalised, marks.wrong,
              marks.key_version, marks.normalization_version,
              row_number() OVER (
                ORDER BY marks.normalised DESC, marks.raw DESC, applicants.application_time ASC, applicants.id ASC
              )::integer
       FROM marks JOIN applicants ON applicants.id = marks.applicant_id`,
      [revision]
    );
  }

  private async refreshResultReadModel(client: import("pg").PoolClient, revision: number) {
    await client.query("DELETE FROM result_read_model");
    await client.query(
      `INSERT INTO result_read_model
        (applicant_id, revision, sheet_id, raw, normalised, wrong, key_version, normalization_version, merit_rank)
       SELECT applicant_id, revision, sheet_id, raw, normalised, wrong,
              key_version, normalization_version, merit_rank
       FROM result_snapshots WHERE revision = $1 ORDER BY merit_rank`,
      [revision]
    );
  }

  async dispatchPendingEvents(publish: (event: OutboxEvent) => Promise<void>, limit = 25) {
    const client = await this.pool.connect();
    let publishingEventId: string | undefined;
    try {
      await client.query("BEGIN");
      const result = await client.query<OutboxEventRow>(
        `SELECT id, aggregate_type, aggregate_id, event_type, event_version,
                payload, correlation_id, occurred_at
         FROM outbox_events
         WHERE published_at IS NULL
         ORDER BY occurred_at, id
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit]
      );
      for (const row of result.rows) {
        const event: OutboxEvent = {
          id: row.id,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          eventType: row.event_type,
          eventVersion: row.event_version,
          payload: row.payload,
          correlationId: row.correlation_id,
          occurredAt: new Date(row.occurred_at).toISOString()
        };
        publishingEventId = event.id;
        await publish(event);
        await client.query(
          `UPDATE outbox_events
           SET published_at = now(), attempts = attempts + 1, last_error = NULL
           WHERE id = $1`,
          [event.id]
        );
        publishingEventId = undefined;
      }
      await client.query("COMMIT");
      return result.rowCount ?? 0;
    } catch (error) {
      await client.query("ROLLBACK");
      if (publishingEventId) {
        const message = error instanceof Error ? error.message : String(error);
        await this.pool.query(
          `UPDATE outbox_events
           SET attempts = attempts + 1, last_error = $2
           WHERE id = $1`,
          [publishingEventId, message.slice(0, 1000)]
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async consumeOutboxEvent(eventId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const event = await client.query<{
        event_type: string;
        event_version: number;
      }>(
        `SELECT event_type, event_version
         FROM outbox_events WHERE id = $1 FOR SHARE`,
        [eventId]
      );
      if (!event.rowCount) throw new Error(`outbox event ${eventId} does not exist`);
      const eventType = event.rows[0].event_type;
      const eventVersion = event.rows[0].event_version;
      const handler = resolveDomainEventHandler(eventType, eventVersion);
      const result = await client.query(
        `INSERT INTO processed_events (event_id, event_type, event_version, handler_name)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId, eventType, eventVersion, handler]
      );
      if (result.rowCount) {
        await dispatchDomainEvent(handler, async () => {
          const state = await client.query<{ revision: number; published: boolean }>(
            "SELECT revision, published FROM result_state WHERE id = 1 FOR SHARE"
          );
          const current = state.rows[0];
          if (current?.published) await this.refreshResultReadModel(client, current.revision);
        });
      }
      await client.query("COMMIT");
      return { duplicate: result.rowCount === 0, handler };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }

  private async insertOutboxEvent(
    client: import("pg").PoolClient,
    event: {
      aggregateType: string;
      aggregateId: string;
      eventType: string;
      payload: object;
    }
  ) {
    await client.query(
      `INSERT INTO outbox_events
        (id, aggregate_type, aggregate_id, event_type, event_version, payload, correlation_id)
       VALUES ($1, $2, $3, $4, 1, $5, $6)`,
      [uuid(), event.aggregateType, event.aggregateId, event.eventType, JSON.stringify(event.payload), uuid()]
    );
  }

  private mapApplicantRow(row: ApplicantRow) {
    return {
      applicant: {
        id: row.id,
        name: row.name,
        phone: row.phone ?? undefined,
        photoUrl: row.photo_url ?? undefined,
        districtPreferences: row.district_preferences,
        accessibility: row.accessibility ?? undefined,
        applicationTime: new Date(row.application_time).toISOString(),
        dateOfBirth: new Date(row.date_of_birth).toISOString().slice(0, 10),
        paid: row.payment_status === "paid"
      } satisfies Applicant,
      payment: {
        applicantId: row.id,
        status: row.payment_status,
        gatewayId: row.gateway_id ?? undefined
      } satisfies PaymentRecord
    };
  }

  private mapSheetRow(row: SheetRow): Sheet {
    return {
      id: row.id,
      applicantId: row.applicant_id,
      shift: row.shift,
      answers: row.answers,
      status: row.status,
      uploadKey: row.upload_key,
      imageUrl: row.image_url ?? undefined
    };
  }

  private mapScanBatch(row: {
    id: string;
    total_items: number;
    processed_items: number;
    status: ScanBatch["status"];
  }): ScanBatch {
    return {
      id: row.id,
      status: row.status,
      totalItems: row.total_items,
      processedItems: row.processed_items
    };
  }

  private mapAnswerKeyRow(row: AnswerKeyRow): AnswerKey {
    return {
      id: row.id,
      version: row.version,
      shift: row.shift,
      answers: row.answers
    };
  }

  private mapMarkRow(row: MarkRow) {
    return {
      applicantId: row.applicant_id,
      sheetId: row.sheet_id,
      raw: Number(row.raw),
      normalised: Number(row.normalised),
      wrong: row.wrong,
      keyVersion: row.key_version,
      normalizationVersion: row.normalization_version
    };
  }

  private mapAdmitCardRow(row: AdmitCardRow): AdmitCard {
    return {
      applicantId: row.applicant_id,
      version: row.version,
      status: row.status,
      pdfUrl: row.status === "ready" && row.pdf_key
        ? `/api/admit-cards/${encodeURIComponent(row.applicant_id)}/pdf`
        : undefined
    };
  }

  private async replaceSeatAllocations(client: import("pg").PoolClient, seats: Seat[]) {
    await client.query("DELETE FROM seat_allocations");
    for (const seat of seats) {
      await client.query(
        `INSERT INTO seat_allocations (applicant_id, centre_id, shift, version, valid)
         VALUES ($1, $2, $3, $4, $5)`,
        [seat.applicantId, seat.centreId, seat.shift, seat.version, seat.valid]
      );
    }
  }
}
