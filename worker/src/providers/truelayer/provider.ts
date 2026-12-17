import type { ProviderModule } from "../types";
import { TrueLayerClient } from "./client";
import { TRUELAYER_SECRETS, trueLayerConfigFromEnv } from "./config";
import { StoredTrueLayerConnectionStore } from "./connection-store";
import { TrueLayerSetup } from "./setup";

/** UK bank accounts through TrueLayer. Stores encrypted token records in D1 (connection_records). Account IDs: tl-a-* / tl-c-*. */
export const trueLayerModule: ProviderModule = {
  key: "truelayer",
  label: "UK banks (TrueLayer)",
  secrets: TRUELAYER_SECRETS,
  fromEnv(env, shared) {
    const config = trueLayerConfigFromEnv(env);
    if (config === undefined) return undefined;
    // Refresh tokens are long-lived credentials; never store them unencrypted.
    if (shared.tokenCipher === undefined) {
      throw new Error("TrueLayer needs TOKEN_ENCRYPTION_KEY to store refresh tokens.");
    }
    const store = new StoredTrueLayerConnectionStore(shared.records, shared.tokenCipher);
    return {
      name: this.key,
      label: this.label,
      countries: ["GB"],
      ownsAccountId: (accountId) => accountId.startsWith("tl-"),
      reader: (psu) => new TrueLayerClient(config, store, psu),
      setup: new TrueLayerSetup(config, new TrueLayerClient(config, store), shared.flows),
    };
  },
};
