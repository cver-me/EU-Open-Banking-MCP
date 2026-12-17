// Encryption for the stored copy of bank data. One 32-byte secret (in Cloudflare Secrets
// Store) yields independent subkeys through HKDF: an AES-256-GCM key that seals each
// row, an HMAC-SHA-256 key that turns bank references into opaque row keys, and the key
// that signs the MCP server's multi-round-trip requestState (requestStateKey). Sealed
// values carry associated data naming their row, so a ciphertext cannot be moved to
// another row or table without failing to open.
import { base64UrlDecode, base64UrlEncode, decodeEncryptionKey } from "../lib/crypto";

const VERSION = "s1";
const IV_BYTES = 12;
const SEAL_INFO = "finance-store/seal/v1";
const ROW_KEY_INFO = "finance-store/row-key/v1";
const REQUEST_STATE_INFO = "finance-mcp/request-state/v1";

export class StoreCrypto {
  private readonly keys: Promise<{ seal: CryptoKey; rowKey: CryptoKey }>;
  private readonly master: Promise<CryptoKey>;
  private requestState?: Promise<Uint8Array<ArrayBuffer>>;

  /** `base64Key` must decode to exactly 32 bytes (`openssl rand -base64 32`). */
  constructor(base64Key: string) {
    const raw = decodeStoreKey(base64Key);
    this.master = crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey", "deriveBits"]);
    this.keys = deriveKeys(this.master);
  }

  /**
   * 32 bytes for the SDK's requestState HMAC codec (createRequestStateCodec takes raw key
   * bytes): derived like the other subkeys, under its own label, so it opens nothing stored.
   */
  requestStateKey(): Promise<Uint8Array<ArrayBuffer>> {
    this.requestState ??= this.master.then(async (master) =>
      new Uint8Array(await crypto.subtle.deriveBits(hkdf(REQUEST_STATE_INFO), master, 256)));
    return this.requestState;
  }

  async seal(plaintext: string, associatedData: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encode(associatedData) },
      (await this.keys).seal,
      encode(plaintext),
    );
    return `${VERSION}.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
  }

  async open(sealed: string, associatedData: string): Promise<string> {
    const [version, ivPart, ciphertextPart, ...rest] = sealed.split(".");
    if (version !== VERSION || ivPart === undefined || ciphertextPart === undefined || rest.length > 0) {
      throw new Error("Unsupported sealed value.");
    }
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlDecode(ivPart), additionalData: encode(associatedData) },
      (await this.keys).seal,
      base64UrlDecode(ciphertextPart),
    );
    return new TextDecoder().decode(plaintext);
  }

  /** A deterministic, opaque key for `material`: equal inputs give equal keys. */
  async rowKey(material: string): Promise<string> {
    const mac = await crypto.subtle.sign("HMAC", (await this.keys).rowKey, encode(material));
    return base64UrlEncode(new Uint8Array(mac));
  }
}

function decodeStoreKey(base64Key: string): Uint8Array<ArrayBuffer> {
  try {
    return decodeEncryptionKey(base64Key);
  } catch {
    // decodeEncryptionKey names TOKEN_ENCRYPTION_KEY; say which secret is wrong here.
    throw new Error("STORE_ENCRYPTION_KEY must be base64 that decodes to exactly 32 bytes.");
  }
}

function hkdf(info: string): SubtleCryptoDeriveKeyAlgorithm {
  return { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encode(info) };
}

async function deriveKeys(masterKey: Promise<CryptoKey>): Promise<{ seal: CryptoKey; rowKey: CryptoKey }> {
  const master = await masterKey;
  const [seal, rowKey] = await Promise.all([
    crypto.subtle.deriveKey(hkdf(SEAL_INFO), master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    crypto.subtle.deriveKey(hkdf(ROW_KEY_INFO), master, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]),
  ]);
  return { seal, rowKey };
}

function encode(value: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(value));
}
