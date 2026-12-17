import type { z } from "zod";
import { importPKCS8, SignJWT } from "jose";
import { PublicError } from "../../errors";
import { groupBy, uniqueBy } from "../../lib/collections";
import { formatAmount, Money } from "../../lib/money";
import type {
  AccountSummary,
  AccountUsage,
  Balance,
  BalanceType,
  CashAccountType,
  ConnectionStatus,
  Transaction,
  TransactionPage,
  TransactionStatus,
} from "../../finance";
import type { PsuContext } from "../../lib/psu";
import {
  bankRateLimited,
  consentState,
  optionalText,
  parseProviderResponse,
  providerFetch,
  providerTimeout,
  readGroupedBalances,
  readProviderErrorCode,
  setupRequired,
  statusFallbackError,
  unknownAccount,
  logTransactionFields,
  numberEnding,
} from "../shared";
import type { BalanceReadResult, FinanceReader, SetupConnection, TransactionQuery } from "../types";
import type { EnableBankingConfig } from "./config";
import type { SessionStore } from "./session-store";
import {
  accountDetailsSchema,
  aspspsSchema,
  authorizeSessionResponseSchema,
  balancesSchema,
  MAX_ENABLE_BANKING_ACCOUNTS,
  amountSchema,
  errorResponseSchema,
  sessionSchema,
  startAuthorizationResponseSchema,
  transactionsSchema,
  type EnableBankingAccountUsage,
  type EnableBankingBalanceType,
  type EnableBankingCashAccountType,
  type EnableBankingTransaction,
  type EnableBankingTransactionStatus,
} from "./schemas";
import { enableBankingPsuHeaders, type EnableBankingPsuHeaders } from "./psu-headers";

const API_ORIGIN = "https://api.enablebanking.com";
const PROVIDER_LABEL = "Enable Banking";

interface AuthorizedAccount {
  accountId: string;
  sessionId: string;
  institution: string;
  country: string;
  identificationHash?: string;
}

export interface ConnectionSummary {
  sessionId: string;
  institution?: string;
  country?: string;
  psuType?: "business" | "personal";
  status: string;
  accountCount?: number;
  validUntil?: string;
}

export interface StartAuthorizationInput {
  institution: string;
  country: string;
  psuType: "business" | "personal";
}

export type InstitutionFilter = Pick<StartAuthorizationInput, "country" | "psuType">;

const ACCOUNT_USAGES = {
  ORGA: "professional",
  PRIV: "personal",
} as const satisfies Record<EnableBankingAccountUsage, AccountUsage>;

const CASH_ACCOUNT_TYPES = {
  CACC: "current",
  CARD: "card",
  CASH: "cash",
  LOAN: "loan",
  OTHR: "other",
  SVGS: "savings",
} as const satisfies Record<EnableBankingCashAccountType, CashAccountType>;

const BALANCE_TYPES = {
  CLAV: "closing_available",
  CLBD: "closing_booked",
  FWAV: "forward_available",
  INFO: "informational",
  ITAV: "interim_available",
  ITBD: "interim_booked",
  OPAV: "opening_available",
  OPBD: "opening_booked",
  OTHR: "other",
  PRCD: "previously_closed_booked",
  VALU: "value_date",
  XPCD: "instant",
} as const satisfies Record<EnableBankingBalanceType, BalanceType>;

const TRANSACTION_STATUSES = {
  BOOK: "booked",
  CNCL: "cancelled",
  HOLD: "held",
  OTHR: "other",
  PDNG: "pending",
  RJCT: "rejected",
  SCHD: "scheduled",
} as const satisfies Record<EnableBankingTransactionStatus, TransactionStatus>;

const TRANSACTION_STATUS_CODES = Object.fromEntries(
  Object.entries(TRANSACTION_STATUSES).map(([providerStatus, status]) => [status, providerStatus]),
) as Record<TransactionStatus, EnableBankingTransactionStatus>;

export class EnableBankingClient implements FinanceReader {
  private keyPromise: Promise<CryptoKey> | undefined;
  private token: { promise: Promise<string>; refreshAt: number } | undefined;
  private accountsPromise: Promise<AuthorizedAccount[]> | undefined;
  private readonly detailsPromises = new Map<string, Promise<z.output<typeof accountDetailsSchema>>>();
  // One request often needs a session twice (accounts and connection status); read it once.
  private readonly sessionPromises = new Map<string, Promise<z.output<typeof sessionSchema>>>();

  private readonly psuHeaders: EnableBankingPsuHeaders | undefined;

  constructor(
    private readonly config: EnableBankingConfig,
    private readonly sessions: SessionStore,
    psu?: PsuContext,
  ) {
    this.psuHeaders = enableBankingPsuHeaders(psu);
  }

  async listAccounts(): Promise<AccountSummary[]> {
    const accounts = await this.selectAccounts();
    const groupedResults = await Promise.all(
      [...groupBy(accounts, (account) => `${account.country}\u0000${account.institution}`).values()].map(async (group) => {
        const summaries: AccountSummary[] = [];
        for (const { accountId, sessionId, institution, country } of group) {
          const details = await this.accountDetails(accountId);
          const name = optionalText(details.name);
          const product = optionalText(details.product);
          const description = optionalText(details.details);
          const ending = numberEnding(details.account_id?.iban);
          summaries.push({
            accountId,
            institution,
            country,
            currency: details.currency,
            cashAccountType: CASH_ACCOUNT_TYPES[details.cash_account_type],
            connectionId: sessionId,
            ...(name === undefined ? {} : { name }),
            ...(product === undefined ? {} : { product }),
            ...(description === undefined ? {} : { description }),
            ...(ending === undefined ? {} : { numberEnding: ending }),
            ...(details.usage == null ? {} : { usage: ACCOUNT_USAGES[details.usage] }),
          });
        }
        return summaries;
      }),
    );
    return groupedResults.flat();
  }

  async getBalances(accountId?: string): Promise<BalanceReadResult> {
    const accounts = await this.selectAccounts(accountId);
    if (accountId !== undefined) {
      const account = accounts[0];
      if (account === undefined) throw unknownAccount();
      return { balances: await this.getAccountBalances(account), errors: [] };
    }

    return readGroupedBalances(
      [...groupBy(accounts, (account) => `${account.country}\u0000${account.institution}`).values()],
      (account) => this.getAccountBalances(account),
    );
  }

  private async getAccountBalances(account: AuthorizedAccount): Promise<Balance[]> {
    const response = parseProviderResponse(
      balancesSchema,
      await this.request(
        `/accounts/${encodeURIComponent(account.accountId)}/balances`,
        {},
        true,
      ),
      { providerLabel: PROVIDER_LABEL, operation: "get_account_balances", dataKind: "balance" },
    );
    return response.balances.map((balance) => {
      const label = optionalText(balance.name);
      return {
        accountId: account.accountId,
        institution: account.institution,
        country: account.country,
        currency: balance.balance_amount.currency,
        amount: formatAmount(balance.balance_amount.amount, balance.balance_amount.currency),
        balanceType: BALANCE_TYPES[balance.balance_type],
        ...(label === undefined ? {} : { label }),
        ...(balance.reference_date === undefined ? {} : { referenceDate: balance.reference_date }),
        ...(balance.last_change_date_time === undefined
          ? {} : { lastChangedAt: balance.last_change_date_time }),
      };
    });
  }

  async listTransactions(accountId: string, query: TransactionQuery): Promise<TransactionPage> {
    const params = new URLSearchParams();
    if (query.dateFrom !== undefined) params.set("date_from", query.dateFrom);
    if (query.dateTo !== undefined) params.set("date_to", query.dateTo);
    if (query.status !== undefined) {
      params.set("transaction_status", TRANSACTION_STATUS_CODES[query.status]);
    }
    if (query.continuationKey !== undefined) params.set("continuation_key", query.continuationKey);
    const page = await this.transactionPage(accountId, params);
    if (query.status !== undefined) {
      page.transactions = page.transactions.filter((transaction) => transaction.status === query.status);
    }
    return page;
  }

  /** Enable Banking's "longest" strategy: it finds the earliest day the bank shares, up to today. */
  async listLongestTransactions(accountId: string, continuationKey?: string): Promise<TransactionPage> {
    // Every page repeats the strategy: the continuation key is only valid with the same parameters.
    const params = new URLSearchParams({ strategy: "longest" });
    if (continuationKey !== undefined) params.set("continuation_key", continuationKey);
    return this.transactionPage(accountId, params);
  }

  private async transactionPage(accountId: string, params: URLSearchParams): Promise<TransactionPage> {
    const [account] = await this.selectAccounts(accountId);
    if (account === undefined) throw unknownAccount();
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    const raw = await this.request(
      `/accounts/${encodeURIComponent(accountId)}/transactions${suffix}`,
      {},
      true,
    );
    logTransactionFields(PROVIDER_LABEL, account.institution, "get_account_transactions", raw, "transactions");
    const response = parseTransactionsResponse(raw);

    const page: TransactionPage = {
      transactions: response.transactions.map((transaction) => normalizeTransaction(accountId, transaction)),
    };
    if (response.continuation_key) page.continuationKey = response.continuation_key;
    return page;
  }

  async listConnections(): Promise<ConnectionSummary[]> {
    return Promise.all(
      (await this.sessions.list()).map(async (sessionId) => {
        try {
          const session = await this.session(sessionId);
          return {
            sessionId,
            institution: session.aspsp.name,
            country: session.aspsp.country,
            psuType: session.psu_type,
            status: session.status,
            accountCount: session.accounts.length,
            ...(session.access?.valid_until === undefined ? {} : { validUntil: session.access.valid_until }),
          };
        } catch {
          return { sessionId, status: "UNAVAILABLE" };
        }
      }),
    );
  }

  /** Every session with its state, for setup: the IDs it removes and reconnects by. */
  async connectionDetails(): Promise<SetupConnection[]> {
    return (await this.listConnections()).map((connection) => ({
      provider: "enable_banking",
      connectionId: connection.sessionId,
      ...(connection.institution === undefined ? {} : { institution: connection.institution }),
      ...(connection.country === undefined ? {} : { country: connection.country }),
      ...(connection.psuType === undefined ? {} : { psuType: connection.psuType }),
      state: connection.status === "UNAVAILABLE"
        ? "unavailable"
        : connection.status === "EXPIRED"
          ? "expired"
          : connection.status === "AUTHORIZED"
            ? consentState(connection.validUntil)
            : "needs_reconnect",
      ...(connection.validUntil === undefined ? {} : { consentExpiresAt: connection.validUntil }),
      ...(connection.accountCount === undefined ? {} : { accountCount: connection.accountCount }),
    }));
  }

  async connectionStatuses(): Promise<Array<Omit<ConnectionStatus, "provider"> & { connectionId: string }>> {
    return (await this.connectionDetails()).map(({ provider: _provider, psuType: _psuType, ...status }) => status);
  }

  async listInstitutions(filter: InstitutionFilter): Promise<string[]> {
    return (await this.availableInstitutions(filter))
      .map(({ name }) => name)
      .sort((left, right) => left.localeCompare(right));
  }

  async startAuthorization(
    input: StartAuthorizationInput,
    redirectUrl: string,
    state: string,
  ): Promise<string> {
    const aspsps = await this.availableInstitutions(input);
    const institution = aspsps.find(
      ({ name }) => name.toLocaleLowerCase() === input.institution.toLocaleLowerCase(),
    );
    if (institution === undefined) {
      throw new PublicError(
        "Bank not found. Use the exact name shown by Enable Banking for this country and account type.",
        "institution_not_found",
      );
    }

    const safetyMarginSeconds = Math.min(60, institution.maximum_consent_validity - 1);
    const validUntil = new Date(
      Date.now() + (institution.maximum_consent_validity - safetyMarginSeconds) * 1_000,
    ).toISOString();
    const response = startAuthorizationResponseSchema.parse(
      await this.request("/auth", {
        method: "POST",
        body: JSON.stringify({
          // transactions_extended_history: the stored history wants every month a bank will
          // share, so where a bank (Intesa, CBI Globe banks, Swedbank) needs an extra consent
          // or SCA step for history older than 90 days, the owner is asked for it.
          access: { balances: true, transactions: true, transactions_extended_history: true, valid_until: validUntil },
          aspsp: { name: institution.name, country: institution.country },
          state,
          redirect_url: redirectUrl,
          psu_type: input.psuType,
        }),
      }),
    );
    const authorizationUrl = new URL(response.url);
    if (authorizationUrl.protocol !== "https:") {
      throw new PublicError("Enable Banking returned an invalid authorization URL.", "invalid_redirect");
    }
    return authorizationUrl.toString();
  }

  private async availableInstitutions(filter: InstitutionFilter) {
    const params = new URLSearchParams({
      country: filter.country,
      psu_type: filter.psuType,
      service: "AIS",
    });
    return aspspsSchema.parse(await this.request(`/aspsps?${params.toString()}`)).aspsps;
  }

  async completeAuthorization(code: string): Promise<string> {
    const response = authorizeSessionResponseSchema.parse(
      await this.request("/sessions", {
        method: "POST",
        body: JSON.stringify({ code }),
      }),
    );
    await this.sessions.add(response.session_id);
    return response.session_id;
  }

  async removeConnection(sessionId: string): Promise<void> {
    const configured = await this.sessions.list();
    if (!configured.includes(sessionId)) {
      throw new PublicError("Unknown Enable Banking session.", "unknown_session");
    }
    try {
      await this.request(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    } catch (error) {
      if (
        !(error instanceof PublicError) ||
        (error.code !== "provider_reauthorization_required" && error.code !== "provider_not_found")
      ) {
        throw error;
      }
    }
    await this.sessions.remove(sessionId);
  }

  private async selectAccounts(accountId?: string): Promise<AuthorizedAccount[]> {
    const accounts = await this.authorizedAccounts();
    if (accountId === undefined) return this.uniqueAccounts(accounts);
    const account = accounts.find((candidate) => candidate.accountId === accountId);
    if (account === undefined) throw unknownAccount();
    return [account];
  }

  /** Account details, read at most once per request. */
  private accountDetails(accountId: string): Promise<z.output<typeof accountDetailsSchema>> {
    let promise = this.detailsPromises.get(accountId);
    if (promise === undefined) {
      promise = this.request(`/accounts/${encodeURIComponent(accountId)}/details`, {}, true)
        .then((value) => accountDetailsSchema.parse(value));
      this.detailsPromises.set(accountId, promise);
    }
    return promise;
  }

  /**
   * Drops an account only when another session already returned the same account.
   * The primary identification hash is based on the account number, so currency
   * accounts sharing one IBAN (e.g. Revolut EUR and GBP) share a hash: when hashes
   * collide, the currency must match too. Holder names and balances are never used.
   */
  private async uniqueAccounts(accounts: AuthorizedAccount[]): Promise<AuthorizedAccount[]> {
    const keys = await this.identityKeys(accounts);
    return uniqueBy(accounts.map((account, index) => ({ account, key: keys[index] })), ({ key }) => key)
      .map(({ account }) => account);
  }

  /**
   * Session account IDs change with every consent; the identification hash does not. With
   * the currency always added (accounts sharing one IBAN share a hash), it identifies an
   * account's stored history across reconnects, however many currency accounts it gains.
   * Details are read once per request, and listing accounts reads them anyway.
   */
  async storageIds(): Promise<Map<string, string>> {
    const accounts = await this.uniqueAccounts(await this.authorizedAccounts());
    const ids = new Map<string, string>();
    await Promise.all(accounts.map(async (account) => {
      if (account.identificationHash === undefined) return;
      const { currency } = await this.accountDetails(account.accountId);
      ids.set(account.accountId, `enable_banking\u0000${account.identificationHash}\u0000${currency}`);
    }));
    return ids;
  }

  /** The same key for the same bank account in any session; undefined when the bank gives no hash. */
  private async identityKeys(accounts: AuthorizedAccount[]): Promise<Array<string | undefined>> {
    const hashCounts = new Map<string, number>();
    for (const { identificationHash } of accounts) {
      if (identificationHash !== undefined) hashCounts.set(identificationHash, (hashCounts.get(identificationHash) ?? 0) + 1);
    }
    const keys = await Promise.all(accounts.map(async (account) => {
      const hash = account.identificationHash;
      if (hash === undefined) return undefined;
      if (hashCounts.get(hash) === 1) return hash;
      // Only colliding accounts pay for a details read. If it fails, keep the account visible.
      try {
        return `${hash}\u0000${(await this.accountDetails(account.accountId)).currency}`;
      } catch {
        return undefined;
      }
    }));
    return keys;
  }

  private async authorizedAccounts(): Promise<AuthorizedAccount[]> {
    this.accountsPromise ??= this.loadAuthorizedAccounts();
    return this.accountsPromise;
  }

  private session(sessionId: string): Promise<z.output<typeof sessionSchema>> {
    let promise = this.sessionPromises.get(sessionId);
    if (promise === undefined) {
      promise = this.request(`/sessions/${encodeURIComponent(sessionId)}`).then((body) => sessionSchema.parse(body));
      this.sessionPromises.set(sessionId, promise);
    }
    return promise;
  }

  private async loadAuthorizedAccounts(): Promise<AuthorizedAccount[]> {
    const sessionIds = await this.sessions.list();
    if (sessionIds.length === 0) throw setupRequired();

    const sessions = await Promise.all(
      sessionIds.map(async (sessionId) => {
        try {
          return { sessionId, ...await this.session(sessionId) };
        } catch (error) {
          if (
            error instanceof PublicError &&
            (error.code === "provider_reauthorization_required" || error.code === "provider_not_found")
          ) {
            return undefined;
          }
          throw error;
        }
      }),
    );

    const accounts = new Map<string, AuthorizedAccount>();
    for (const session of sessions) {
      if (session === undefined || session.status !== "AUTHORIZED") continue;
      for (const accountId of session.accounts) {
        const identificationHash = session.accounts_data?.find(({ uid }) => uid === accountId)?.identification_hash;
        accounts.set(accountId, {
          accountId,
          sessionId: session.sessionId,
          institution: session.aspsp.name,
          country: session.aspsp.country,
          ...(identificationHash === undefined ? {} : { identificationHash }),
        });
        if (accounts.size > MAX_ENABLE_BANKING_ACCOUNTS) {
          throw new PublicError(
            "Enable Banking returned too many accounts for this personal deployment.",
            "provider_account_limit_exceeded",
          );
        }
      }
    }
    if (accounts.size === 0) throw setupRequired();
    return [...accounts.values()];
  }

  private async authorizationToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    if (this.token !== undefined && now < this.token.refreshAt) return this.token.promise;
    // The client belongs to one request. Share signing work across its provider calls,
    // including concurrent session discovery, without caching any financial data.
    const promise = this.signAuthorizationToken(now);
    this.token = { promise, refreshAt: now + 3_540 };
    try {
      return await promise;
    } catch (error) {
      if (this.token?.promise === promise) this.token = undefined;
      throw error;
    }
  }

  private async signAuthorizationToken(now: number): Promise<string> {
    this.keyPromise ??= importPKCS8(this.config.privateKeyPem, "RS256");
    return new SignJWT({})
      .setProtectedHeader({
        alg: "RS256",
        typ: "JWT",
        kid: this.config.applicationId,
      })
      .setIssuer("enablebanking.com")
      .setAudience("api.enablebanking.com")
      .setIssuedAt(now)
      .setExpirationTime(now + 3_600)
      .sign(await this.keyPromise);
  }

  private async request(
    path: string,
    init: { method?: "DELETE" | "GET" | "POST"; body?: string } = {},
    includePsuHeaders = false,
  ): Promise<unknown> {
    const headers = new Headers({ Authorization: `Bearer ${await this.authorizationToken()}` });
    if (includePsuHeaders) for (const [name, value] of this.psuHeaders ?? []) headers.set(name, value);
    const operation = providerOperation(path);
    return providerFetch({
      url: `${API_ORIGIN}${path}`,
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      providerLabel: PROVIDER_LABEL,
      operation,
      toError: (response) => providerError(response, operation),
    });
  }
}

function parseTransactionsResponse(value: unknown) {
  return parseProviderResponse(transactionsSchema, value, {
    providerLabel: PROVIDER_LABEL, operation: "get_account_transactions", dataKind: "transaction",
  });
}

async function providerError(response: Response, operation: string): Promise<PublicError> {
  const errorCode = await readProviderErrorCode(response, errorResponseSchema, { providerLabel: PROVIDER_LABEL, operation });
  if (errorCode === "EXPIRED_SESSION" || errorCode === "REVOKED_SESSION" || errorCode === "CLOSED_SESSION") {
    return new PublicError(
      "Enable Banking authorization has expired or is no longer active. Reauthorize this account.",
      "provider_reauthorization_required",
    );
  }
  if (errorCode === "WRONG_CONTINUATION_KEY") {
    return new PublicError(
      "The Enable Banking pagination cursor is no longer valid. Start the query again.",
      "provider_cursor_invalid",
    );
  }
  if (errorCode === "WRONG_TRANSACTIONS_PERIOD") {
    // The consent does not reach that far back (many banks share 90 days unless the
    // connection was authorized for more). Not momentary, so it is never retried.
    return new PublicError(
      "The bank does not share transactions that far back for this connection. Ask for a shorter range, or reconnect the bank to request longer history.",
      "provider_period_unavailable",
    );
  }
  if (errorCode === "ASPSP_TIMEOUT" || response.status === 408) return providerTimeout(PROVIDER_LABEL);
  if (errorCode === "ASPSP_RATE_LIMIT_EXCEEDED") return bankRateLimited();
  if (response.status === 401) {
    return new PublicError("Enable Banking rejected the configured credentials.", "provider_auth_failed");
  }
  return statusFallbackError(PROVIDER_LABEL, response.status);
}

function providerOperation(path: string): string {
  if (/^\/accounts\/[^/]+\/details$/.test(path)) return "get_account_details";
  if (/^\/accounts\/[^/]+\/balances$/.test(path)) return "get_account_balances";
  if (/^\/accounts\/[^/]+\/transactions(?:\?|$)/.test(path)) return "get_account_transactions";
  if (/^\/sessions\/[^/]+$/.test(path)) return "session";
  if (path === "/sessions") return "complete_authorization";
  if (path === "/auth") return "start_authorization";
  if (path.startsWith("/aspsps?")) return "list_aspsps";
  return "unknown";
}


function normalizeTransaction(accountId: string, transaction: EnableBankingTransaction): Transaction {
  const credit = transaction.credit_debit_indicator === "CRDT";
  const counterparty = optionalText(credit ? transaction.debtor?.name : transaction.creditor?.name);
  const bankTransactionDescription = optionalText(transaction.bank_transaction_code?.description);
  const bankTransactionCode = [transaction.bank_transaction_code?.code, transaction.bank_transaction_code?.sub_code]
    .map((part) => optionalText(part))
    .filter((part): part is string => part !== undefined)
    .join("/") || undefined;
  // What a payment in another currency cost in that currency (e.g. a card payment abroad).
  const instructed = amountSchema.safeParse(transaction.exchange_rate?.instructed_amount);
  const original = instructed.success && instructed.data.currency !== transaction.transaction_amount.currency
    ? instructed.data
    : undefined;
  const description = [transaction.remittance_information?.join(" "), transaction.note]
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join(" — ");

  return {
    accountId,
    amount: formatAmount(new Money(transaction.transaction_amount.amount).abs(), transaction.transaction_amount.currency),
    currency: transaction.transaction_amount.currency,
    direction: credit ? ("credit" as const) : ("debit" as const),
    status: TRANSACTION_STATUSES[transaction.status],
    ...(transaction.transaction_date === undefined
      ? {}
      : { transactionDate: transaction.transaction_date }),
    ...(transaction.booking_date === undefined ? {} : { bookingDate: transaction.booking_date }),
    ...(transaction.value_date === undefined ? {} : { valueDate: transaction.value_date }),
    ...(counterparty === undefined ? {} : { counterparty }),
    ...(description.length === 0 ? {} : { description }),
    ...(transaction.merchant_category_code === undefined
      ? {}
      : { merchantCategoryCode: transaction.merchant_category_code }),
    ...(transaction.entry_reference === undefined ? {} : { reference: transaction.entry_reference }),
    ...(transaction.reference_number === undefined ? {} : { paymentReference: transaction.reference_number }),
    ...(bankTransactionDescription === undefined ? {} : { bankTransactionDescription }),
    ...(bankTransactionCode === undefined ? {} : { bankTransactionCode }),
    ...(original === undefined ? {} : {
      originalAmount: formatAmount(new Money(original.amount).abs(), original.currency),
      originalCurrency: original.currency,
    }),
  };
}

