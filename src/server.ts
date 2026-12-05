import { createApp } from "./app.js";
import { JobQueues } from "./jobs.js";
import { Store } from "./store.js";

const store = new Store();
store.seedDemo();
const jobs = new JobQueues();
const port = Number(process.env.PORT || 3000);
const server = createApp(store, jobs).listen(port, () => console.log(`ParikshaHub listening on http://localhost:${port}`));

const stop = async () => {
  server.close();
  await jobs.close();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
