/**
 * Build real, signed Solana payment transactions for tests
 */

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  USDC_SOLANA_MINT,
  base58Decode,
  base58Encode,
  type SolanaRpcLike,
} from "../../facilitator/solana-tx.js";

export interface TestKeypair {
  address: string;
  bytes: Uint8Array;
  privateKey: KeyObject;
}

export function keypair(): TestKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  const bytes = new Uint8Array(Buffer.from(jwk.x, "base64url"));
  return { address: base58Encode(bytes), bytes, privateKey };
}

function compact(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const low = n & 0x7f;
    n >>= 7;
    if (n) {
      out.push(low | 0x80);
    } else {
      out.push(low);
      return out;
    }
  }
}

function u64(value: bigint): number[] {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(value);
  return [...buf];
}

export interface PaymentTxOptions {
  payer: TestKeypair;
  destination: string;
  amount: bigint;
  mint?: string;
  decimals?: number;
  /** Add a compute budget instruction */
  computeBudget?: boolean;
  /** Add an instruction for some other program */
  extraProgram?: string;
  /** Add a second TransferChecked */
  doubleTransfer?: boolean;
  /** Sign with this key instead of the payer's */
  signWith?: TestKeypair;
  /** Change the amount after signing */
  tamperAmount?: bigint;
  /** Versioned (v0) message */
  v0?: boolean;
}

export interface BuiltTx {
  base64: string;
  txId: string;
  source: string;
}

/** Build and sign a USDC TransferChecked payment */
export function buildPaymentTx(opts: PaymentTxOptions): BuiltTx {
  const source = keypair().address;
  const mint = opts.mint ?? USDC_SOLANA_MINT;
  const keys = [
    opts.payer.address,
    source,
    opts.destination,
    mint,
    TOKEN_PROGRAM_ID,
    COMPUTE_BUDGET_PROGRAM_ID,
  ];
  if (opts.extraProgram) keys.push(opts.extraProgram);

  const transfer = (amount: bigint) => [
    4,
    ...compact(4),
    1,
    3,
    2,
    0,
    ...compact(10),
    12,
    ...u64(amount),
    opts.decimals ?? 6,
  ];

  const instructions: number[][] = [];
  if (opts.computeBudget) instructions.push([5, ...compact(0), ...compact(5), 2, 0x40, 0x0d, 0x03, 0x00]);
  instructions.push(transfer(opts.amount));
  if (opts.doubleTransfer) instructions.push(transfer(opts.amount));
  if (opts.extraProgram) instructions.push([6, ...compact(1), 0, ...compact(1), 9]);

  const build = (amount: bigint) => {
    const ixs = [...instructions];
    ixs[opts.computeBudget ? 1 : 0] = transfer(amount);
    const body = [
      1,
      0,
      keys.length - 2,
      ...compact(keys.length),
      ...keys.flatMap((k) => [...base58Decode(k)]),
      ...new Array(32).fill(7),
      ...compact(ixs.length),
      ...ixs.flat(),
    ];
    if (opts.v0) return Uint8Array.from([0x80, ...body, ...compact(0)]);
    return Uint8Array.from(body);
  };

  const message = build(opts.amount);
  const signer = opts.signWith ?? opts.payer;
  const signature = new Uint8Array(sign(null, message, signer.privateKey));

  const sent = opts.tamperAmount !== undefined ? build(opts.tamperAmount) : message;
  const tx = Uint8Array.from([...compact(1), ...signature, ...sent]);

  return { base64: Buffer.from(tx).toString("base64"), txId: base58Encode(signature), source };
}

/** A fake RPC node answering from a handler per method */
export class FakeRpc implements SolanaRpcLike {
  readonly calls: { method: string; params: unknown[] }[] = [];

  constructor(
    private readonly handlers: Record<string, (params: unknown[]) => unknown>,
  ) {}

  async call<T>(method: string, params: unknown[]): Promise<T> {
    this.calls.push({ method, params });
    const handler = this.handlers[method];
    if (!handler) throw new Error(`unexpected rpc call: ${method}`);
    return (await handler(params)) as T;
  }
}

/** getAccountInfo answer for a USDC token account */
export function tokenAccount(owner: string, mint: string = USDC_SOLANA_MINT) {
  return {
    value: {
      owner: TOKEN_PROGRAM_ID,
      data: { parsed: { type: "account", info: { owner, mint } } },
    },
  };
}
