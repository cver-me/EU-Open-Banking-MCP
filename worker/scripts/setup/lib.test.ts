// Run with `bun test scripts` (part of `bun run check`).
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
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
} from "./lib.ts";
import type { Deployment } from "../../deployment.ts";

const deploymentSource = readFileSync(new URL("../../deployment.ts", import.meta.url), "utf8");
const swiftSource = readFileSync(new URL("../../../ios/Finance/Core/Deployment.swift", import.meta.url), "utf8");

const filled: Deployment = {
  accountId: "0123456789abcdef0123456789abcdef",
  workerName: "money",
  url: "https://money.example.workers.dev",
  databaseId: "11111111-2222-4333-8444-555555555555",
  secretsStoreId: "fedcba9876543210fedcba9876543210",
  storeKeySecretName: "finance-store-encryption-key",
  alerts: { to: "owner@example.org", from: "alerts@finance.example.org" },
  aiGatewayId: "money",
};

/** What deployment.ts's object would evaluate to, read back from the rewritten text. */
function evaluate(source: string): Deployment {
  const object = source.slice(source.indexOf("export const deployment: Deployment = ") + "export const deployment: Deployment = ".length, source.lastIndexOf(";"));
  return new Function(`return (${object});`)() as Deployment;
}

describe("deployment.ts", () => {
  test("ships with the placeholders setup looks for", () => {
    const shipped = evaluate(deploymentSource);
    assert.equal(shipped.accountId, PLACEHOLDERS.accountId);
    assert.equal(shipped.url, PLACEHOLDERS.url);
    assert.equal(shipped.databaseId, PLACEHOLDERS.databaseId);
    assert.equal(shipped.secretsStoreId, PLACEHOLDERS.secretsStoreId);
    assert.deepEqual(shipped.alerts, { to: PLACEHOLDERS.alertsTo, from: PLACEHOLDERS.alertsFrom });
  });

  test("takes every value and keeps the comments and interface", () => {
    const written = withDeployment(deploymentSource, filled);
    assert.deepEqual(evaluate(written), filled);
    assert.ok(written.startsWith(deploymentSource.slice(0, deploymentSource.indexOf("export const deployment"))));
  });

  test("writes alerts and categories off as null", () => {
    const written = withDeployment(deploymentSource, { ...filled, alerts: null, aiGatewayId: null });
    assert.deepEqual(evaluate(written), { ...filled, alerts: null, aiGatewayId: null });
  });

  test("is the same after a second run", () => {
    const once = withDeployment(deploymentSource, filled);
    assert.equal(withDeployment(once, filled), once);
  });

  test("refuses a file of another shape instead of guessing", () => {
    assert.throws(() => withDeployment("export const other = {};", filled), /by hand/);
  });
});

describe("Deployment.swift", () => {
  test("ships with the placeholders setup looks for", () => {
    assert.ok(swiftSource.includes(`static let workerHost = "${PLACEHOLDERS.workerHost}"`));
    assert.ok(swiftSource.includes(`static let accessTeamDomain = "${PLACEHOLDERS.accessTeamDomain}"`));
  });

  test("sets one constant and leaves the rest", () => {
    const written = withSwiftConstant(swiftSource, "workerHost", "money.example.workers.dev");
    assert.ok(written.includes('static let workerHost = "money.example.workers.dev"'));
    assert.ok(written.includes(`static let accessTeamDomain = "${PLACEHOLDERS.accessTeamDomain}"`));
    assert.throws(() => withSwiftConstant(swiftSource, "missing", "x"), /by hand/);
  });
});

describe("the Access application", () => {
  const application = accessApplication({ name: "money", workerId: "w1", ownerEmails: ["a@example.org", "b@example.org"], redirectUris: DEFAULT_REDIRECT_URIS });

  test("protects the Worker itself and lets only the owners in", () => {
    assert.deepEqual(application.destinations, [{ type: "worker", worker_id: "w1" }]);
    assert.deepEqual(application.policies[0]?.include, [{ email: { email: "a@example.org" } }, { email: { email: "b@example.org" } }]);
  });

  test("has Managed OAuth for the clients and the app, without the binding cookie", () => {
    assert.equal(application.oauth_configuration.enabled, true);
    assert.equal(application.oauth_configuration.dynamic_client_registration.enabled, true);
    assert.ok(application.oauth_configuration.dynamic_client_registration.allowed_uris.includes("personalfinance://oauth/callback"));
    assert.equal(application.oauth_configuration.dynamic_client_registration.allow_any_on_localhost, true);
    assert.equal(application.enable_binding_cookie, false);
  });

  test("is found among the account's applications by its Worker", () => {
    const applications = [
      { id: "a", destinations: [{ type: "public", uri: "example.org" }] },
      { id: "b", destinations: [{ type: "worker", worker_id: "other" }] },
      { id: "c", aud: "tag", destinations: [{ type: "worker", worker_id: "w1" }] },
    ];
    assert.equal(workerApplication(applications, "w1")?.aud, "tag");
    assert.equal(workerApplication(applications, "none"), undefined);
  });
});

describe("helpers", () => {
  test("the Worker's URL is its origin", () => {
    assert.equal(workerUrl("https://money.example.workers.dev/"), "https://money.example.workers.dev");
    assert.throws(() => workerUrl("http://money.example.workers.dev"));
  });

  test("an RSA key is turned into PKCS#8", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsa = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    assert.ok(rsa.startsWith("-----BEGIN RSA PRIVATE KEY-----"));
    assert.ok(pkcs8(rsa).startsWith("-----BEGIN PRIVATE KEY-----"));
  });

  test("input checks", () => {
    assert.equal(isSet(PLACEHOLDERS.accountId, PLACEHOLDERS.accountId), false);
    assert.equal(isSet("abc", PLACEHOLDERS.accountId), true);
    assert.equal(isUuid("11111111-2222-4333-8444-555555555555"), true);
    assert.equal(isUuid("not-a-uuid"), false);
    assert.equal(isEmail("a@b.co"), true);
    assert.equal(isEmail("a@b"), false);
    assert.equal(isWorkerName("finance"), true);
    assert.equal(isWorkerName("Finance_1"), false);
    assert.notEqual(ACCESS_AUD_PENDING, "");
  });
});
