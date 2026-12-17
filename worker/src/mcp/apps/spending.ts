// The page finance_show_spending shows in MCP Apps hosts (Claude, ChatGPT), drawn as a card of
// Claude's Personal Finance page: a title, the total and its change inside a ring of the
// categories, and a row per group. The ⋯ menu switches spending and income, categories and
// payees, the period and the currency; a row opens the group's transactions. A change of
// what, grouping or period calls the tool again through the host; a change of currency only
// redraws. Either way the model is told what is on screen.
//
// Hosts that keep a page's state (viewState) get the owner's view back when they draw the chart
// again, after a reload or in a reopened conversation: the arguments, the currency and the open
// group, never amounts. The chart first shows the answer the host gives it, then asks again for
// the saved view if it differs.
//
// Payee names and descriptions come from banks and merchants: they go into the page as text
// (textContent), never as markup.
import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { Category } from "../../analysis/categories";
import { type Args, type Breakdown, type CurrencyBreakdown, type Direction, type Group, type GroupBy, type Search, SEARCH_TOOL, searchArguments, SPENDING_TOOL } from "./spending-contract";
import "./spending.css";

type Change = NonNullable<Group["change"]>;
type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;

const TRANSACTIONS_SHOWN = 25;
/** Waits this long after the last change before saving the view, so a run of clicks saves once. */
const SAVE_DELAY_MS = 500;

/** The view the host keeps for the chart: what the owner chose, never what the answer held. */
interface SavedView {
  version: 1;
  args: Args;
  currency?: string;
  open?: string;
}

/** Each category's colour: soft tones, as on Claude's Personal Finance cards. Names come from the server. */
const CATEGORY_COLORS: Readonly<Record<Category, string>> = {
  groceries: "#5aae7e",
  eating_out: "#e5a23e",
  transport: "#4f7fd1",
  travel: "#62aed3",
  shopping: "#d97aa0",
  home: "#b0906c",
  bills: "#dcbc54",
  subscriptions: "#9d7fd0",
  health: "#d9685e",
  leisure: "#7b7fd0",
  personal_care: "#55b3a8",
  taxes_government: "#9b9a93",
  gifts_donations: "#5ea9bb",
  people: "#e3937d",
  transfers: "#b7b6ae",
  other: "#c8c7bf",
  work: "#5aae7e",
  family: "#e5a23e",
  interest: "#5ea9bb",
  sales: "#d97aa0",
  government: "#7b7fd0",
  money_back: "#55b3a8",
  other_income: "#c8c7bf",
  fees: "#d9685e",
  cash: "#86ad72",
  uncategorised: "#d6d5ce",
};
/** Payees have no colour of their own: one for every one. */
const PAYEE_COLOR = "#4f7fd1";

const app = new App({ name: "Spending chart", version: "1.0.0" });
let locale: string | undefined;
let args: Args | undefined;
let data: Breakdown | undefined;
let currency: string | undefined;
let open: string | undefined;
let menuOpen = false;
/** Why the latest change of view failed, shown in the card over the view before it. */
let error: string | undefined;
/** Whether the model may not know what is on screen: telling it failed. */
let unseen = false;
/** The latest request: an older answer that arrives after a newer request is dropped. */
let request = 0;
/** Which answer is on screen: a group's transactions that arrive for an older one are dropped. */
let shownAnswer = 0;
const searches = new Map<string, Search | Error>();
/** Whether the saved view has been looked at: only the first answer the host gives restores it. */
let restored = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const main = document.createElement("main");
document.body.append(main);
main.append(note("Loading…"));

function applyContext(context: McpUiHostContext): void {
  if (context.theme !== undefined) applyDocumentTheme(context.theme);
  if (context.styles?.variables !== undefined) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts !== undefined) applyHostFonts(context.styles.css.fonts);
  if (context.locale !== undefined) locale = context.locale;
}

app.onhostcontextchanged = (context) => {
  applyContext(context);
  render();
};
app.ontoolresult = (result) => {
  if (!show(result) || restored) return;
  restored = true;
  void restore();
};
// A save still waiting would be lost when the host removes the chart: send it first.
app.onteardown = async () => {
  await writeView();
  return {};
};
app.ontoolcancelled = () => {
  if (data === undefined) showError("The chart was cancelled.");
};

try {
  await app.connect();
  const context = app.getHostContext();
  if (context !== undefined) applyContext(context);
} catch (failure) {
  showError(`The chart could not connect: ${messageOf(failure)}`);
}

/**
 * Shows a finance_show_spending answer: the chart it says it shows. On an error the view before
 * stays, with the error over it. Whether it showed.
 */
function show(result: ToolResult): boolean {
  const answer = result.structuredContent as Partial<Breakdown> | undefined;
  if (result.isError === true || answer?.byCurrency === undefined || answer.shown === undefined) {
    showError(result.isError === true ? textOf(result.content) : "The chart's data did not arrive.");
    return false;
  }
  data = answer as Breakdown;
  args = data.shown;
  error = undefined;
  open = undefined;
  searches.clear();
  shownAnswer += 1;
  main.removeAttribute("aria-busy");
  render();
  return true;
}

/** Tells the model what the owner is now looking at; if that fails, the card says so. */
function tell(shown: Args): void {
  const what = shown.direction === "out" ? "spending" : "income";
  const account = shown.accountId === undefined ? "all accounts" : `account ${shown.accountId}`;
  const text = `The owner is viewing the ${SPENDING_TOOL} chart: ${what} by ${shown.groupBy}, ${shown.dateFrom} to ${shown.dateTo}, ${account}${currency === undefined ? "" : `, in ${currency}`}.`;
  app.updateModelContext({ content: [{ type: "text", text }] }).then(
    () => {
      if (!unseen) return;
      unseen = false;
      render();
    },
    (failure: unknown) => {
      console.error("updateModelContext failed", failure);
      unseen = true;
      render();
    },
  );
}

/** Shows the breakdown for new arguments, and tells the model what is on screen. */
async function load(next: Args): Promise<void> {
  const mine = ++request;
  menuOpen = false;
  main.setAttribute("aria-busy", "true");
  render();
  try {
    const result = await app.callServerTool({ name: SPENDING_TOOL, arguments: { ...next } });
    if (mine === request && show(result) && args !== undefined) {
      tell(args);
      saveView();
    }
  } catch (failure) {
    if (mine === request) showError(messageOf(failure));
  }
}

/** A group's transactions, loaded once when it is first opened. */
async function openGroup(group: Group): Promise<void> {
  if (args === undefined) return;
  open = open === group.key ? undefined : group.key;
  render();
  saveView();
  if (open === undefined || searches.has(group.key)) return;
  const answer = shownAnswer;
  try {
    const result = await app.callServerTool({ name: SEARCH_TOOL, arguments: searchArguments(args, group, TRANSACTIONS_SHOWN) });
    if (answer !== shownAnswer) return;
    searches.set(group.key, result.isError === true || result.structuredContent === undefined
      ? new Error(textOf(result.content))
      : result.structuredContent as unknown as Search);
  } catch (failure) {
    if (answer !== shownAnswer) return;
    searches.set(group.key, new Error(messageOf(failure)));
  }
  render();
}

/**
 * Puts back the view the host kept, if any: asks again for its arguments when they differ from
 * the answer on screen, then picks its currency and opens its group.
 */
async function restore(): Promise<void> {
  const saved = savedView(app.getHostContext()?.viewState);
  if (saved === undefined || args === undefined) return;
  if (!sameArgs(saved.args, args)) {
    await load(saved.args);
    if (!sameArgs(saved.args, args)) return;
  }
  if (saved.currency !== undefined) currency = saved.currency;
  render();
  const group = saved.open === undefined || currency === undefined
    ? undefined
    : data?.byCurrency[currency]?.groups.find(({ key }) => key === saved.open);
  if (group !== undefined) await openGroup(group);
}

/** Saves the view with the host, a moment after the last change, when the host keeps one. */
function saveView(): void {
  const keeps = app.getHostCapabilities()?.viewState;
  if (keeps === undefined || keeps.readOnly === true || args === undefined) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void writeView(), SAVE_DELAY_MS);
}

/**
 * Sends the view now, and stops a save still waiting: the host closes the chart by asking it
 * to tear down, and a save made then is answered before the chart goes. Skips a view larger
 * than the host keeps (maxBytes, measured as the spec does: UTF-8 JSON).
 */
async function writeView(): Promise<void> {
  if (saveTimer === undefined) return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const keeps = app.getHostCapabilities()?.viewState;
  if (keeps === undefined || keeps.readOnly === true || args === undefined) return;
  const view: SavedView = {
    version: 1,
    args,
    ...(currency === undefined ? {} : { currency }),
    ...(open === undefined ? {} : { open }),
  };
  if (new TextEncoder().encode(JSON.stringify(view)).length > keeps.maxBytes) return;
  await app.setViewState({ ...view }).catch((failure: unknown) => console.error("setViewState failed", failure));
}

/** A saved view this page wrote, or undefined: the host hands back whatever was stored. */
function savedView(state: Record<string, unknown> | null | undefined): SavedView | undefined {
  if (state?.version !== 1 || typeof state.args !== "object" || state.args === null) return undefined;
  const saved = state.args as Record<string, unknown>;
  const text = (value: unknown): value is string => typeof value === "string";
  if (!text(saved.dateFrom) || !text(saved.dateTo) || !text(saved.compareTo)) return undefined;
  if (saved.groupBy !== "category" && saved.groupBy !== "payee") return undefined;
  if (saved.direction !== "out" && saved.direction !== "in") return undefined;
  if (saved.accountId !== undefined && !text(saved.accountId)) return undefined;
  return {
    version: 1,
    args: saved as unknown as Args,
    ...(text(state.currency) ? { currency: state.currency } : {}),
    ...(text(state.open) ? { open: state.open } : {}),
  };
}

function sameArgs(a: Args, b: Args): boolean {
  return a.dateFrom === b.dateFrom && a.dateTo === b.dateTo && a.groupBy === b.groupBy
    && a.direction === b.direction && a.compareTo === b.compareTo && a.accountId === b.accountId;
}

function render(): void {
  if (args === undefined || data === undefined) {
    if (error !== undefined) main.replaceChildren(note(error, "note error"));
    return;
  }
  const periods = presets();
  const preset = periods.find(([, from, to]) => from === args!.dateFrom && to === args!.dateTo)?.[0];
  const currencies = Object.entries(data.byCurrency).sort(([, a], [, b]) => b.count - a.count).map(([code]) => code);
  if (currency === undefined || !currencies.includes(currency)) currency = currencies[0];
  const breakdown = currency === undefined ? undefined : data.byCurrency[currency];

  const card = el("section", { className: "card" }, header(args, preset));
  if (menuOpen) card.append(menu(args, periods, preset, currencies));
  if (error !== undefined) card.append(note(error, "note error"));
  if (breakdown === undefined || currency === undefined) {
    card.append(note(`Nothing ${args.direction === "out" ? "went out" : "came in"} in this period.`));
  } else {
    card.append(chart(breakdown, currency, args), groups(breakdown, currency, args));
  }
  if (!data.complete) card.append(note("Some history is missing: totals are a lower bound."));
  if (unseen) card.append(note("The assistant may not know you changed this view."));
  main.replaceChildren(card);
}

/** The card's title, as the Personal Finance cards name theirs, and its ⋯ menu. */
function header(shown: Args, preset: string | undefined): HTMLElement {
  const what = shown.direction === "out"
    ? shown.groupBy === "category" ? "Categories" : "Payees"
    : shown.groupBy === "category" ? "Income by category" : "Income by payee";
  const button = el("button", { className: "more" }, "⋯");
  button.setAttribute("aria-label", "Options");
  button.setAttribute("aria-expanded", String(menuOpen));
  button.addEventListener("click", () => {
    menuOpen = !menuOpen;
    render();
  });
  return el("header", {}, el("h2", {}, preset === undefined ? `${what} · ${period(shown)}` : `${what} ${preset.toLowerCase()}`), button);
}

/** Every choice the tool takes, as chips: what, how it is grouped, the period, the currency. */
function menu(shown: Args, periods: Array<[string, string, string]>, preset: string | undefined, currencies: string[]): HTMLElement {
  const current = `${shown.dateFrom}/${shown.dateTo}`;
  const periodChoices: Array<[string, string]> = periods.map(([label, from, to]) => [`${from}/${to}`, label]);
  if (preset === undefined) periodChoices.unshift([current, period(shown)]);
  const panel = el("div", { className: "menu" },
    chips<Direction>([["out", "Spending"], ["in", "Income"]], shown.direction, (direction) => void load({ ...shown, direction })),
    chips<GroupBy>([["category", "Categories"], ["payee", "Payees"]], shown.groupBy, (groupBy) => void load({ ...shown, groupBy })),
    chips<string>(periodChoices, current, (value) => {
      const [dateFrom, dateTo] = value.split("/") as [string, string];
      void load({ ...shown, dateFrom, dateTo });
    }),
  );
  if (currencies.length > 1 && currency !== undefined) {
    panel.append(chips<string>(currencies.map((code) => [code, code]), currency, (code) => {
      currency = code;
      render();
      tell(shown);
      saveView();
    }));
  }
  if (data?.dataAsOf !== undefined) {
    panel.append(note(`Synced ${new Date(data.dataAsOf).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}`));
  }
  return panel;
}

/** The total and its change, inside a ring of the categories; payees have no ring. */
function chart(breakdown: CurrencyBreakdown, code: string, shown: Args): HTMLElement {
  const versus = shown.compareTo === "previous_year" ? "vs a year ago" : "vs before";
  const centre = el("div", { className: "centre" },
    el("div", { className: "total" }, money(breakdown.total, code)),
    ...(breakdown.change === undefined ? [] : [el("div", { className: "versus" }, changeBadge(breakdown.change, shown.direction), ` ${versus}`)]),
  );
  const ring = shown.groupBy === "category" && breakdown.groups.length > 0;
  return el("div", { className: ring ? "panel ring" : "panel" }, ...(ring ? [donut(breakdown.groups)] : []), centre);
}

function groups(breakdown: CurrencyBreakdown, code: string, shown: Args): HTMLElement {
  const list = el("div", { className: "groups" });
  for (const group of breakdown.groups) {
    const expanded = open === group.key;
    const dot = el("span", { className: "dot" });
    dot.style.background = colorOf(group, shown.groupBy);
    const row = el("button", { className: "row" },
      dot,
      el("span", { className: "label" }, group.label),
      el("span", { className: "amount" }, money(group.total, code)),
    );
    row.setAttribute("aria-expanded", String(expanded));
    row.addEventListener("click", () => void openGroup(group));
    list.append(row);
    if (expanded) list.append(transactions(searches.get(group.key)));
  }
  if (breakdown.otherGroups !== undefined) {
    const others = breakdown.otherGroups;
    list.append(el("div", { className: "row muted" },
      el("span", {}),
      el("span", { className: "label" }, `${others.groups} more`),
      el("span", { className: "amount" }, money(others.total, code)),
    ));
  }
  return list;
}

function transactions(search: Search | Error | undefined): HTMLElement {
  if (search === undefined) return note("Loading…");
  if (search instanceof Error) return note(search.message, "note error");
  const list = el("ul", { className: "transactions" });
  for (const transaction of search.transactions) {
    const date = transaction.transactionDate ?? transaction.bookingDate ?? transaction.valueDate ?? "";
    const refund = transaction.kind === "refund";
    list.append(el("li", {},
      el("span", { className: "date" }, shortDate(date)),
      el("span", { className: "label" }, transaction.description === undefined || transaction.description === transaction.payee
        ? transaction.payee
        : `${transaction.payee} · ${transaction.description}`),
      el("span", { className: refund ? "amount refund" : "amount" }, `${refund ? "+" : ""}${money(transaction.amount, transaction.currency)}`),
    ));
  }
  if (search.nextCursor !== undefined) {
    list.append(el("li", { className: "note" }, `The latest ${search.transactions.length}; ask in the chat for the rest.`));
  }
  return list;
}

/** A thick ring of the categories, largest first from the top, with rounded ends and a gap between. */
function donut(shown: Group[]): SVGElement {
  const svg = svgEl("svg", { viewBox: "0 0 100 100", class: "donut", role: "img", "aria-label": "Share of each category" });
  const total = shown.reduce((sum, group) => sum + Number(group.total), 0);
  if (total <= 0) return svg;
  const radius = 42;
  const width = 9;
  const circumference = 2 * Math.PI * radius;
  // Round ends reach half the stroke past each end, so each segment is drawn that much shorter,
  // and a small segment becomes a dot.
  const trim = shown.length > 1 ? width + 3.5 : 0;
  let offset = 0;
  for (const group of shown) {
    const length = (Number(group.total) / total) * circumference;
    const circle = svgEl("circle", {
      cx: "50", cy: "50", r: String(radius), fill: "none",
      stroke: colorOf(group, "category"), "stroke-width": String(width), "stroke-linecap": "round",
      "stroke-dasharray": `${Math.max(length - trim, 0.001)} ${circumference}`,
      "stroke-dashoffset": String(-(offset + trim / 2)),
      transform: "rotate(-90 50 50)",
    });
    circle.append(svgEl("title", {}, group.label));
    svg.append(circle);
    offset += length;
  }
  return svg;
}

function chips<T extends string>(options: Array<[T, string]>, selected: T, choose: (value: T) => void): HTMLElement {
  const group = el("div", { className: "chips", role: "group" });
  for (const [value, label] of options) {
    const button = el("button", {}, label);
    button.setAttribute("aria-pressed", String(value === selected));
    button.addEventListener("click", () => { if (value !== selected) choose(value); });
    group.append(button);
  }
  return group;
}

/** The usual periods, counted to today on the owner's calendar. */
/** The usual periods, as [label, dateFrom, dateTo]. In UTC dates, as the Worker counts today:
 *  a local date ahead of it would ask for a day that hasn't started there. */
function presets(): Array<[string, string, string]> {
  const now = new Date();
  const today = isoDate(now);
  const utc = (months: number, day: number) => isoDate(new Date(Date.UTC(now.getUTCFullYear(), months, day)));
  const monthStart = (monthsBack: number) => utc(now.getUTCMonth() - monthsBack, 1);
  return [
    ["This month", monthStart(0), today],
    ["Last month", monthStart(1), utc(now.getUTCMonth(), 0)],
    ["Last 3 months", monthStart(2), today],
    ["This year", utc(0, 1), today],
    ["Last 12 months", monthStart(11), today],
  ];
}

/** The change against the comparison: up is bad for spending and good for income. */
function changeBadge(change: Change, direction: Direction): HTMLElement {
  const amount = Number(change.amount);
  const tone = amount === 0 ? "flat" : (amount > 0) === (direction === "in") ? "good" : "bad";
  const text = change.percent === undefined ? "new" : `${amount > 0 ? "▲" : amount < 0 ? "▼" : ""} ${change.percent.replace(/^[+-]/, "")}%`;
  return el("span", { className: `change ${tone}` }, text.trim());
}

function colorOf(group: Group, groupBy: GroupBy): string {
  if (groupBy === "payee") return PAYEE_COLOR;
  return Object.hasOwn(CATEGORY_COLORS, group.key) ? CATEGORY_COLORS[group.key as Category] : CATEGORY_COLORS.other;
}

function period(shown: Args): string {
  return `${shortDate(shown.dateFrom)} – ${shortDate(shown.dateTo)}`;
}

function money(amount: string, code: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: code }).format(Number(amount));
  } catch {
    return `${amount} ${code}`;
  }
}

function shortDate(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return iso;
  const sameYear = year === new Date().getUTCFullYear();
  return date.toLocaleDateString(locale, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function textOf(content: Array<{ type: string; text?: string }> | undefined): string {
  return content?.map((part) => part.text ?? "").join(" ").trim() || "The chart could not be loaded.";
}

/** Shows an error: over the view on screen, or alone before there is one. */
function showError(message: string): void {
  error = message;
  main.removeAttribute("aria-busy");
  render();
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

function note(text: string, className = "note"): HTMLElement {
  return el("p", { className }, text);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { className?: string; role?: string },
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className !== undefined) node.className = props.className;
  if (props.role !== undefined) node.setAttribute("role", props.role);
  node.append(...children);
  return node;
}

function svgEl(tag: string, attributes: Record<string, string>, text?: string): SVGElement {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}
