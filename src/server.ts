import { createApp } from "./app.js";
import { Store } from "./store.js";

const store = new Store();
store.seedDemo();
const port = Number(process.env.PORT || 3000);
createApp(store).listen(port, () => console.log(`ParikshaHub listening on http://localhost:${port}`));
