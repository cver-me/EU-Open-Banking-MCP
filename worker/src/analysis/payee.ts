import type { Transaction } from "../finance";
import { MASKED_CARD_IN_NAME, PAYEE_WORDING, SENDER_CUT_OFF_WORDING, type WordingRule } from "./wording";

/** Who a transaction was with, normalized so one merchant or person groups as one payee. */
export interface Payee {
  /** Stable grouping key (lowercase words). Pass it back to filter by payee. */
  key: string;
  /** Readable name, cleaned of card numbers, dates and reference codes. */
  name: string;
}

const MAX_PAYEE_LENGTH = 80;
/** The key of transactions with no payee to read. */
export const UNKNOWN_PAYEE_KEY = "unknown";
const UNKNOWN_PAYEE: Payee = { key: UNKNOWN_PAYEE_KEY, name: "Unknown" };

/** A payee name's words, as written. */
export function nameWords(name: string): string[] {
  return name.trim().split(/\s+/);
}

// Company-form suffixes that make one merchant look like two ("Marks & Spencer" / "MARKS&SPENCER PLC").
const LEGAL_SUFFIXES = new Set([
  // UK and Ireland, international
  "co", "dac", "inc", "limited", "llc", "llp", "ltd", "plc",
  // Germany, Austria, Switzerland
  "ag", "gmbh", "kg", "ohg", "ug",
  // France, Belgium, Luxembourg
  "sa", "sarl", "sas", "sasu", "sprl",
  // Italy, Spain, Portugal
  "spa", "srl", "srls", "sl", "slu", "lda",
  // Netherlands, Nordics, Central Europe
  "ab", "aps", "as", "bv", "bvba", "nv", "oy", "sro",
]);

/**
 * Card terminals of shops too small for their own card account, written before the shop's name
 * ("Zettle_*Fox And Hound", "SQ *ROSE & CROWN"). PayPal is not one: it is also a payee of its own.
 */
const CARD_TERMINALS = new Set(["ccv", "iz", "izettle", "sq", "sumup", "zettle"]);

/**
 * The payee of a transaction: the bank's counterparty when it sends one, otherwise a
 * name read from known description wording, otherwise the description itself.
 */
export function payeeOf(transaction: Pick<Transaction, "counterparty" | "description">): Payee {
  const source = withoutGluedReference(transaction.counterparty, transaction.description) ??
    fromDescription(transaction.description);
  if (source === undefined) return UNKNOWN_PAYEE;
  const name = cleanName(source);
  const key = payeeKey(name);
  return key === "" ? UNKNOWN_PAYEE : { key, name };
}

/** Normalizes free text (a payee name or a key an agent passes back) to a payee key. */
export function payeeKey(text: string): string {
  const words = text
    .toLocaleLowerCase()
    // Strip accents so "Café" and "CAFE" match; other scripts (Greek, Cyrillic) are kept as they are.
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    // "s.r.l." or "s.p.a" → "srl", "spa" before punctuation turns them into single letters.
    .replace(/(?<![\p{L}\p{N}])\p{L}(?:\.\p{L})+\.?(?![\p{L}\p{N}])/gu, (abbreviation) => abbreviation.replaceAll(".", ""))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter((word) => word !== "");
  while (words.length > 1 && LEGAL_SUFFIXES.has(words.at(-1)!)) words.pop();
  return words.join(" ");
}

/**
 * Some banks glue a booking reference onto the counterparty ("ExampleairQXZ42K") while the
 * description holds the plain name ("Exampleair"); the description is then the better name.
 */
function withoutGluedReference(counterparty: string | undefined, description: string | undefined): string | undefined {
  if (counterparty === undefined || description === undefined) return counterparty;
  const name = description.trim();
  const rest = counterparty.slice(name.length);
  return name.length >= 3 && counterparty.toLocaleLowerCase().startsWith(name.toLocaleLowerCase()) &&
    /^\w*\d\w*$/.test(rest)
    ? name
    : counterparty;
}

/**
 * True when the bank says who the money went to or came from: a counterparty, or a name its
 * description wording wraps. Otherwise the payee is only the description, which names no one.
 */
export function namesParty(transaction: Pick<Transaction, "counterparty" | "description">): boolean {
  return transaction.counterparty !== undefined || firstCapture(PAYEE_WORDING, transaction.description) !== undefined;
}

/** A name its wording wraps, else the sender's reason without the bank's codes (still naming no one), else the description. */
function fromDescription(description: string | undefined): string | undefined {
  return firstCapture(PAYEE_WORDING, description) ?? firstCapture(SENDER_CUT_OFF_WORDING, description) ?? description;
}

/** What the first of `rules` to match `text` captures, when that is more than spaces. */
function firstCapture(rules: readonly WordingRule[], text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  for (const { pattern } of rules) {
    const captured = pattern.exec(text)?.[1];
    if (captured !== undefined && captured.trim() !== "") return captured;
  }
  return undefined;
}

function cleanName(raw: string): string {
  const tokens = raw
    // Masked card numbers and processor separators: "1234 XXXX XXXX XX56", "SQSP*", "AMAZON*"
    .replace(MASKED_CARD_IN_NAME.pattern, " ")
    .replace(/[*#]/g, " ")
    .split(/\s+/)
    // Codes, dates and amounts anywhere in the text: four or more digits in one token.
    .filter((token) => token !== "" && !/(?:\d\D?){4}/.test(token));

  // Drop trailing reference codes ("Google Cloud Ab12cd", "Searchco 1a2b3c4d5e6f",
  // "DOMAIN 123456789"): tokens with a digit, as long as a name is left.
  while (tokens.length > 1 && /\d/.test(tokens.at(-1)!)) tokens.pop();
  // The shop, not the card terminal it was paid at: "Zettle_ fox And Hound" → "Fox And Hound".
  const terminal = tokens.length > 1 && CARD_TERMINALS.has(payeeKey(tokens[0]!));
  if (terminal) tokens.shift();
  // Card processors often repeat the merchant: "Taxco* Taxco" → "Taxco".
  const deduplicated = tokens.filter(
    (token, index) => index === 0 || token.toLocaleLowerCase() !== tokens[index - 1]!.toLocaleLowerCase(),
  );
  const joined = deduplicated.join(" ").replace(/[\s\-–,.:;/]+$/, "").trim();
  // Terminals send the shop's name as typed, often in lower case ("blank Street").
  const name = terminal ? joined.charAt(0).toLocaleUpperCase() + joined.slice(1) : joined;
  return name.length > MAX_PAYEE_LENGTH ? name.slice(0, MAX_PAYEE_LENGTH).trimEnd() : name;
}
