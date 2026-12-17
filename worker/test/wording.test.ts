import { describe, expect, it } from "vitest";
import { analyzeTransactions } from "../src/analysis/classify";
import { payeeOf } from "../src/analysis/payee";
import {
  CARD_PAYMENT_CODE, CARD_PAYMENT_TYPES, CARD_WORDING, CASH_WORDING, CHARGE_FOR_WORDING, FEE_NOTE_WORDING, FEE_WORDING, JOINT_ACCOUNT_JOINERS,
  MASKED_CARD_IN_DESCRIPTION, MASKED_CARD_IN_NAME, MONEY_BACK_WORDING, OWN_MONEY_WORDING, PAYEE_WORDING, REFUND_WORDING, SENDER_CUT_OFF_WORDING,
  matchesAny, withPossessiveJoined, type WordingRule,
} from "../src/analysis/wording";
import type { Transaction } from "../src/finance";

const kindOfWith = (overrides: Partial<Transaction>) => analyzeTransactions([{
  accountId: "a1", amount: "10.00", currency: "EUR", direction: "debit", status: "booked", transactionDate: "2026-11-01", ...overrides,
}], [{ accountId: "a1", institution: "Bank", country: "DE", currency: "EUR", cashAccountType: "current" }]).analyzed[0]!.kind;

const kindOf = (description: string, direction: "debit" | "credit", counterparty?: string) => {
  const transaction: Transaction = {
    accountId: "a1", amount: "10.00", currency: "EUR", direction, status: "booked",
    transactionDate: "2026-11-01", description, ...(counterparty === undefined ? {} : { counterparty }),
  };
  return analyzeTransactions([transaction], [{ accountId: "a1", institution: "Bank", country: "DE", currency: "EUR", cashAccountType: "current" }])
    .analyzed[0]!.kind;
};

const cases = (rules: readonly WordingRule[]) => rules.map((rule) => [rule.source, rule.example] as const);

describe("bank and language wording", () => {
  it.each(cases(FEE_WORDING))("labels a %s fee: %s", (_source, example) => {
    expect(kindOf(example, "debit")).toBe("fee");
  });

  it.each(cases(FEE_NOTE_WORDING))("reads a %s fee note beside a price as the price, not a fee: %s", (_source, example) => {
    expect(kindOf(example, "debit")).toBe("spending");
  });

  it.each(cases(CHARGE_FOR_WORDING))("labels a %s charge for a transaction as a fee: %s", (_source, example) => {
    expect(kindOf(example, "debit")).toBe("fee");
    expect(matchesAny(CHARGE_FOR_WORDING, example)).toBeDefined();
    expect(matchesAny(CHARGE_FOR_WORDING, "Monthly account fee")).toBeUndefined();
  });

  it.each(cases(CASH_WORDING))("labels a %s cash withdrawal: %s", (_source, example) => {
    expect(kindOf(example, "debit")).toBe("cash_withdrawal");
  });

  it.each(cases(REFUND_WORDING))("labels a %s refund: %s", (_source, example) => {
    expect(kindOf(example, "credit")).toBe("refund");
  });

  it.each(cases(MONEY_BACK_WORDING))("counts %s cashback wording as money back: %s", (_source, example) => {
    expect(kindOf(example, "credit")).toBe("refund");
  });

  it.each(cases(OWN_MONEY_WORDING))("labels %s own-money wording: %s", (_source, example) => {
    expect(kindOf(example, "debit")).toBe("internal_transfer");
  });

  it.each(cases(CARD_WORDING))("recognises a %s card payment: %s", (_source, example) => {
    expect(matchesAny(CARD_WORDING, example)).toBeDefined();
    expect(matchesAny(CARD_WORDING, "Bonifico da Voi disposto a favore di: Mario Rossi")).toBeUndefined();
  });

  it.each(cases(PAYEE_WORDING))("reads the payee out of %s wording: %s", (_source, example) => {
    const { name } = payeeOf({ description: example });
    expect(name.length).toBeGreaterThan(0);
    expect(name.length).toBeLessThan(example.length);
    expect(name).not.toMatch(/\d{4}|XXXX|PAGAM|Bonifico/i);
  });

  it.each([
    // Ordinary purchases whose names contain no fee, cash or refund word on its own.
    ["Supercharger Roma", "debit", "spending"],
    ["Parkeerkosten Centrum", "debit", "spending"],
    ["Bar Centrale", "debit", "spending"],
    ["Hilltop Spa Resort", "debit", "spending"],
    ["Cashpoint Café", "credit", "income"],
    ["Rendement Investeringen", "credit", "income"],
  ] as const)("does not over-read %s", (description, direction, kind) => {
    expect(kindOf(description, direction)).toBe(kind);
  });

  it.each(cases(SENDER_CUT_OFF_WORDING))("names %s incoming transfers cut before the sender by their reason: %s", (_source, example) => {
    expect(payeeOf({ description: example }).name).toBe("REGALO DI COMPLEANNO");
    // Wherever the cut falls, with or without a reference.
    for (const cut of ["Bonifico a Vostro favore disposto da: MITT.:", "Bonifico a Vostro favore disposto da: MI", "Bonifico a Vos", ""]) {
      expect(payeeOf({ description: `ACCR BON ISTANT COD. DISP.: 0000000000000004 CASH NOTPROVIDED SPESE VIAGGIO ${cut}` }).name).toBe("SPESE VIAGGIO");
    }
    expect(payeeOf({ description: "ACCR. BEU COD.DISP.: 0000000000000005 CASH NOTPROVIDED Rimborso cena" }).name).toBe("Rimborso cena");
    // The sender, when the bank kept it, is the payee.
    expect(payeeOf({ description: "ACCR BON ISTANT COD. DISP.: 0000000000000004 CASH NOTPROVIDED AFFITTO Bonifico a Vostro favore disposto da: MITT.: MARIO ROSSI" }).name)
      .toBe("MARIO ROSSI");
    expect(kindOf(example, "credit")).toBe("income");
  });

  it.each(cases(CARD_PAYMENT_CODE))("reads a %s card payment code before cash wording: %s", (_source, example) => {
    expect(kindOfWith({ description: "Cless Ticket Atm Milano" })).toBe("cash_withdrawal");
    expect(kindOfWith({ description: "Cless Ticket Atm Milano", bankTransactionCode: example })).toBe("spending");
  });

  it.each(cases(CARD_PAYMENT_TYPES))("recognises %s as a card payment type: %s", (_source, example) => {
    expect(matchesAny(CARD_PAYMENT_TYPES, example)).toBeDefined();
    expect(matchesAny(CARD_PAYMENT_TYPES, "PMNT-ICDT-ESCT")).toBeUndefined();
  });

  it.each([MASKED_CARD_IN_NAME, MASKED_CARD_IN_DESCRIPTION].map((rule) => [rule.source, rule.example, rule] as const))(
    "removes a %s masked card number: %s",
    (_source, example, rule) => {
      expect(`PRESSO ${example} EXAMPLE SHOP`.replace(rule.pattern, " ").replace(/\s+/g, " ")).toBe("PRESSO EXAMPLE SHOP");
    },
  );

  it("reads a payee's name without the masked card number", () => {
    expect(payeeOf({ description: `PAGAMENTO POS MEDIANTE LA CARTA ${MASKED_CARD_IN_NAME.example} PRESSO EXAMPLE SHOP` }).name).toBe("EXAMPLE SHOP");
  });

  it("joins a holder's name to the other on a joint account in each language", () => {
    for (const joiner of JOINT_ACCOUNT_JOINERS) {
      const transaction: Transaction = {
        accountId: "a1", amount: "10.00", currency: "EUR", direction: "debit", status: "booked",
        transactionDate: "2026-11-01", counterparty: `Jane Example ${joiner} Sam Other`,
      };
      const [analyzed] = analyzeTransactions([transaction], [{
        accountId: "a1", institution: "Bank", country: "DE", currency: "EUR", cashAccountType: "current", name: "Jane Example",
      }]).analyzed;
      expect(analyzed!.kind, joiner).toBe("internal_transfer");
    }
  });

  it("joins an English possessive s back onto its word", () => {
    expect(withPossessiveJoined(["sainsbury", "s"])).toEqual(["sainsburys"]);
    expect(withPossessiveJoined(["sainsburys", "s", "mrkts"])).toEqual(["sainsburys", "s", "mrkts"]);
  });

  it("applies pocket wording only when the bank names no counterparty", () => {
    expect(kindOf("To EUR Personal", "debit")).toBe("internal_transfer");
    expect(kindOf("To EUR Personal", "debit", "Some Shop")).toBe("spending");
  });

  it("keeps a bank's own fee a fee when its wording names the transfer it charges for", () => {
    // Only a card payment's named shop is another party; a commission line naming the person
    // a transfer went to is still the bank's fee.
    expect(kindOf("COMMISSIONI Bonifico da Voi disposto a favore di: Mario Rossi", "debit")).toBe("fee");
    // Nor a commission written on a card line, nor one a card code carries.
    expect(kindOf("COMMISSIONI PAGAMENTO POS EFFETTUATO IL 01/02/2026 MEDIANTE LA CARTA 1234 PRESSO EXAMPLE SHOP LONDON", "debit")).toBe("fee");
    expect(kindOfWith({ description: "Commission fee", bankTransactionCode: "CARD_PAYMENT" })).toBe("fee");
  });

  it("reads a Wise card payment in another currency as spending at the shop, not a fee", () => {
    const description = "CARD-1234567890 Card transaction of 58.00 EUR issued by Example Airport Shop MILANO (fee: 0.17 GBP)";
    expect(kindOf(description, "debit")).toBe("spending");
    expect(payeeOf({ description }).name).toBe("Example Airport Shop MILANO");
    expect(payeeOf({ description: "Card transaction of 3.80 GBP issued by Example Cafe LONDON" }).name).toBe("Example Cafe LONDON");
    expect(matchesAny(CARD_WORDING, description)).toBeDefined();
    // A card refund names the shop too, its amount signed.
    expect(payeeOf({ description: "CARD-1234567890 Card transaction of -3.00 EUR issued by Example.com/bill EXAMPLE.COM" }).name)
      .toBe("Example.com/bill EXAMPLE.COM");
    // Wise's own charge for it stays a fee.
    expect(kindOf("FEE-CARD-1234567890 Wise Charges for: CARD-1234567890", "debit")).toBe("fee");
  });

  it("reads both sides of a Wise conversion as own money, with or without its fee", () => {
    expect(kindOf("BALANCE-1234567890 Converted 101.00 EUR to 87.47 GBP (fee: 0.48 EUR)", "debit")).toBe("internal_transfer");
    expect(kindOf("BALANCE-1234567890 Converted 101.00 EUR to 87.47 GBP", "credit")).toBe("internal_transfer");
    expect(kindOf("Converted 1,000.00 USD to 850.00 EUR", "credit")).toBe("internal_transfer");
    // From anyone else, the same words are theirs.
    expect(kindOf("Converted 10.00 EUR to 8.61 GBP", "credit", "Someone Else")).toBe("income");
  });

  it("reads a Wise move to or from a jar of your own as own money, not a fee", () => {
    expect(kindOf("BALANCE-1234567890 Moved 30.00 EUR to EUR Interest", "debit")).toBe("internal_transfer");
    expect(kindOf("BALANCE-1234567890 Moved 30.00 EUR from EUR Interest", "credit")).toBe("internal_transfer");
    expect(kindOf("Moved 1,000.00 GBP to Holiday", "debit")).toBe("internal_transfer");
  });
});
