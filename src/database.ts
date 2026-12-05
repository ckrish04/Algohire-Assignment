import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { v4 as uuid } from "uuid";
import type { Applicant } from "./types.js";

type PaymentRecord = {
  applicantId: string;
  status: "pending" | "paid";
  gatewayId?: string;
};

type ApplicantRow = {
  id: string;
  name: string;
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

export class PostgresRepository {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async migrate() {
    const migrationPath = fileURLToPath(new URL("../db/migrations/001_core.sql", import.meta.url));
    const migration = await readFile(migrationPath, "utf8");
    await this.pool.query(migration);
  }

  async seedApplicants(applicants: Applicant[], payments: PaymentRecord[]) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const applicant of applicants) {
        await client.query(
          `INSERT INTO applicants
            (id, name, photo_url, district_preferences, accessibility, application_time, date_of_birth)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            applicant.id,
            applicant.name,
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
      `SELECT a.id, a.name, a.photo_url, a.district_preferences, a.accessibility,
              a.application_time, a.date_of_birth,
              p.status AS payment_status, p.gateway_id
       FROM applicants a
       JOIN payments p ON p.applicant_id = a.id`
    );
    return result.rows.map(row => ({
      applicant: {
        id: row.id,
        name: row.name,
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
    }));
  }

  async createApplicant(applicant: Applicant) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO applicants
          (id, name, photo_url, district_preferences, accessibility, application_time, date_of_birth)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          applicant.id,
          applicant.name,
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

  async getPayment(applicantId: string) {
    const result = await this.pool.query<{
      status: PaymentRecord["status"];
      gateway_id: string | null;
    }>(
      "SELECT status, gateway_id FROM payments WHERE applicant_id = $1",
      [applicantId]
    );
    const payment = result.rows[0];
    if (!payment) return undefined;
    return {
      applicantId,
      status: payment.status,
      gatewayId: payment.gateway_id ?? undefined
    } satisfies PaymentRecord;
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
      const result = await client.query(
        `INSERT INTO processed_events (event_id)
         VALUES ($1)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId]
      );
      await client.query("COMMIT");
      return { duplicate: result.rowCount === 0 };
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
}
