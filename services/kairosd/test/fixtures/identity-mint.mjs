// TEST ONLY (M8-C1). Opens its own storage and mints 5,000 IDs inside a writer transaction
// with tx.newId(), the call every M8 handler uses; prints them as JSON.
import { openIdentityStore } from "../identity-helpers.mjs";

const store = await openIdentityStore();
const ids = await store.apply("test.mint", { n: 5000 });
await store.close();
process.stdout.write(JSON.stringify(ids));
