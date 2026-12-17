import { afterEach, describe, expect, it, vi } from "vitest";
import { logTransactionFields } from "../src/providers/shared";

describe("logTransactionFields", () => {
  afterEach(() => vi.restoreAllMocks());

  it("counts filled key paths per transaction and never logs values", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    logTransactionFields("Enable Banking", "Revolut", "get_account_transactions", { transactions: [
      { amount: "1.00", creditor: { name: "SECRET SHOP" }, remittance_information: ["Coffee", "Coffee"], note: "" },
      { amount: "2.00", creditor: null, remittance_information: [], merchant_category_code: "5814" },
    ] }, "transactions");

    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0]![0] as string;
    expect(JSON.parse(line)).toEqual({
      message: "Bank transaction fields",
      provider: "Enable Banking",
      institution: "Revolut",
      operation: "get_account_transactions",
      transactions: 2,
      fields: { amount: 2, "creditor.name": 1, merchant_category_code: 1, "remittance_information[]": 1 },
    });
    expect(line).not.toContain("SECRET SHOP");
    expect(line).not.toContain("5814");
  });

  it("stays quiet for empty or malformed pages", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    logTransactionFields("TrueLayer", "Starling", "get_transactions", { results: [] }, "results");
    logTransactionFields("TrueLayer", "Starling", "get_transactions", undefined, "results");
    logTransactionFields("TrueLayer", "Starling", "get_transactions", { results: "not a list" }, "results");
    expect(log).not.toHaveBeenCalled();
  });
});
