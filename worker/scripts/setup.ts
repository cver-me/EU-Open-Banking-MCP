// `bun run setup`: sets up a deployment end to end with the cf CLI, and stops for the steps only a
// browser can do (README.md, "Installation"). Safe to run again: it reuses what exists, never
// replaces a key, and leaves an existing Access application as it is.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployment as current, type Deployment } from "../deployment.ts";
import {
  ACCESS_AUD_PENDING,
  DEFAULT_REDIRECT_URIS,
  PLACEHOLDERS,
  accessApplication,
  isEmail,
  isSet,
  isUuid,
  isWorkerName,
  pkcs8,
  withDeployment,
  withSwiftConstant,
  workerApplication,
  workerUrl,
} from "./setup/lib.ts";

const WORKER_DIR = new URL("..", import.meta.url).pathname;
const DEPLOYMENT_FILE = join(WORKER_DIR, "deployment.ts");
const SWIFT_FILE = join(WORKER_DIR, "../ios/Finance/Core/Deployment.swift");
const KEY_FILE = join(WORKER_DIR, "enable-banking.pem");
const CERT_FILE = join(WORKER_DIR, "enable-banking.crt");

/** cf's environment: CLOUDFLARE_ACCOUNT_ID picks the account once it is chosen. */
const env: Record<string, string | undefined> = { ...process.env };
/** What is left for the owner at the end, in order. */
const todo: string[] = [];

// ---------------------------------------------------------------- terminal

const bold = (text: string) => `\x1b[1m${text}\x1b[0m`;
const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;

function step(title: string) {
  console.log(`\n${bold(`▸ ${title}`)}`);
}

// Answers are read with a blocking read of the terminal, one line at a time: the script runs cf
// between questions, and an async reader can lose what is typed meanwhile.
function readLine(): string {
  const buffer = Buffer.alloc(1024);
  let line = "";
  for (;;) {
    const read = readSync(0, buffer, 0, buffer.length, null);
    if (read === 0) throw new Error("Input closed.");
    line += buffer.toString("utf8", 0, read);
    const end = line.indexOf("\n");
    if (end !== -1) return line.slice(0, end).replace(/\r$/, "");
  }
}

async function ask(question: string, fallback = ""): Promise<string> {
  process.stdout.write(`${question}${fallback ? dim(` [${fallback}]`) : ""}: `);
  return readLine().trim() || fallback;
}

async function askUntil(question: string, valid: (value: string) => boolean, fallback = ""): Promise<string> {
  for (;;) {
    const answer = await ask(question, fallback);
    if (valid(answer)) return answer;
    console.log("  That doesn't look right; try again.");
  }
}

async function confirm(question: string, fallback: boolean): Promise<boolean> {
  const answer = (await ask(`${question} (y/n)`, fallback ? "y" : "n")).toLowerCase();
  return answer.startsWith("y");
}

/** Reads a value without echoing it, so it stays off the screen and out of scrollback. */
async function askHidden(question: string): Promise<string> {
  process.stdout.write(`${question}: `);
  spawnSync("stty", ["-echo"], { stdio: "inherit" });
  try {
    return readLine().trim();
  } finally {
    spawnSync("stty", ["echo"], { stdio: "inherit" });
    process.stdout.write("\n");
  }
}

async function pause(instructions: string[]) {
  for (const line of instructions) console.log(`  ${line}`);
  await ask(dim("Press Enter when it's done"));
}

// ---------------------------------------------------------------- cf

interface CfResult {
  ok: boolean;
  json: unknown;
  stderr: string;
}

function cf(args: string[], input?: string): CfResult {
  const run = spawnSync("cf", [...args, "-q"], { cwd: WORKER_DIR, env, input, encoding: "utf8" });
  if (run.error) throw new Error(`Could not run cf (${run.error.message}). Run setup with \`bun run setup\` from worker/ after \`bun install\`.`);
  const stdout = run.stdout.trim();
  let json: unknown = undefined;
  if (stdout !== "") {
    try {
      json = JSON.parse(stdout);
    } catch {
      json = stdout;
    }
  }
  return { ok: run.status === 0, json, stderr: run.stderr };
}

/** cf's answer, or an error with what cf said. */
function cfJson<T>(args: string[], input?: string): T {
  const result = cf(args, input);
  if (!result.ok) throw new Error(`cf ${args.slice(0, 3).join(" ")} failed:\n${result.stderr.trim()}`);
  return result.json as T;
}

/** cf's answer, or undefined when the resource does not exist; any other failure is an error. */
function cfFind<T>(args: string[]): T | undefined {
  const result = cf(args);
  if (result.ok) return result.json as T;
  if (/\b404\b|not found|\[7002\]|\[7404\]|\[10007\]/i.test(result.stderr)) return undefined;
  throw new Error(`cf ${args.slice(0, 3).join(" ")} failed:\n${result.stderr.trim()}`);
}

/** Runs `use` with `content` in a file only this user can read, then deletes the file. */
function withPrivateFile<T>(content: string, use: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "finance-setup-"));
  const path = join(dir, "body.json");
  try {
    writeFileSync(path, content, { mode: 0o600 });
    return use(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function setWorkerSecret(worker: string, name: string, value: string) {
  cfJson(["workers", "secrets", "update", name, "--worker", worker, "--type", "secret_text"], value);
}

function writeDeployment(deployment: Deployment) {
  writeFileSync(DEPLOYMENT_FILE, withDeployment(readFileSync(DEPLOYMENT_FILE, "utf8"), deployment));
}

function deploy(secretsFile?: string) {
  const args = ["run", "deploy", ...(secretsFile ? ["--", "--secrets-file", secretsFile] : [])];
  const run = spawnSync("bun", args, { cwd: WORKER_DIR, env, stdio: "inherit" });
  if (run.status !== 0) throw new Error("The deploy failed; its output is above. Fix what it says and run `bun run setup` again.");
}

// ---------------------------------------------------------------- steps

interface Account {
  id: string;
  name: string;
}

async function signIn(): Promise<{ email: string | undefined; accounts: Account[] }> {
  step("Cloudflare login");
  type WhoAmI = { authenticated?: boolean; email?: string; accounts?: Account[] };
  let who = cfJson<WhoAmI>(["auth", "whoami"]);
  if (!who.authenticated) {
    console.log("  Opening the Cloudflare login in your browser…");
    spawnSync("cf", ["auth", "login"], { cwd: WORKER_DIR, env, stdio: "inherit" });
    who = cfJson<WhoAmI>(["auth", "whoami"]);
    if (!who.authenticated) throw new Error("Not signed in to Cloudflare. Run `npx cf auth login`, then `bun run setup` again.");
  }
  console.log(`  Signed in${who.email ? ` as ${who.email}` : ""}.`);
  return { email: who.email, accounts: who.accounts ?? [] };
}

async function chooseAccount(accounts: Account[]): Promise<Account> {
  step("Account");
  if (accounts.length === 0) throw new Error("This login sees no Cloudflare account.");
  const known = accounts.find(({ id }) => id === current.accountId);
  if (known) {
    console.log(`  ${known.name} (from deployment.ts)`);
    return known;
  }
  if (accounts.length === 1) {
    console.log(`  ${accounts[0]!.name}`);
    return accounts[0]!;
  }
  accounts.forEach(({ name, id }, index) => console.log(`  ${index + 1}. ${name} ${dim(id)}`));
  const choice = await askUntil("Which account hosts the Worker", (value) => Number(value) >= 1 && Number(value) <= accounts.length);
  return accounts[Number(choice) - 1]!;
}

async function checkPlan() {
  step("Workers Paid");
  for (;;) {
    const subscriptions = cf(["accounts", "subscriptions", "get"]);
    if (!subscriptions.ok || !Array.isArray(subscriptions.json)) {
      console.log("  Could not read the account's plans; make sure it is on Workers Paid (README.md, step 0).");
      return;
    }
    if (subscriptions.json.some((plan: { rate_plan?: { id?: string } }) => plan.rate_plan?.id === "workers_paid")) {
      console.log("  The account is on Workers Paid.");
      return;
    }
    await pause([
      "This account is on Workers Free. The sync runs on a schedule, which Workflows allow only on Workers Paid,",
      "and most analysis tool calls need more than Free's 10 ms of CPU (README.md, step 0).",
      "Dashboard → Workers & Pages → Plans: upgrade to Workers Paid ($5 a month).",
    ]);
  }
}

async function database(name: string): Promise<string> {
  step("D1 database (EU)");
  if (isSet(current.databaseId, PLACEHOLDERS.databaseId)) {
    console.log(`  Using ${current.databaseId} from deployment.ts.`);
    return current.databaseId;
  }
  type Database = { uuid: string; name: string; jurisdiction?: string | null };
  const existing = cfJson<Database[]>(["d1", "list", "--name", name]).find((database) => database.name === name);
  if (existing) {
    if (existing.jurisdiction !== "eu") throw new Error(`A D1 database named ${name} exists outside the EU jurisdiction. Pick another Worker name, or delete that database.`);
    console.log(`  Reusing ${name} (${existing.uuid}).`);
    return existing.uuid;
  }
  const created = cfJson<Database>(["d1", "create", "--name", name, "--jurisdiction", "eu"]);
  console.log(`  Created ${name} (${created.uuid}).`);
  return created.uuid;
}

async function storeKey(): Promise<string> {
  step("Store key (Secrets Store)");
  type Store = { id: string; name: string };
  let stores = cfJson<Store[]>(["secrets-store", "stores", "list"]);
  while (stores.length === 0) {
    await pause([
      "cf cannot create a Secrets Store: opening Secrets Store in the dashboard once creates the account's store.",
      "Dashboard → Storage & databases → Secrets Store. It is ready when the page shows a Store ID; setup adds the key itself.",
    ]);
    stores = cfJson<Store[]>(["secrets-store", "stores", "list"]);
  }
  const store = stores.find(({ id }) => id === current.secretsStoreId) ?? stores[0]!;
  const name = current.storeKeySecretName;
  const secrets = cfJson<Array<{ name: string }>>(["secrets-store", "secrets", "list", "--store-id", store.id, "--search", name]);
  if (secrets.some((secret) => secret.name === name)) {
    console.log(`  The key ${name} exists; it is never replaced, since that would make the stored history unreadable.`);
  } else {
    const body = JSON.stringify([{ name, value: randomBytes(32).toString("base64"), scopes: ["workers"] }]);
    withPrivateFile(body, (path) => cfJson(["secrets-store", "secrets", "create", store.id, "--body", `@${path}`]));
    console.log(`  Created ${name}. Nobody can read it back, you included: there is no backup, by design.`);
  }
  return store.id;
}

async function aiGateway(): Promise<string | null> {
  step("Payee categories (AI Gateway)");
  const wanted = await confirm("Categorise payees with Workers AI? It costs cents a month from AI Gateway credits", current.aiGatewayId !== null);
  if (!wanted) return null;
  const id = current.aiGatewayId ?? "finance";
  if (cfFind(["ai-gateway", "gateways", "get", id])) {
    console.log(`  Reusing the gateway ${id}.`);
  } else {
    cfJson([
      "ai-gateway", "gateways", "create", "--id", id, "--authentication", "--collect-logs", "--cache-ttl", "0", "--cache-invalidate-on-update", "false",
      "--rate-limiting-interval", "0", "--rate-limiting-limit", "0",
      "--workers-ai-billing-mode", "unified", "--log-management", "10000", "--log-management-strategy", "DELETE_OLDEST",
    ]);
    console.log(`  Created the gateway ${id}, paid from its own credits (unified billing).`);
    todo.push(
      `AI Gateway → Credits Available → Top-up credits: a few dollars cover months (a card is required).`,
      `AI Gateway → ${id} → Policies → Add policy: Everyone, Allow until capped, a daily cap such as $1.`,
    );
  }
  return id;
}

async function alerts(ownerEmail: string): Promise<Deployment["alerts"]> {
  step("Alert emails (Email Sending)");
  const wanted = await confirm("Email you when a sync fails or a bank consent is ending? Needs a domain on Cloudflare", current.alerts !== null);
  if (!wanted) return null;
  const was = current.alerts;
  const to = await askUntil("Send alerts to", isEmail, was && isSet(was.to, PLACEHOLDERS.alertsTo) ? was.to : ownerEmail);
  const from = await askUntil("Send them from (an address on your domain on Cloudflare)", isEmail, was && isSet(was.from, PLACEHOLDERS.alertsFrom) ? was.from : "");
  const domain = from.split("@")[1]!;

  type Address = { email: string; verified?: string | null };
  const addresses = cfJson<Address[]>(["email-routing", "addresses", "list"]);
  const address = addresses.find(({ email }) => email.toLowerCase() === to.toLowerCase());
  if (!address) {
    cfJson(["email-routing", "addresses", "create", "--email", to]);
    console.log(`  Added ${to} as a destination: confirm it from the email Cloudflare just sent.`);
    todo.push(`Confirm ${to} from Cloudflare's verification email, or alerts cannot reach it.`);
  } else if (!address.verified) {
    todo.push(`Confirm ${to} from Cloudflare's verification email (Email Routing → Destination Addresses can resend it).`);
  }
  if (!was || was.from !== from) {
    await pause([
      `Onboard ${domain} for sending, if it isn't already:`,
      "Dashboard → Compute → Email Service → Email Sending → Onboard Domain.",
      "A domain that receives mail elsewhere is refused; a subdomain such as finance.example.com avoids that.",
    ]);
  }
  return { to, from };
}

interface WorkerInfo {
  id: string;
  subdomain?: { enabled?: boolean; url?: string };
}

/** Deploys the Worker once if it doesn't exist yet, so it has an id for Access and a workers.dev URL. */
function firstDeploy(name: string, ownerEmails: string): WorkerInfo {
  const existing = cfFind<WorkerInfo>(["workers", "get", name]);
  if (existing) return existing;
  step("First deploy");
  console.log("  Until Access protects it, the Worker refuses every request.");
  withPrivateFile(JSON.stringify({ ACCESS_OWNER_EMAILS: ownerEmails, ACCESS_AUD: ACCESS_AUD_PENDING }), deploy);
  return cfJson<WorkerInfo>(["workers", "get", name]);
}

async function access(name: string, workerId: string, ownerEmails: string): Promise<{ aud: string; teamDomain: string }> {
  step("Cloudflare Access");
  // Without Zero Trust, Cloudflare answers 403 access.api.error.not_enabled.
  const teamDomainOf = (): string | undefined => {
    const result = cf(["zero-trust", "organization", "get"]);
    if (result.ok) return (result.json as { auth_domain?: string }).auth_domain;
    if (result.stderr.includes("not_enabled")) return undefined;
    throw new Error(`cf zero-trust organization get failed:\n${result.stderr.trim()}`);
  };
  let teamDomain = teamDomainOf();
  while (!teamDomain) {
    await pause([
      "Zero Trust is not set up on this account yet.",
      "Dashboard → Zero Trust: pick a team name and the Free plan (it asks for payment details).",
    ]);
    teamDomain = teamDomainOf();
  }

  type Application = { id: string; aud: string; destinations?: Array<{ type?: string; worker_id?: string }> };
  const applications = cfJson<Application[]>(["zero-trust", "access", "applications", "list"]);
  let application = workerApplication(applications, workerId);
  if (application) {
    console.log("  Access already protects the Worker; its settings are left as they are.");
  } else {
    const body = accessApplication({ name, workerId, ownerEmails: ownerEmails.split(","), redirectUris: DEFAULT_REDIRECT_URIS });
    application = withPrivateFile(JSON.stringify(body), (path) => cfJson<Application>(["zero-trust", "access", "applications", "create", "--body", `@${path}`]));
    console.log("  Protected the Worker with Access, with Managed OAuth for MCP clients and the iOS app.");
    console.log(dim(`  Allowed redirect URIs: ${DEFAULT_REDIRECT_URIS.join(", ")}, and any localhost client.`));
  }
  return { aud: application.aud, teamDomain };
}

async function providers(worker: string, url: string, secretNames: Set<string>): Promise<Record<string, string>> {
  const secrets: Record<string, string> = {};

  step("EU banks (Enable Banking)");
  if (secretNames.has("ENABLE_BANKING_APPLICATION_ID")) {
    console.log("  Already set up.");
  } else if (await confirm("Connect EU banks through Enable Banking?", true)) {
    if (!existsSync(KEY_FILE)) {
      const openssl = spawnSync("openssl", [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", KEY_FILE, "-out", CERT_FILE, "-days", "3650", "-subj", `/CN=${worker}`,
      ], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
      if (openssl.status !== 0) throw new Error(`openssl could not make the key:\n${openssl.stderr}`);
    }
    await pause([
      "In the Enable Banking Control Panel (enablebanking.com), register a production application:",
      `- upload ${CERT_FILE} as its certificate, instead of letting the browser make a key;`,
      `- redirect URL: ${url}/callback;`,
      "- link every account it may read, by logging in to each bank from the Control Panel. A new application",
      "  is restricted to the accounts linked there. Linking only whitelists them: you log in to each bank once",
      "  more on the Worker's /setup page at the end, which gives the Worker its own consent to read them.",
    ]);
    secrets.ENABLE_BANKING_APPLICATION_ID = await askUntil("The application's ID", isUuid);
    secrets.ENABLE_BANKING_PRIVATE_KEY_PEM = pkcs8(readFileSync(KEY_FILE, "utf8"));
    todo.push(`The Worker now holds the Enable Banking key: delete ${KEY_FILE} unless you want your own copy, kept out of the repository.`);
  }

  step("UK banks (TrueLayer)");
  if (secretNames.has("TRUELAYER_CLIENT_ID")) {
    console.log("  Already set up.");
  } else if (await confirm("Connect UK banks through TrueLayer?", false)) {
    await pause([
      "In TrueLayer Console (console.truelayer.com), create an app, switch it to Live, and register:",
      `  ${url}/callback/truelayer`,
    ]);
    secrets.TRUELAYER_CLIENT_ID = await askUntil("Client ID", (value) => value !== "");
    secrets.TRUELAYER_CLIENT_SECRET = await askHidden("Client secret (not shown)");
    if (secrets.TRUELAYER_CLIENT_SECRET === "") throw new Error("No client secret given.");
  }

  // Seals stored TrueLayer tokens. Set once and never rotated here: that would orphan them.
  if (!secretNames.has("TOKEN_ENCRYPTION_KEY")) secrets.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  return secrets;
}

function iosApp(url: string, teamDomain: string) {
  const host = new URL(url).host;
  let source = readFileSync(SWIFT_FILE, "utf8");
  source = withSwiftConstant(source, "workerHost", host);
  source = withSwiftConstant(source, "accessTeamDomain", teamDomain);
  writeFileSync(SWIFT_FILE, source);
}

// ---------------------------------------------------------------- main

async function main() {
  if (!process.stdin.isTTY) throw new Error("Run setup in a terminal: it asks questions and stops for steps in the browser.");
  console.log(bold("Personal finance MCP: setup"));
  console.log("Creates what the Worker needs in your Cloudflare account and deploys it. Run it again any time: it reuses what exists.");

  const { email, accounts } = await signIn();
  const account = await chooseAccount(accounts);
  env.CLOUDFLARE_ACCOUNT_ID = account.id;
  await checkPlan();

  step("Worker");
  const workerName = await askUntil("Worker name (lower case, digits, dashes)", isWorkerName, current.workerName);
  const ownerEmails = (await askUntil(
    "Email(s) you will sign in to Access with, comma-separated",
    (value) => value.split(",").every((item) => isEmail(item.trim())),
    email ?? "",
  )).split(",").map((item) => item.trim().toLowerCase()).join(",");

  const deployment: Deployment = {
    accountId: account.id,
    workerName,
    url: current.url,
    databaseId: await database(workerName),
    secretsStoreId: await storeKey(),
    storeKeySecretName: current.storeKeySecretName,
    aiGatewayId: await aiGateway(),
    alerts: await alerts(ownerEmails.split(",")[0]!),
  };
  writeDeployment(deployment);

  const worker = firstDeploy(workerName, ownerEmails);
  if (!worker.subdomain?.enabled || !worker.subdomain.url) {
    throw new Error("The Worker has no workers.dev URL. Dashboard → the Worker → Settings → Domains & Routes: enable workers.dev, then run setup again.");
  }
  deployment.url = workerUrl(worker.subdomain.url);
  writeDeployment(deployment);

  const { aud, teamDomain } = await access(workerName, worker.id, ownerEmails);
  const secretNames = new Set(cfJson<Array<{ name: string }>>(["workers", "secrets", "list", "--worker", workerName]).map(({ name }) => name));
  const secrets = { ACCESS_AUD: aud, ACCESS_OWNER_EMAILS: ownerEmails, ...await providers(workerName, deployment.url, secretNames) };

  step("Secrets");
  for (const [name, value] of Object.entries(secrets)) {
    setWorkerSecret(workerName, name, value);
    console.log(`  ${name}`);
  }

  step("iOS app");
  if (await confirm("Fill in ios/Finance/Core/Deployment.swift for this Worker?", true)) {
    iosApp(deployment.url, teamDomain);
    console.log("  Done. Pick your team and bundle identifier in Xcode (README.md, step 8).");
  }

  step("Deploy");
  deploy();

  console.log(`\n${bold("Done.")} deployment.ts now describes this deployment.`);
  const next = [
    ...todo,
    `Open ${deployment.url}/setup, sign in, connect each bank (Enable Banking: the same accounts you linked in its Control Panel), then press Sync now.`,
    `Add ${deployment.url}/mcp to your MCP client as a remote server.`,
  ];
  next.forEach((item, index) => console.log(`  ${index + 1}. ${item}`));
}

main().catch((error: unknown) => {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
