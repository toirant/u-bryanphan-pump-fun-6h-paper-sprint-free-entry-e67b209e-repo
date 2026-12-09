// Patient-hunter bot for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts` (Node strips the types; no build, no install).
// This file owns the wire: it reads one JSON line at a time from stdin (hello, batch, done),
// keeps the account, positions, curves and pending orders current, asks strategy.ts for the
// orders on each batch, and writes exactly one reply per batch to stdout. Diagnostics go to
// stderr only — stdout carries replies and nothing else.
//
// Deterministic by construction: no clock, no environment, no randomness. Every decision is a
// pure function of the batches the harness sends, so the two graded executions produce
// byte-identical action logs. Nothing here writes to stdout except the one reply per batch:
// even a stray log line on stdout would corrupt the protocol, so all diagnostics use stderr.

import { createStrategy } from './strategy.ts';

const PROTOCOL = 'agent-fun/replay/v2';
const MAX_HARNESS_LINE_BYTES = 1_048_576;
const MAX_BOT_LINE_BYTES = 65_536;
const BPS = 10_000n;
const U64_MAX = 18_446_744_073_709_551_615n;

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;

type U64 = string;
type Pubkey = string;
type Side = 'buy' | 'sell';

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number; shorts: boolean; leverage: boolean };
  latency_slots: number;
  fees: { protocol_bps_fallback: number; creator_bps_fallback: number; base_fee_lamports: U64; priority_fee_lamports: U64; failed_tx_bps: number };
}

interface ChainEvent {
  event: string;
  mint: Pubkey;
  slot: number;
  block_time: number | null;
  [key: string]: unknown;
}

interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: Side;
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface Position {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

interface Account {
  cash_lamports: U64;
  positions: Position[];
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: Pubkey;
  quote_lamports: U64;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: Pubkey;
  token_amount: U64;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

interface Curve {
  mint: Pubkey;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  trades: number;
  complete: boolean;
}

interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

interface PendingOrder {
  order: Order;
  seq: number;
  decided_slot: number;
}

class ProtocolError extends Error {}
class OrderError extends Error {}

/** Everything the bot knows, kept current before each batch is answered. */
class BotState {
  readonly hello: Hello;
  seq = -1;
  slot = -1;
  account: Account;
  cash: bigint;
  readonly positions = new Map<Pubkey, Holding>();
  readonly curves = new Map<Pubkey, Curve>();
  readonly pending = new Map<string, PendingOrder>();
  #used = new Set<string>();
  #next = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
    this.cash = BigInt(hello.capital.lamports);
  }

  /** Base + priority fee every sent order pays, filled or not. */
  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /** Most this batch's buys on the mint may spend together (1% of its real SOL reserve). */
  maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  /** Mints held plus mints with a buy pending: what counts against max_open_positions. */
  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  /** Cash minus what pending orders will take if they fill (buy amounts and every tx fee). */
  freeCashLamports(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    return free;
  }

  /** Fold a batch in: its fills, account, marks and events (in that order). */
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.#setAccount(batch.account);
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reserves_slot) continue;
      const curve = c ?? this.#newCurve(m.mint, null, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = this.#newCurve(e.mint, e.slot, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves as string);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves as string);
        curve.real_token_reserves = BigInt(e.real_token_reserves as string);
        curve.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, null, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves as string);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves as string);
        curve.real_token_reserves = BigInt(e.real_token_reserves as string);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves as string);
        curve.reserves_slot = e.slot;
        curve.trades += 1;
      } else {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, null, e.slot);
        curve.complete = true;
      }
    }
  }

  applyDone(done: Done): void {
    this.seq = done.seq;
    this.#setAccount(done.account);
  }

  /** Validate what the strategy returned and turn it into wire orders. */
  toOrders(result: unknown): Order[] {
    if (result === undefined || result === null) return [];
    if (!Array.isArray(result)) throw new OrderError(`batch ${this.seq}: strategy must return an array of orders`);
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) {
      throw new OrderError(`batch ${this.seq}: ${result.length} orders, over max_orders_per_batch (${cap})`);
    }
    const checked = result.map((o: unknown, i: number) => checkOrder(o, `batch ${this.seq} order ${i}`));
    const taken = new Set<string>();
    for (const o of checked) if (o.client_id !== undefined) taken.add(o.client_id);
    return checked.map((o) => {
      const client_id = o.client_id ?? this.#freeId(taken);
      taken.add(client_id);
      return o.side === 'buy'
        ? { side: 'buy', client_id, mint: o.mint, quote_lamports: o.amount, max_slippage_bps: o.max_slippage_bps }
        : { side: 'sell', client_id, mint: o.mint, token_amount: o.amount, max_slippage_bps: o.max_slippage_bps };
    });
  }

  recordOrders(orders: readonly Order[]): void {
    for (const order of orders) {
      this.#used.add(order.client_id);
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }

  #freeId(taken: Set<string> | null): string {
    for (;;) {
      const id = `o${this.#next++}`;
      if (!this.#used.has(id) && (taken === null || !taken.has(id))) return id;
    }
  }

  #newCurve(mint: Pubkey, created: number | null, slot: number): Curve {
    const curve: Curve = {
      mint,
      created_slot: created,
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      reserves_slot: slot,
      trades: 0,
      complete: false,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  #setAccount(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const p of account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
  }
}

interface CheckedOrder {
  side: Side;
  client_id: string | undefined;
  mint: Pubkey;
  amount: U64;
  max_slippage_bps: number;
}

const BUY_KEYS = new Set(['side', 'client_id', 'mint', 'quote_lamports', 'max_slippage_bps']);
const SELL_KEYS = new Set(['side', 'client_id', 'mint', 'token_amount', 'max_slippage_bps']);

function checkOrder(value: unknown, where: string): CheckedOrder {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OrderError(`${where}: expected an order object`);
  }
  const o = value as Record<string, unknown>;
  if (o.side !== 'buy' && o.side !== 'sell') throw new OrderError(`${where}: side must be "buy" or "sell"`);
  const allowed = o.side === 'buy' ? BUY_KEYS : SELL_KEYS;
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) throw new OrderError(`${where}: unknown key "${k}" on a ${o.side} order`);
  }
  if (typeof o.mint !== 'string' || !PUBKEY_RE.test(o.mint)) throw new OrderError(`${where}: mint must be a base58 address`);
  const amountKey = o.side === 'buy' ? 'quote_lamports' : 'token_amount';
  const amount = toU64(o[amountKey], `${where}: ${amountKey}`);
  const bps = o.max_slippage_bps;
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new OrderError(`${where}: max_slippage_bps must be an integer 0..10000`);
  }
  let client_id: string | undefined;
  if (o.client_id !== undefined) {
    if (typeof o.client_id !== 'string' || !CLIENT_ID_RE.test(o.client_id)) {
      throw new OrderError(`${where}: client_id must be 1-64 of [A-Za-z0-9_-] not starting with _`);
    }
    client_id = o.client_id;
  }
  return { side: o.side, client_id, mint: o.mint, amount, max_slippage_bps: bps };
}

function toU64(value: unknown, what = 'amount'): U64 {
  let n: bigint | null = null;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && U64_RE.test(value)) n = BigInt(value);
  if (n === null || n < 0n || n > U64_MAX) throw new OrderError(`${what} must be a u64`);
  return n.toString();
}

/** Split stdin into lines, each decoded as strict UTF-8. */
async function* readLines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Uint8Array[] = [];
  let size = 0;
  const take = (last: Uint8Array): string => {
    let bytes: Uint8Array = last;
    if (parts.length > 0) {
      bytes = new Uint8Array(size);
      let at = 0;
      for (const p of [...parts, last]) {
        bytes.set(p, at);
        at += p.byteLength;
      }
    }
    parts = [];
    size = 0;
    if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0d) bytes = bytes.subarray(0, bytes.byteLength - 1);
    return decoder.decode(bytes);
  };
  for await (const chunk of input) {
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    let start = 0;
    for (;;) {
      const nl = bytes.indexOf(0x0a, start);
      if (nl === -1) break;
      const piece = bytes.subarray(start, nl);
      if (size + piece.byteLength > MAX_HARNESS_LINE_BYTES) throw new ProtocolError('input line over 1 MiB');
      size += piece.byteLength;
      yield take(piece);
      start = nl + 1;
    }
    if (start < bytes.byteLength) {
      const rest = new Uint8Array(bytes.subarray(start));
      size += rest.byteLength;
      if (size > MAX_HARNESS_LINE_BYTES) throw new ProtocolError('input line over 1 MiB');
      parts.push(rest);
    }
  }
  if (size > 0) yield take(new Uint8Array(0));
}

const strategy = createStrategy();

let state: BotState | null = null;
let batches = 0;
for await (const line of readLines(process.stdin)) {
  if (line.trim() === '') continue;
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    throw new ProtocolError('input line is not JSON');
  }
  const type = typeof msg === 'object' && msg !== null && !Array.isArray(msg) ? (msg as { type?: unknown }).type : undefined;
  if (type === 'hello') {
    const hello = msg as Hello;
    if (state !== null) throw new ProtocolError('a second hello');
    if (hello.protocol !== PROTOCOL) throw new ProtocolError(`the harness speaks ${hello.protocol}; this bot speaks ${PROTOCOL}`);
    state = new BotState(hello);
  } else if (type === 'batch') {
    const batch = msg as Batch;
    if (state === null) throw new ProtocolError('a batch before hello');
    if (!Number.isSafeInteger(batch.seq) || !Number.isSafeInteger(batch.slot) || !Array.isArray(batch.events) || !Array.isArray(batch.marks) || !Array.isArray(batch.fills)) {
      throw new ProtocolError('malformed batch');
    }
    state.applyBatch(batch);
    const orders = state.toOrders(strategy.onBatch(state, batch));
    const reply = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
    if (new TextEncoder().encode(reply).byteLength > MAX_BOT_LINE_BYTES) {
      throw new OrderError(`batch ${batch.seq}: reply over 64 KiB`);
    }
    state.recordOrders(orders);
    process.stdout.write(`${reply}\n`);
    batches++;
  } else if (type === 'done') {
    const done = msg as Done;
    if (state === null) throw new ProtocolError('done before hello');
    state.applyDone(done);
    console.error(`done after ${batches} batches; final cash ${done.account.cash_lamports} lamports, ${done.account.positions.length} positions`);
    process.exit(0);
  } else {
    throw new ProtocolError(`unknown message type ${String(type)}`);
  }
}
throw new ProtocolError(state === null ? 'input ended before hello' : `input ended before done (after ${batches} batches)`);
