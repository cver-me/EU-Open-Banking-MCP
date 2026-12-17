/**
 * Bank wording the analysis relies on, in one place. Every rule is a convention of a bank
 * or a language that applies to every customer, never a pattern from one person's data.
 * Each names its source and a synthetic example; tests check every example. Other code
 * asks these rules and names no bank or language itself.
 *
 * Wording is a fallback: structure decides first (matching transfers between connected
 * accounts, the account holder's name), and every label carries its reason so an agent
 * can overrule it.
 */

/** Matches any of the words or phrases as whole words, accents and non-Latin letters included. */
function words(...terms: string[]): RegExp {
  const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${escaped.join("|")})(?![\\p{L}\\p{N}])`, "iu");
}

export interface WordingRule {
  /** Which bank or language the convention comes from. */
  source: string;
  pattern: RegExp;
  /** A synthetic description the rule must match. */
  example: string;
}

/** Fees, charges and interest the bank takes (debits). */
export const FEE_WORDING: readonly WordingRule[] = [
  { source: "English", pattern: words("fee", "fees", "charge", "charges", "commission", "interest", "overdraft interest"), example: "Monthly account fee" },
  { source: "Italian", pattern: words("commissione", "commissioni", "canone", "spese", "imposta di bollo", "interessi"), example: "Commissione bonifico" },
  // German builds compounds ("Kontoführungsentgelt", "Sollzinsen"), so these match inside words.
  { source: "German", pattern: /gebühr|gebuehr|entgelt|zinsen/i, example: "Kontoführungsentgelt" },
  { source: "French", pattern: words("frais", "commission", "cotisation", "agios", "intérêts", "interets"), example: "Frais de tenue de compte" },
  { source: "Spanish", pattern: words("comisión", "comision", "comisiones", "intereses", "cuota de mantenimiento"), example: "Comisión mantenimiento" },
  { source: "Dutch", pattern: words("kosten", "provisie", "rente", "debetrente"), example: "Kosten betaalpakket" },
  { source: "Portuguese", pattern: words("comissão", "comissao", "comissões", "juros", "encargos"), example: "Comissão de manutenção" },
];

/**
 * Fees a bank books on their own line for one of the customer's own transactions, naming it.
 * They follow what the customer did, so they are never a schedule (findRecurring), however
 * regular their dates happen to be.
 */
export const CHARGE_FOR_WORDING: readonly WordingRule[] = [
  { source: "Wise", pattern: /^FEE-[A-Z]+-\d+\s+Wise Charges for:/, example: "FEE-BALANCE-1234567890 Wise Charges for: BALANCE-1234567890" },
];

/**
 * A bank's note of its own fee beside a payment's price, read out before FEE_WORDING: the payment
 * is the shop's price, not a fee. Wise notes it on card payments abroad and conversions.
 */
export const FEE_NOTE_WORDING: readonly WordingRule[] = [
  { source: "Wise", pattern: /\s*\(fee:[^)]*\)\s*$/, example: "CARD-1234567890 Card transaction of 58.00 EUR issued by Example Shop MILANO (fee: 0.17 GBP)" },
];

/** Cash taken out at a machine or counter (debits). */
export const CASH_WORDING: readonly WordingRule[] = [
  { source: "English", pattern: words("atm", "cash withdrawal", "cashpoint"), example: "ATM withdrawal High Street" },
  { source: "Revolut", pattern: /^cash at\s/i, example: "Cash at Example Street 12" },
  // "PREL." is how Italian banks shorten it: "PREL. SPORT. AUT", "PREL.BANCOM.SEPA".
  { source: "Italian", pattern: words("prelievo", "prelevamento", "bancomat", "prel"), example: "PREL. SPORT. AUT CON CARTA" },
  { source: "German", pattern: /geldautomat|bargeldauszahlung|barabhebung|bargeldabhebung|(?<![\p{L}\p{N}])GAA(?![\p{L}\p{N}])/iu, example: "GAA Hauptstr" },
  { source: "French", pattern: words("retrait", "retrait dab", "dab"), example: "Retrait DAB Paris" },
  { source: "Spanish", pattern: words("reintegro", "retirada de efectivo", "cajero"), example: "Reintegro cajero" },
  { source: "Dutch", pattern: words("geldopname", "geldautomaat"), example: "Geldopname Amsterdam" },
  { source: "Portuguese", pattern: words("levantamento"), example: "Levantamento Lisboa" },
];

/**
 * Money back on spending that banks and apps pay (Revolut's plans, card rewards): not income. Not
 * a refund by wording, which no category could undo: it makes the money's category money_back
 * (source kind) while no income category of the payee applies (governingDecision in categories.ts).
 */
export const MONEY_BACK_WORDING: readonly WordingRule[] = [
  { source: "English", pattern: words("cashback", "cash back"), example: "Cashback on card spending" },
];

/** Money given back for an earlier payment (credits). */
export const REFUND_WORDING: readonly WordingRule[] = [
  { source: "English", pattern: words("refund", "refunded", "reversal", "chargeback"), example: "Refund order 1234" },
  { source: "Italian", pattern: words("rimborso", "storno"), example: "Storno pagamento" },
  { source: "German", pattern: words("Erstattung", "Rückerstattung", "Rueckerstattung", "Rückbuchung", "Rueckbuchung"), example: "Rückerstattung Bestellung" },
  { source: "French", pattern: words("remboursement"), example: "Remboursement commande" },
  { source: "Spanish", pattern: words("reembolso", "devolución", "devolucion"), example: "Devolución compra" },
  { source: "Dutch", pattern: words("terugbetaling", "restitutie", "terugboeking"), example: "Terugbetaling bestelling" },
  { source: "Portuguese", pattern: words("reembolso", "estorno", "devolução", "devolucao"), example: "Estorno compra" },
];

/**
 * Moves between the owner's own balances that a bank describes in its own words. These
 * name products of specific banks, so each rule says which bank writes it, and the other side
 * of such a move is always at the same bank.
 */
export const OWN_MONEY_WORDING: readonly (WordingRule & { reason: string; withoutCounterparty?: true })[] = [
  {
    source: "Revolut",
    // Revolut names its accounts by currency ("To EUR Pro", "From GBP Personal") and its pockets
    // by purpose ("To Savings Vault"). Case-sensitive: the currency is an upper-case ISO code.
    pattern: /^(?:[Tt]o|[Ff]rom)\s+(?:[A-Z]{3}(?:\s+\S+)?|(?:\S+\s+)?(?:[Pp]ersonal|[Ss]avings?|[Vv]ault|[Pp]ocket))$/,
    example: "To EUR Pro",
    withoutCounterparty: true,
    reason: "the bank describes a move between your own accounts or savings",
  },
  {
    source: "Revolut",
    pattern: /^exchanged\s+(?:to|from)\s+[A-Z]{3}$/i,
    example: "Exchanged to GBP",
    reason: "a currency exchange between your own balances",
  },
  {
    source: "Starling",
    // "Transfer into Easy Saver", "Transfer from Holiday Space"
    pattern: /^transfer (?:into|from|to)\s+.*(?<![\p{L}\p{N}])(?:saver|savings?|space|isa)$/iu,
    example: "Transfer into Easy Saver",
    reason: "the bank describes a move between your own accounts or savings",
  },
  {
    source: "Wise",
    // Both sides of a conversion between balances, after Wise's own reference:
    // "BALANCE-1234567890 Converted 101.00 EUR to 87.47 GBP (fee: 0.48 EUR)". Wise books the fee
    // again on its own line ("Wise Charges for: BALANCE-…").
    pattern: /^(?:BALANCE-\d+\s+)?Converted\s+[\d.,]+\s+[A-Z]{3}\s+to\s+[\d.,]+\s+[A-Z]{3}(?:\s+\(fee:[^)]*\))?$/,
    example: "BALANCE-1234567890 Converted 101.00 EUR to 87.47 GBP (fee: 0.48 EUR)",
    withoutCounterparty: true,
    reason: "a currency exchange between your own balances",
  },
  {
    source: "Wise",
    // Money put into or taken out of a jar, such as Interest: "BALANCE-1234567890 Moved 30.00 EUR to EUR Interest".
    pattern: /^(?:BALANCE-\d+\s+)?Moved\s+[\d.,]+\s+[A-Z]{3}\s+(?:to|from)\s+\S.*$/,
    example: "BALANCE-1234567890 Moved 30.00 EUR to EUR Interest",
    withoutCounterparty: true,
    reason: "the bank describes a move between your own balances",
  },
];

/** Card payments, for banks that name the payment type only in the description. */
export const CARD_WORDING: readonly WordingRule[] = [
  { source: "Italian banks", pattern: words("pagamento pos", "tramite pos"), example: "PAGAM. TRAMITE POS EXAMPLE BAR01/02-09:30 - Carta n.1234" },
  { source: "Wise", pattern: /\bCard transaction of\s+-?[\d.,]+\s+[A-Z]{3}\s+issued by\b/, example: "CARD-1234567890 Card transaction of 3.80 GBP issued by Example Cafe LONDON" },
];

/**
 * Descriptions that wrap the other party's name. Each pattern captures the name; the first
 * match wins. Banks that send a counterparty field never reach these.
 */
export const PAYEE_WORDING: readonly WordingRule[] = [
  // Card payments: "PAGAMENTO POS EFFETTUATO IL … MEDIANTE LA CARTA … PRESSO <name>"
  { source: "Italian banks", pattern: /\bPRESSO\s+(.+)$/i, example: "PAGAMENTO POS EFFETTUATO IL 01/02/2026 MEDIANTE LA CARTA 1234 XXXX XXXX XX56 PRESSO EXAMPLE SHOP ROMA" },
  // Card payments: "PAGAM. TRAMITE POS <name>01/02-09:30 - Carta …"
  { source: "Italian banks", pattern: /\bTRAMITE POS\s+(?:Pagamento su POS\s+)?(.+?)\s*\d{2}\/\d{2}-\d{2}:\d{2}/i, example: "PAGAM. TRAMITE POS EXAMPLE BAR01/02-09:30 - Carta n.1234" },
  // Card payments: "CARD-<id> Card transaction of 58.00 EUR issued by <name> (fee: 0.17 GBP)"
  { source: "Wise", pattern: /\bCard transaction of\s+-?[\d.,]+\s+[A-Z]{3}\s+issued by\s+(.+?)(?:\s+\(fee:[^)]*\))?$/, example: "CARD-1234567890 Card transaction of 58.00 EUR issued by Example Airport Shop MILANO (fee: 0.17 GBP)" },
  // Transfers out: "… Bonifico da Voi disposto a favore di: <name>"
  { source: "Italian banks", pattern: /\ba favore di:\s*(.+)$/i, example: "Bonifico da Voi disposto a favore di: Mario Rossi" },
  // Transfers in: "… Bonifico a Vostro favore disposto da: MITT.: <name>"
  { source: "Italian banks", pattern: /\bMITT\.?:\s*(.+)$/i, example: "Bonifico a Vostro favore disposto da: MITT.: Example Srl" },
];

/**
 * Card refunds a bank sends in the cardholder's name, naming the shop only in the description.
 * Each pattern captures the shop. Read only when the counterparty is the holder.
 */
export const REFUND_SHOP_WORDING: readonly WordingRule[] = [
  { source: "Revolut", pattern: /^Refund from\s+(.+)$/i, example: "Refund from example-shop.com" },
];

/**
 * Incoming transfers whose description the bank cut before the sender's name. Intesa writes
 * "ACCR BON ISTANT COD. DISP.: <code> CASH <reference> <reason> Bonifico a Vostro favore disposto
 * da: MITT.: <sender>" and cuts it at about 140 characters, so a long reason leaves no sender
 * (PAYEE_WORDING reads it when it is there). The payee is then the reason the sender wrote,
 * without the bank's codes: it names no one, but it is all the bank says about the money.
 */
export const SENDER_CUT_OFF_WORDING: readonly WordingRule[] = [
  {
    source: "Italian banks",
    pattern: /^ACCR\.?\s*(?:BON\s+ISTANT|BEU)\b.*?\bCASH\s+\S+\s+(.+?)(?:\s+Bonifico\b.*)?$/i,
    example: "ACCR BON ISTANT COD. DISP.: 0000000000000001 CASH 0123456789ABCDEF0123456789ABCDEF REGALO DI COMPLEANNO Bonifico a Vostro favore dispos",
  },
];

/**
 * A card payment named by the bank's own transaction code ("CARD_PAYMENT"), which beats
 * wording: "Cless Ticket Atm Milano" is a card payment to Milan's transport company (ATM), not cash.
 */
export const CARD_PAYMENT_CODE: readonly WordingRule[] = [
  { source: "bank transaction codes", pattern: /card[\s_-]?payment/i, example: "CARD_PAYMENT" },
];

/**
 * Card payment types as banks and providers send them: CARD_PAYMENT, master card, purchase
 * (TrueLayer), ISO CCRD. A payee paid this way is a merchant whose name may be searched on the web.
 */
export const CARD_PAYMENT_TYPES: readonly WordingRule[] = [
  { source: "bank and provider payment types", pattern: /card|ccrd|visa|maestro|purchase/i, example: "PMNT-ICDT-CCRD" },
];

/**
 * A masked card number in a payee's name, as Italian banks write it ("1234 XXXX XXXX XX56").
 * Removed before the name becomes a payee key: changing it changes payee keys, and with them
 * every stored decision filed under them.
 */
export const MASKED_CARD_IN_NAME: WordingRule = {
  source: "Italian banks",
  pattern: /\b\d{4}\s+X{4}\s+X{4}\s+X{2}\d{2}\b/gi,
  example: "1234 XXXX XXXX XX56",
};

/**
 * A masked card number in a description the model sees, masked with X or * and with at most one
 * space between groups ("1234 XXXX XXXX XX56", "1234 **** **** 5678", "1234XXXXXXXX5678"). Unlike
 * MASKED_CARD_IN_NAME it takes * and unspaced numbers but not runs of spaces; it changes no key.
 */
export const MASKED_CARD_IN_DESCRIPTION: WordingRule = {
  source: "card masks",
  pattern: /\b\d{4}\s?[X*]{4}\s?[X*]{4}\s?[X*\d]{2,4}\b/gi,
  example: "1234 **** **** 5678",
};

/** Words that join two holders' names on a joint account ("Jane Example & Sam Other"): EN, IT, DE, FR, ES, NL. */
export const JOINT_ACCOUNT_JOINERS: ReadonlySet<string> = new Set(["&", "and", "e", "und", "et", "y", "en", "+", "/"]);

/**
 * A name's words with an English possessive s joined back on, as banks write "Sainsbury's"
 * with or without it ("sainsbury s" is "sainsburys"). Not after a word ending in s:
 * "sainsburys s mrkts" is a name and an abbreviation.
 */
export function withPossessiveJoined(words: readonly string[]): string[] {
  const joined: string[] = [];
  for (const word of words) {
    const previous = joined.at(-1);
    if (word === "s" && previous !== undefined && !previous.endsWith("s")) joined[joined.length - 1] = `${previous}s`;
    else joined.push(word);
  }
  return joined;
}

/** The first rule whose pattern is found in the text. `search` keeps no state, so a rule with the g flag is safe here too. */
export function matchesAny(rules: readonly WordingRule[], text: string): WordingRule | undefined {
  return rules.find(({ pattern }) => text.search(pattern) !== -1);
}
