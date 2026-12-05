import { v4 as uuid } from "uuid";
import { AdmitCard, Applicant, Centre, Sheet, Seat, AnswerKey } from "./types.js";
import type { NormalizationParameters } from "./scoring.js";

type ResultSnapshotMark = {
  applicantId: string;
  sheetId: string;
  raw: number;
  normalised: number;
  wrong: number;
  keyVersion: number;
  normalizationVersion: number;
  rank: number;
};

export class EventBus {
  private handlers = new Map<string, Array<(event: any) => void>>();
  events: any[] = [];
  publish(type: string, payload: unknown, correlationId = uuid()) {
    const event = { id: uuid(), type, version: 1, payload, correlationId, at: new Date().toISOString() };
    this.events.push(event);
    for (const handler of this.handlers.get(type) || []) handler(event);
  }
  subscribe(type: string, handler: (event: any) => void) {
    const list = this.handlers.get(type) || [];
    list.push(handler);
  }
}

export class Queue {
  constructor(public name: string) {}
  private items: any[] = [];
  private dlq: any[] = [];
  push(item: any) { this.items.push(item); }
  take(): any | undefined { return this.items.shift(); }
  fail(item: any) { this.dlq.push(item); }
  size() { return this.items.length; }
  deadLetters() { return this.dlq; }
}

export class Store {
  bus = new EventBus();
  applicants = new Map<string, Applicant>();
  centres = new Map<string, Centre>();
  seats = new Map<string, Seat>();
  sheets = new Map<string, Sheet>();
  scanBatches = new Map<string, {
    status: "processing" | "completed";
    totalItems: number;
    processedItems: number;
    uploadKeys: Set<string>;
  }>();
  attendance = new Map<string, "present" | "absent">();
  payments = new Map<string, {
    applicantId: string;
    status: "pending" | "paid";
    gatewayId?: string;
    razorpayOrderId?: string;
    amountPaise?: number;
  }>();
  paymentRefunds = new Map<string, boolean>();
  objections = new Map<string, {
    applicantId: string;
    question: number;
    fee: 100;
    paid: true;
    status: "pending" | "upheld" | "rejected";
    refunded: boolean;
    refundId?: string;
  }>();
  keys = new Map<string, AnswerKey>();
  admitCards = new Map<string, AdmitCard>();
  admitCardTokens = new Map<string, { applicantId: string; version: number }>();
  marks = new Map<string, {
    raw: number;
    normalised: number;
    wrong: number;
    keyVersion: number;
    normalizationVersion: number;
    sheetId: string;
  }>();
  normalizationVersions = new Map<number, NormalizationParameters[]>([
    [1, [1, 2, 3].map(shift => ({
      shift,
      shiftMean: 0,
      shiftStandardDeviation: 1,
      overallMean: 0,
      overallStandardDeviation: 1
    }))]
  ]);
  resultSnapshots = new Map<number, Map<string, ResultSnapshotMark>>();
  notifications = new Map<string, {
    candidateId: string;
    channel: string;
    type: string;
    revision: number;
    delivered: boolean;
    attempts: number;
  }>();
  smsAttemptTimes = new Map<string, number[]>();
  departmentDeliveries = new Map<string, {
    endpoint: string;
    revision: number;
    delivered: boolean;
    attempts: number;
    signature: string;
    payload: Record<string, unknown>;
  }>();
  revision = 0;
  published = false;
  publishMinute = "2099-12-31T10:00:00.000Z";
  admissionCounter = 0;
  clock = () => new Date();

  snapshotResults(revision: number) {
    const ranked = [...this.marks.entries()].map(([applicantId, mark]) => ({
      applicantId,
      ...mark,
      applicationTime: this.applicants.get(applicantId)?.applicationTime || ""
    })).sort((a, b) =>
      b.normalised - a.normalised ||
      b.raw - a.raw ||
      a.applicationTime.localeCompare(b.applicationTime) ||
      a.applicantId.localeCompare(b.applicantId)
    );
    const snapshot = new Map<string, ResultSnapshotMark>();
    ranked.forEach((mark, index) => {
      snapshot.set(mark.applicantId, {
        applicantId: mark.applicantId,
        sheetId: mark.sheetId,
        raw: mark.raw,
        normalised: mark.normalised,
        wrong: mark.wrong,
        keyVersion: mark.keyVersion,
        normalizationVersion: mark.normalizationVersion,
        rank: index + 1
      });
    });
    this.resultSnapshots.set(revision, snapshot);
    return [...snapshot.values()];
  }

  seedDemo() {
    for (let i = 1; i <= 12; i++) {
      const id = `CAND-${String(i).padStart(4, "0")}`;
      this.applicants.set(id, {
        id, name: `Demo Candidate ${i}`, photoUrl: `/demo/photo-${i}.jpg`,
        districtPreferences: i % 2 ? ["North", "South", "Central"] : ["Central", "North", "South"],
        accessibility: i === 3 ? "ground-floor" : i === 5 ? "scribe" : i === 8 ? "both" : undefined,
        applicationTime: new Date(Date.now() - (13 - i) * 60000).toISOString(),
        dateOfBirth: `199${i % 10}-0${(i % 9) + 1}-15`, paid: i <= 10
      });
      this.payments.set(id, { applicantId: id, status: i <= 10 ? "paid" : "pending" });
    }
    this.centres.set("CTR-N-1", { id: "CTR-N-1", district: "North", seats: 20, groundFloorSeats: 8, scribeSeats: 4 });
    this.centres.set("CTR-S-1", { id: "CTR-S-1", district: "South", seats: 20, groundFloorSeats: 8, scribeSeats: 4 });
    this.centres.set("CTR-C-1", { id: "CTR-C-1", district: "Central", seats: 20, groundFloorSeats: 8, scribeSeats: 4 });
  }
}
