import { describe, expect, it } from "vitest";
import { listedTransactionSchema, pageRow, pageTransactionSchema } from "../src/operations/records";
import type { z } from "zod";

// What a page of finance_list_transactions or finance_search_transactions leaves out of a listed
// row: only what repeats another of its fields, or the bank's entry reference. payeeKey stays:
// names that differ can share it, and only the Worker's rule could rebuild it from the name.

type Listed = z.infer<typeof listedTransactionSchema>;

const row = (fields: Partial<Listed> = {}): Listed => ({
  id: "AbCdEfGhIjKlMnOp",
  accountId: "11111111-1111-4111-8111-111111111111",
  amount: "12.50",
  currency: "EUR",
  direction: "debit",
  status: "booked",
  transactionDate: "2026-08-10",
  bookingDate: "2026-08-10",
  valueDate: "2026-08-10",
  counterparty: "Esselunga",
  description: "Esselunga",
  reference: "2026081000042",
  payee: "Esselunga",
  payeeKey: "esselunga",
  payeeCategory: { category: "groceries", source: "model" },
  kind: "spending",
  category: "groceries",
  categoryList: "out",
  ...fields,
});

describe("page rows", () => {
  it("leave out what repeats another field, and the bank's entry reference", () => {
    const page = pageRow(row());
    expect(page).toEqual({
      id: "AbCdEfGhIjKlMnOp", accountId: "11111111-1111-4111-8111-111111111111", amount: "12.50", currency: "EUR", direction: "debit",
      transactionDate: "2026-08-10", payee: "Esselunga", payeeKey: "esselunga", kind: "spending", category: "groceries",
    });
    expect(pageTransactionSchema.parse(page)).toEqual(page);
  });

  it("keep every field that says something of its own", () => {
    const page = pageRow(row({
      status: "pending",
      bookingDate: "2026-08-11",
      valueDate: "2026-08-10",
      counterparty: "ESSELUNGA SPA MILANO",
      description: "Spesa settimanale",
      payee: "Esselunga Milano",
      payeeKey: "esselunga",
      direction: "credit",
      kind: "refund",
    }));
    expect(page).toMatchObject({
      status: "pending", bookingDate: "2026-08-11", valueDate: "2026-08-10", counterparty: "ESSELUNGA SPA MILANO",
      description: "Spesa settimanale", payeeKey: "esselunga", categoryList: "out",
    });
    expect(page).not.toHaveProperty("reference");
    // The model's category is category itself; the owner's choice stays shown.
    expect(page).not.toHaveProperty("payeeCategory");
    expect(pageRow(row({ payeeCategory: { category: "groceries", source: "you" } }))).toHaveProperty("payeeCategory");
    expect(pageRow(row({ category: "transfers", kind: "internal_transfer" }))).toHaveProperty("payeeCategory");
  });

  it("compare a value date with the booking date, or with the transaction date when there is none", () => {
    expect(pageRow(row({ transactionDate: undefined, bookingDate: "2026-08-11", valueDate: "2026-08-11" })))
      .toMatchObject({ bookingDate: "2026-08-11" });
    expect(pageRow(row({ transactionDate: undefined, bookingDate: "2026-08-11", valueDate: "2026-08-11" }))).not.toHaveProperty("valueDate");
    expect(pageRow(row({ bookingDate: undefined, valueDate: "2026-08-10" }))).not.toHaveProperty("valueDate");
    expect(pageRow(row({ bookingDate: "2026-08-12", valueDate: "2026-08-10" }))).toMatchObject({ bookingDate: "2026-08-12", valueDate: "2026-08-10" });
  });

  it("keep an income category the model chose only when it is not category", () => {
    const income = row({
      direction: "credit", payee: "Acme Payroll", payeeKey: "acme payroll", counterparty: "Acme Payroll", description: "Salary August",
      payeeCategory: undefined, payeeIncomeCategory: { category: "work", source: "model" }, kind: "income", category: "work", categoryList: "in",
    });
    expect(pageRow(income)).not.toHaveProperty("payeeIncomeCategory");
    expect(pageRow(income)).not.toHaveProperty("categoryList");
    expect(pageRow({ ...income, category: "uncategorised" })).toHaveProperty("payeeIncomeCategory");
  });
});
