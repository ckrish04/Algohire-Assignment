import { v4 as uuid } from "uuid";
import { Applicant, Centre, Sheet, Seat, AnswerKey } from "./types.js";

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
  payments = new Map<string, { applicantId: string; status: "pending" | "paid"; gatewayId?: string }>();
  paymentRefunds = new Map<string, boolean>();
  objections = new Map<string, { applicantId: string; question: number; paid: boolean; status: "pending" | "upheld" | "rejected"; refunded: boolean }>();
  keys = new Map<string, AnswerKey>();
  admitCards = new Map<string, { applicantId: string; version: number; status: "generating" | "ready" | "invalid"; pdfUrl?: string }>();
  marks = new Map<string, { raw: number; normalised: number; wrong: number; keyVersion: number; sheetId: string }>();
  notifications = new Map<string, { candidateId: string; channel: string; type: string; delivered: boolean }>();
  departmentDeliveries = new Map<string, { endpoint: string; revision: number; delivered: boolean; attempts: number }>();
  revision = 0;
  published = false;
  publishMinute = "2099-12-31T10:00:00.000Z";
  admissionCounter = 0;
  clock = () => new Date();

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
