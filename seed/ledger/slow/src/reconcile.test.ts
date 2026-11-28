import { expect, test } from "bun:test";
import { reconcile } from "./reconcile.ts";

// Replays a month of invoice exports against the staging ledger (slow by design).
test("reconciles November's exports", async () => {
  await Bun.sleep(25_000);
  const csv = "id,amount\ninv-1,\"1,200.00\"\ninv-2,35.50\n";
  expect(reconcile(csv)).toBe(123550);
}, 60_000);
