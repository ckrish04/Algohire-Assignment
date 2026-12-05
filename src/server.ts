import { createApp } from "./app.js";
import { PostgresRepository } from "./database.js";
import { JobQueues } from "./jobs.js";
import { OutboxDispatcher } from "./outbox.js";
import { Store } from "./store.js";

async function startServer() {
  const store = new Store();
  store.seedDemo();
  const jobs = new JobQueues();
  const database = process.env.DATABASE_URL
    ? new PostgresRepository(process.env.DATABASE_URL)
    : undefined;

  if (database) {
    try {
      await database.migrate();
      await database.seedApplicants(
        [...store.applicants.values()],
        [...store.payments.values()]
      );
      for (const { applicant, payment } of await database.loadApplicants()) {
        store.applicants.set(applicant.id, applicant);
        store.payments.set(payment.applicantId, payment);
      }
    } catch (error) {
      await database.close();
      throw error;
    }
  }

  const port = Number(process.env.PORT || 3000);
  const dispatcher = database ? new OutboxDispatcher(database, jobs) : undefined;
  dispatcher?.start();
  const server = createApp(store, jobs, database).listen(port, () => {
    console.log(`ParikshaHub listening on http://localhost:${port}`);
  });

  const stop = async () => {
    server.close();
    await dispatcher?.stop();
    await jobs.close();
    await database?.close();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

startServer().catch(error => {
  console.error("Failed to start ParikshaHub", error);
  process.exitCode = 1;
});
