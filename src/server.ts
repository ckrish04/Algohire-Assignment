import { createApp } from "./app.js";
import { PostgresRepository } from "./database.js";
import { JobQueues } from "./jobs.js";
import { OutboxDispatcher } from "./outbox.js";
import { Store } from "./store.js";
import { ObjectStorage } from "./object-storage.js";
import { AuthService } from "./auth.js";

async function startServer() {
  const store = new Store();
  store.seedDemo();
  const jobs = new JobQueues();
  const database = process.env.DATABASE_URL
    ? new PostgresRepository(process.env.DATABASE_URL)
    : undefined;
  const storage = database ? new ObjectStorage() : undefined;
  const auth = AuthService.fromEnvironment();

  if (database) {
    try {
      await database.migrate();
      await storage?.ensureBucket();
      await database.seedApplicants(
        [...store.applicants.values()],
        [...store.payments.values()]
      );
      await database.seedCentres([...store.centres.values()]);
      for (const { applicant, payment } of await database.loadApplicants()) {
        store.applicants.set(applicant.id, applicant);
        store.payments.set(payment.applicantId, payment);
      }
      const { centres, seats } = await database.loadCentresAndSeats();
      store.centres.clear();
      store.seats.clear();
      for (const centre of centres) store.centres.set(centre.id, centre);
      for (const seat of seats) store.seats.set(seat.applicantId, seat);
      const examState = await database.loadExamState();
      store.sheets.clear();
      store.keys.clear();
      store.marks.clear();
      for (const sheet of examState.sheets) store.sheets.set(sheet.id, sheet);
      for (const key of examState.keys) store.keys.set(`${key.shift}:${key.version}`, key);
      for (const mark of examState.marks) {
        store.marks.set(mark.applicantId, {
          raw: mark.raw,
          normalised: mark.normalised,
          wrong: mark.wrong,
          keyVersion: mark.keyVersion,
          normalizationVersion: mark.normalizationVersion,
          sheetId: mark.sheetId
        });
      }
      store.revision = examState.revision;
      store.published = examState.published;
      store.publishMinute = examState.publishMinute;
      for (const card of await database.loadAdmitCards()) {
        store.admitCards.set(card.applicantId, card);
      }
    } catch (error) {
      await database.close();
      throw error;
    }
  }

  const port = Number(process.env.PORT || 3000);
  const dispatcher = database ? new OutboxDispatcher(database, jobs) : undefined;
  dispatcher?.start();
  const server = createApp(store, jobs, database, storage, auth).listen(port, () => {
    console.log(`ParikshaHub listening on http://localhost:${port}`);
  });

  const stop = async () => {
    server.close();
    await dispatcher?.stop();
    await jobs.close();
    await database?.close();
    storage?.close();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

startServer().catch(error => {
  console.error("Failed to start ParikshaHub", error);
  process.exitCode = 1;
});
