import { describe, expect, it } from "vitest";
import { groupUnder, modelTransaction } from "../src/operations/model-answers";

const transaction = {
  accountId: "acc-1",
  date: "2026-11-20",
  amount: "84.00",
  currency: "EUR",
  direction: "debit" as const,
  status: "booked",
  payee: "Trattoria Da Mario",
  payeeKey: "trattoria da mario",
  kind: "spending" as const,
  kindReason: "A card payment to a merchant",
  category: "eating_out" as const,
  categorySource: "model" as const,
  description: "Dinner",
  reference: "E2E-123456",
};

describe("modelTransaction", () => {
  it("leaves out what its payee group says, the entry reference and a booked status", () => {
    expect(modelTransaction(transaction, groupUnder("payee", "EUR", "trattoria da mario"))).toEqual({
      accountId: "acc-1", date: "2026-11-20", amount: "84.00", direction: "debit", kind: "spending",
      kindReason: "A card payment to a merchant", category: "eating_out", categorySource: "model", description: "Dinner",
    });
  });

  it("leaves out the category and its source in that category's group, and keeps the payee", () => {
    const lean = modelTransaction(transaction, groupUnder("category", "EUR", "eating_out"));
    expect(lean).toMatchObject({ payee: "Trattoria Da Mario", payeeKey: "trattoria da mario" });
    expect(lean).not.toHaveProperty("category");
    expect(lean).not.toHaveProperty("categorySource");
  });

  it("leaves out the account in an account group and the kind in a kind group", () => {
    expect(modelTransaction(transaction, groupUnder("account", "EUR", "acc-1"))).not.toHaveProperty("accountId");
    expect(modelTransaction(transaction, groupUnder("kind", "EUR", "spending"))).not.toHaveProperty("kind");
  });

  it("keeps what differs from what it is listed under, and a status other than booked", () => {
    const lean = modelTransaction({ ...transaction, status: "pending", currency: "GBP" }, { currency: "EUR", payeeKey: "another payee" });
    expect(lean).toMatchObject({ status: "pending", currency: "GBP", payee: "Trattoria Da Mario", payeeKey: "trattoria da mario", accountId: "acc-1" });
    expect(lean).not.toHaveProperty("reference");
  });

  it("keeps the payee when a finding names none", () => {
    expect(modelTransaction(transaction, { currency: "EUR" })).toMatchObject({ payeeKey: "trattoria da mario" });
  });
});
