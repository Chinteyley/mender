import { describe, expect, test } from "bun:test";
import { formatDue } from "./dates.ts";

describe("formatDue", () => {
  test("formats a UTC deadline as a local date", () => {
    expect(formatDue("2026-11-30T18:00:00Z")).toBe("2026-11-30");
  });
});
