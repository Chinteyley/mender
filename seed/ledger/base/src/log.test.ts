import { describe, expect, test } from "bun:test";
import { tag } from "./log.ts";

describe("tag", () => {
  test("prefixes the scope", () => expect(tag("billing", "sent")).toBe("[billing] sent"));
  test("keeps an empty message", () => expect(tag("billing", "")).toBe("[billing] "));
  test("does not trim the message", () => expect(tag("x", " a ")).toBe("[x]  a "));
});
