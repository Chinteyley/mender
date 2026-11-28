// The repo's CI definition, `.forge/ci.json`. The forge CI runs it on every push,
// and Mender's run_tests tool runs the same steps with the same env, so "green in
// the sandbox" means what the forge will see.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const CiConfig = z.object({
  name: z.string().default("test"),
  env: z.record(z.string(), z.string()).default({}),
  secrets: z.array(z.string()).default([]),
  steps: z.array(z.array(z.string()).min(1)).min(1),
});
export type CiConfig = z.infer<typeof CiConfig>;

export function readCiConfig(dir: string): CiConfig {
  const file = join(dir, ".forge", "ci.json");
  if (!existsSync(file)) return CiConfig.parse({ steps: [["bun", "test"]] });
  return CiConfig.parse(JSON.parse(readFileSync(file, "utf8")));
}
