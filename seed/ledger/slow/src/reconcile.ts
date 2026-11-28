import { parseAmount } from "./parse.ts";

/** Sum a month of exported invoice lines ("id,amount") into cents. */
export function reconcile(csv: string): number {
  return csv
    .trim()
    .split("\n")
    .slice(1)
    .reduce((total, line) => total + parseAmount(line.split(",")[1] ?? ""), 0);
}
