/**
 * Solana transaction parsing and checks for x402 payments
 *
 * A Solana x402 payment carries a transaction the payer has already signed: a
 * USDC TransferChecked from the payer's token account to the payee's. This
 * module reads that transaction without an SDK, checks every required
 * signature, and pulls out the one transfer it makes, so the facilitator can
 * see who pays whom and how much before anything is sent to the chain.
 */

import { createPublicKey, verify as verifySignature } from "node:crypto";

/** SPL Token program, which USDC on Solana uses */
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/** Compute budget program: priority fee and compute limit instructions */
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";

/** USDC mint on Solana mainnet */
export const USDC_SOLANA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** USDC has 6 decimals on Solana, as on Base */
export const USDC_DECIMALS = 6;

/** SPL Token TransferChecked instruction tag */
const TRANSFER_CHECKED = 12;

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** DER prefix that turns a raw 32-byte ed25519 key into an SPKI key */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Encode bytes as base58, the way Solana writes keys and signatures */
export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;

  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);

  let out = "";
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }

  return "1".repeat(zeros) + out;
}

/** Decode a base58 string, throwing on any character outside the alphabet */
export function base58Decode(text: string): Uint8Array {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;

  let value = 0n;
  for (const char of text) {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) throw new Error(`invalid base58 character: ${char}`);
    value = value * 58n + BigInt(digit);
  }

  const body: number[] = [];
  while (value > 0n) {
    body.unshift(Number(value % 256n));
    value /= 256n;
  }

  return Uint8Array.from([...new Array(zeros).fill(0), ...body]);
}

/** One instruction, with its accounts resolved to base58 keys */
export interface SolanaInstruction {
  programId: string;
  accounts: string[];
  data: Uint8Array;
}

/** A decoded Solana transaction */
export interface SolanaTransaction {
  /** Signatures in signer order; the first is the transaction id */
  signatures: Uint8Array[];
  /** The exact bytes the signatures cover */
  message: Uint8Array;
  version: "legacy" | 0;
  numRequiredSignatures: number;
  accountKeys: string[];
  recentBlockhash: string;
  instructions: SolanaInstruction[];
}

/** Reads a byte buffer front to back, failing on any overrun */
class Reader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get position(): number {
    return this.offset;
  }

  get done(): boolean {
    return this.offset === this.bytes.length;
  }

  byte(): number {
    if (this.offset >= this.bytes.length) throw new Error("transaction is truncated");
    return this.bytes[this.offset++];
  }

  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw new Error("transaction is truncated");
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  /** Solana's compact-u16: 7 bits a byte, at most 3 bytes */
  compactU16(): number {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const byte = this.byte();
      value |= (byte & 0x7f) << (7 * i);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("compact-u16 length is too long");
  }
}

/**
 * Decode a serialized transaction, legacy or version 0
 *
 * Address lookup tables are refused: their accounts can only be resolved from
 * chain state, so the transfer's accounts could not be checked from the bytes.
 */
export function parseTransaction(bytes: Uint8Array): SolanaTransaction {
  const reader = new Reader(bytes);

  const signatureCount = reader.compactU16();
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < signatureCount; i++) signatures.push(reader.take(64));

  const messageStart = reader.position;

  let version: "legacy" | 0 = "legacy";
  let first = reader.byte();
  if (first & 0x80) {
    const declared = first & 0x7f;
    if (declared !== 0) throw new Error(`unsupported transaction version ${declared}`);
    version = 0;
    first = reader.byte();
  }

  const numRequiredSignatures = first;
  reader.byte(); // read-only signed accounts
  reader.byte(); // read-only unsigned accounts

  const keyCount = reader.compactU16();
  const accountKeys: string[] = [];
  for (let i = 0; i < keyCount; i++) accountKeys.push(base58Encode(reader.take(32)));

  const recentBlockhash = base58Encode(reader.take(32));

  const instructionCount = reader.compactU16();
  const raw: { programIndex: number; accountIndexes: number[]; data: Uint8Array }[] = [];
  for (let i = 0; i < instructionCount; i++) {
    const programIndex = reader.byte();
    const accountCount = reader.compactU16();
    const accountIndexes = Array.from(reader.take(accountCount));
    const dataLength = reader.compactU16();
    raw.push({ programIndex, accountIndexes, data: reader.take(dataLength) });
  }

  if (version === 0) {
    const lookupCount = reader.compactU16();
    if (lookupCount > 0) throw new Error("address lookup tables are not supported");
  }

  if (!reader.done) throw new Error("trailing bytes after the transaction message");

  if (numRequiredSignatures === 0 || signatureCount !== numRequiredSignatures) {
    throw new Error(
      `transaction declares ${numRequiredSignatures} signers but carries ${signatureCount} signatures`,
    );
  }
  if (numRequiredSignatures > accountKeys.length) {
    throw new Error("transaction has more signers than accounts");
  }

  const resolve = (index: number): string => {
    const key = accountKeys[index];
    if (key === undefined) throw new Error(`instruction refers to missing account ${index}`);
    return key;
  };

  const instructions = raw.map((ix) => ({
    programId: resolve(ix.programIndex),
    accounts: ix.accountIndexes.map(resolve),
    data: ix.data,
  }));

  return {
    signatures,
    message: bytes.subarray(messageStart),
    version,
    numRequiredSignatures,
    accountKeys,
    recentBlockhash,
    instructions,
  };
}

/**
 * Decode a base64 transaction, refusing anything that is not strict base64
 *
 * Buffer.from skips characters it does not understand, so the text is checked
 * first rather than trusting whatever it happens to decode to.
 */
export function decodeTransaction(base64: string): SolanaTransaction {
  if (typeof base64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error("transaction is not base64");
  }
  return parseTransaction(new Uint8Array(Buffer.from(base64, "base64")));
}

/** True when the signature is a valid ed25519 signature of the message by the key */
export function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]),
      format: "der",
      type: "spki",
    });
    return verifySignature(null, message, key, signature);
  } catch {
    return false;
  }
}

/** True when every signer has signed the message */
export function hasAllSignatures(tx: SolanaTransaction): boolean {
  for (let i = 0; i < tx.numRequiredSignatures; i++) {
    const signer = base58Decode(tx.accountKeys[i]);
    if (!verifyEd25519(signer, tx.message, tx.signatures[i])) return false;
  }
  return true;
}

/** The transaction id: the first signature, base58 */
export function transactionId(tx: SolanaTransaction): string {
  return base58Encode(tx.signatures[0]);
}

/** The single USDC transfer an x402 payment transaction makes */
export interface TokenTransfer {
  source: string;
  mint: string;
  destination: string;
  authority: string;
  amount: bigint;
  decimals: number;
}

/**
 * Find the one TransferChecked the payment makes
 *
 * Besides it the transaction may only set its compute budget. Anything else
 * could move other funds, or make the transfer depend on state the facilitator
 * did not check, so it is refused.
 */
export function findPaymentTransfer(tx: SolanaTransaction): TokenTransfer {
  let transfer: TokenTransfer | undefined;

  for (const ix of tx.instructions) {
    if (ix.programId === COMPUTE_BUDGET_PROGRAM_ID) continue;

    if (ix.programId !== TOKEN_PROGRAM_ID) {
      throw new Error(`unexpected program in payment transaction: ${ix.programId}`);
    }
    if (ix.data.length !== 10 || ix.data[0] !== TRANSFER_CHECKED) {
      throw new Error("token instruction is not a TransferChecked");
    }
    if (ix.accounts.length !== 4) {
      throw new Error("TransferChecked must be signed by its owner alone");
    }
    if (transfer) {
      throw new Error("payment transaction makes more than one transfer");
    }

    const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
    transfer = {
      source: ix.accounts[0],
      mint: ix.accounts[1],
      destination: ix.accounts[2],
      authority: ix.accounts[3],
      amount: view.getBigUint64(1, true),
      decimals: ix.data[9],
    };
  }

  if (!transfer) throw new Error("payment transaction makes no token transfer");
  return transfer;
}

/** What a payment transaction was checked to do */
export interface CheckedSolanaPayment {
  tx: SolanaTransaction;
  transfer: TokenTransfer;
  txId: string;
}

/** The fields of the x402 authorization that a Solana payment has to match */
export interface SolanaAuthorization {
  from: string;
  value: string;
  nonce: string;
}

/**
 * Check a payment transaction against its x402 authorization, without the chain
 *
 * Throws with a short reason when it does not match. The payee is not checked
 * here: the transfer names a token account, and only the chain says who owns it.
 */
export function checkPaymentTransaction(
  transaction: string,
  authorization: SolanaAuthorization,
  mint: string = USDC_SOLANA_MINT,
): CheckedSolanaPayment {
  let tx: SolanaTransaction;
  let transfer: TokenTransfer;
  try {
    tx = decodeTransaction(transaction);
    transfer = findPaymentTransfer(tx);
  } catch (error) {
    throw new SolanaPaymentError(
      "invalid_solana_transaction",
      error instanceof Error ? error.message : String(error),
    );
  }

  if (!hasAllSignatures(tx)) {
    throw new SolanaPaymentError("invalid_solana_signature");
  }

  const signerIndex = tx.accountKeys.indexOf(transfer.authority);
  if (signerIndex < 0 || signerIndex >= tx.numRequiredSignatures) {
    throw new SolanaPaymentError("transfer_owner_not_signer");
  }
  if (transfer.authority !== authorization.from) {
    throw new SolanaPaymentError("payer_mismatch");
  }
  if (transfer.mint !== mint || transfer.decimals !== USDC_DECIMALS) {
    throw new SolanaPaymentError("unsupported_asset");
  }
  if (!/^\d+$/.test(authorization.value) || transfer.amount !== BigInt(authorization.value)) {
    throw new SolanaPaymentError("amount_mismatch");
  }

  const txId = transactionId(tx);
  if (authorization.nonce !== txId) {
    // The transaction id is what the chain deduplicates on, so it is the only
    // nonce that keeps the replay guard and the chain in agreement.
    throw new SolanaPaymentError("nonce_mismatch");
  }

  return { tx, transfer, txId };
}

/** A payment that fails a check, with the reason x402 reports */
export class SolanaPaymentError extends Error {
  constructor(
    readonly reason: string,
    detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "SolanaPaymentError";
  }
}

/** An error the RPC node returned, as opposed to a failure to reach it */
export class SolanaRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "SolanaRpcError";
  }
}

/** The Solana JSON-RPC calls Hydra makes */
export interface SolanaRpcLike {
  call<T>(method: string, params: unknown[]): Promise<T>;
}

/** Minimal Solana JSON-RPC client over fetch */
export class SolanaRpc implements SolanaRpcLike {
  private id = 0;

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 15_000,
  ) {}

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`solana rpc http ${response.status}`);
      }

      const body = (await response.json()) as {
        result?: T;
        error?: { code?: number; message?: string };
      };

      if (body.error) {
        throw new SolanaRpcError(body.error.code ?? 0, body.error.message ?? "rpc_error");
      }

      return body.result as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** getSignatureStatuses entry */
export interface SignatureStatus {
  slot: number;
  err: unknown;
  confirmationStatus?: "processed" | "confirmed" | "finalized" | null;
}

/** Look up one signature's status; null when the cluster has not seen it */
export async function getSignatureStatus(
  rpc: SolanaRpcLike,
  txId: string,
  searchHistory = false,
): Promise<SignatureStatus | null> {
  const result = await rpc.call<{ value: (SignatureStatus | null)[] }>("getSignatureStatuses", [
    [txId],
    { searchTransactionHistory: searchHistory },
  ]);
  return result?.value?.[0] ?? null;
}

/**
 * Check on chain that the transfer's destination is the payee's USDC account
 *
 * The transaction names a token account, not a wallet, so the payee can only
 * be confirmed by reading who owns that account.
 */
export async function checkDestination(
  rpc: SolanaRpcLike,
  destination: string,
  payTo: string,
  mint: string = USDC_SOLANA_MINT,
): Promise<void> {
  const result = await rpc.call<{
    value: {
      owner?: string;
      data?: { parsed?: { type?: string; info?: { owner?: string; mint?: string } } };
    } | null;
  }>("getAccountInfo", [destination, { encoding: "jsonParsed", commitment: "confirmed" }]);

  const account = result?.value;
  if (!account) throw new SolanaPaymentError("destination_account_missing");

  const info = account.data?.parsed?.info;
  if (account.owner !== TOKEN_PROGRAM_ID || account.data?.parsed?.type !== "account" || !info) {
    throw new SolanaPaymentError("destination_not_token_account");
  }
  if (info.mint !== mint) throw new SolanaPaymentError("unsupported_asset");
  if (info.owner !== payTo) throw new SolanaPaymentError("recipient_mismatch");
}

/**
 * Simulate the transaction with its own signatures and blockhash
 *
 * This is what catches an empty balance, a closed account or an expired
 * blockhash before the payment is accepted.
 */
export async function simulatePayment(rpc: SolanaRpcLike, transaction: string): Promise<void> {
  const result = await rpc.call<{ value: { err: unknown; logs?: string[] | null } }>(
    "simulateTransaction",
    [
      transaction,
      { encoding: "base64", sigVerify: true, replaceRecentBlockhash: false, commitment: "confirmed" },
    ],
  );

  const err = result?.value?.err;
  if (err !== null && err !== undefined) {
    throw new SolanaPaymentError("simulation_failed", JSON.stringify(err));
  }
}
