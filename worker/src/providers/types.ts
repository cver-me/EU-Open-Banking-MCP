import type {
  AccountReadError,
  AccountSummary,
  Balance,
  ConnectionStatus,
  ProviderKey,
  TransactionPage,
  TransactionStatus,
} from "../finance";
import type { PsuType, SetupConnection } from "../finance";

export type { SetupConnection };
import type { TokenCipher } from "../lib/crypto";
import type { PsuContext } from "../lib/psu";
import type { ReturnTo, SetupFlows } from "../setup-flows";

export interface TransactionQuery {
  dateFrom?: string;
  dateTo?: string;
  status?: TransactionStatus;
  continuationKey?: string;
}

export interface BalanceReadResult {
  balances: Balance[];
  errors: AccountReadError[];
}

/**
 * What the sync reads from one provider's banks.
 * A reader serves one sync step: it may share token work within that step only.
 * Every method throws PublicError("setup_required") when the provider has no usable connection.
 */
export interface FinanceReader {
  listAccounts(): Promise<AccountSummary[]>;
  getBalances(accountId?: string): Promise<BalanceReadResult>;
  listTransactions(accountId: string, query: TransactionQuery): Promise<TransactionPage>;
  /**
   * One account's transactions from the earliest day the bank shares up to today, a day the
   * provider finds itself. For an account's first read. Providers that cannot find that day
   * leave it out, and the sync steps down through set periods instead.
   */
  listLongestTransactions?(accountId: string, continuationKey?: string): Promise<TransactionPage>;
  /**
   * Every stored connection with its state, including ones that no longer give access, and
   * its ID (as on the accounts it gives), which the sync matches accounts by.
   */
  connectionStatuses(): Promise<Array<Omit<ConnectionStatus, "provider"> & { connectionId?: string }>>;
  /**
   * For the stored history: an ID per current account ID that stays the same when the bank
   * is reconnected (account IDs often change with each consent). Accounts left out keep
   * their account ID. Providers whose account IDs are already stable need not implement it.
   */
  storageIds?(): Promise<Map<string, string>>;
}

/** Which banks to list for connecting: a country and an account type. */
export interface InstitutionFilter {
  country: string;
  psuType: PsuType;
}

/** What starting a bank authorization needs; which fields a provider requires is its own. */
export interface ConnectRequest {
  institution?: string | undefined;
  country?: string | undefined;
  psuType?: PsuType | undefined;
  /** The connection a reconnect replaces once the new consent works. */
  replaces?: string | undefined;
}

/** One provider's part of the protected setup: the /setup page, its routes, and the same as data. */
export interface ProviderSetup {
  /**
   * Starts a bank authorization and returns the URL to send the owner to. The flow's state
   * is kept in D1 (src/setup-flows.ts), so any browser can finish it at the callback.
   */
  startConnect(request: ConnectRequest, origin: string, returnTo: ReturnTo): Promise<string>;
  /** Every connection, read live from the provider (setup is the one place that does). */
  connections(): Promise<SetupConnection[]>;
  /** Removes one connection; a PublicError with code unknown_session when there is no such one. */
  remove(connectionId: string): Promise<void>;
  /** The banks that can be connected, by name; absent when the provider has its own bank picker. */
  institutions?(filter: InstitutionFilter): Promise<string[]>;
  /** Handles this provider's own setup and callback routes; undefined for any other path. */
  handle(request: Request, url: URL): Promise<Response | undefined>;
  /** This provider's section of the /setup page (connections, connect form, callback URL). */
  section(request: Request, url: URL): Promise<string>;
}

/**
 * A configured bank-data provider: everything the Worker needs from it.
 * Adapters: Enable Banking (EU) and TrueLayer (UK).
 */
export interface BankProvider {
  /** Stable key; directory entries and connections record it. */
  readonly name: ProviderKey;
  /** Human-readable coverage, for example "UK banks (TrueLayer)". */
  readonly label: string;
  /**
   * The countries whose banks this provider connects, for choosing it by a bank's country;
   * absent for a provider that covers every other country.
   */
  readonly countries?: readonly string[];
  /** True when an account ID was issued by this provider. IDs of different providers never overlap. */
  ownsAccountId(accountId: string): boolean;
  reader(psu: PsuContext): FinanceReader;
  readonly setup: ProviderSetup;
}

/** Named text records where providers keep their bank connections (src/store/connection-records.ts). */
export interface RecordStore {
  get(name: string): Promise<string | null>;
  put(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  /** Removes a record and returns its value, in one step: of two concurrent takes, one gets null. */
  take(name: string): Promise<string | null>;
  /** The records whose names start with `prefix`, by name, at most `limit`. */
  list(prefix: string, limit: number): Promise<Array<{ name: string; value: string }>>;
}

/** Deployment-wide settings a provider may use. */
export interface SharedSettings {
  /** Shared by all providers; each uses its own name prefix. */
  records: RecordStore;
  /** Bank authorizations in progress and one-time setup links, in `records`. */
  flows: SetupFlows;
  /** Present when TOKEN_ENCRYPTION_KEY is set: seals credentials before they are stored. */
  tokenCipher?: TokenCipher;
}

/**
 * How a provider is discovered from Worker secrets. Adding a provider means writing
 * one of these in its own folder and listing it in providers/registry.ts.
 */
export interface ProviderModule {
  readonly key: ProviderKey;
  readonly label: string;
  /** Secret names that enable this provider; all must be set together. */
  readonly secrets: readonly string[];
  /** Undefined when none of `secrets` is set; throws on a partial or invalid configuration. */
  fromEnv(env: Readonly<Record<string, unknown>>, shared: SharedSettings): BankProvider | undefined;
}
