// Every operation, in the order clients list them. src/mcp/ serves MCP_OPERATIONS as tools and
// src/api/ serves API_OPERATIONS as routes. Most are shared; setup is split differently by the
// two (see ./setup.ts) and the spending chart is MCP-only, so a new shared operation added here
// reaches both.
import { getCashFlow, getSpendingBreakdown, listRecurring, activityReview, showSpending } from "./analysis";
import { getPayeeLists, listPayeeCategories, setPayeeCategory, setSamePayee } from "./categories";
import type { Operation } from "./operation";
import { getBalances, listAccounts, listNotes, listTransactions, searchTransactions, setAccountName, setTransactionNote } from "./records";
import { getSnapshot } from "./snapshot";
import { connectBank, getStatus, listBanks, listConnections, removeConnection, renewConnection, setup, syncNow } from "./setup";

const SHARED = [
  listAccounts,
  getBalances,
  listTransactions,
  searchTransactions,
  setTransactionNote,
  listNotes,
  getCashFlow,
  getSpendingBreakdown,
  listRecurring,
  activityReview,
  listPayeeCategories,
  setPayeeCategory,
  setSamePayee,
  getStatus,
] as const;

/**
 * Setup as one tool, for MCP clients; and the spending chart, a page MCP Apps hosts show
 * (src/mcp/apps.ts): the iOS app draws its own from /api/v1/spending.
 */
const MCP_ONLY = [showSpending, setup] as const;
/** Setup as one route per step, for the API. */
const API_ONLY = [setAccountName, listConnections, listBanks, connectBank, renewConnection, removeConnection, syncNow, getSnapshot, getPayeeLists] as const;

/** Every API operation's name: the API's route table is keyed by it, so a missing route does not compile. */
export type ApiOperationName = (typeof SHARED | typeof API_ONLY)[number]["name"];

export const MCP_OPERATIONS: readonly Operation[] = [...SHARED, ...MCP_ONLY] as readonly Operation[];
export const API_OPERATIONS: readonly Operation[] = [...SHARED, ...API_ONLY] as readonly Operation[];

export type { Operation, OperationContext, SetupActions, SyncTask, SyncTaskState } from "./operation";
