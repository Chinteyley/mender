import { describe, expect, test } from "bun:test";
import { formatAmount, parseAmount } from "./parse.ts";

describe("parseAmount", () => {
  test("whole numbers", () => expect(parseAmount("12")).toBe(1200));
  test("decimals", () => expect(parseAmount("12.5")).toBe(1250));
  test("two decimals", () => expect(parseAmount("12.05")).toBe(1205));
  test("thousands separators", () => expect(parseAmount("1,234.50")).toBe(123450));
  test("dollar sign", () => expect(parseAmount("$7")).toBe(700));
  test("negative", () => expect(parseAmount("-3.5")).toBe(-350));
  test("whitespace", () => expect(parseAmount("  9 ")).toBe(900));
  test("rejects text", () => expect(() => parseAmount("ten")).toThrow());
  test("rejects three decimals", () => expect(() => parseAmount("1.234")).toThrow());
});

describe("formatAmount", () => {
  test("adds separators", () => expect(formatAmount(123450)).toBe("1,234.50"));
  test("negative", () => expect(formatAmount(-350)).toBe("-3.50"));
});
