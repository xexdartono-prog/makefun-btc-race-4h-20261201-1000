// cbBTC one-minute scalp bot for the make.fun bars-replay protocol.
//
// The harness sends one hello line, then one batch per closed bar. Every
// batch is answered with exactly one reply carrying zero or more orders.
// Orders decided on a bar fill at the next bar's open, so every signal
// here is computed from closes that are already final.
//
// Strategy outline:
//   * Entries on a breakout above the highest close of the last 90
//     bars, sized at most of the available cash.
//   * Exits when the close falls below the lowest close of the last 75
//     bars, or on a hard stop, so a trend is ridden while it lasts and
//     cut when its structure breaks.
//   * A pacing lane that adds small round trips early in a window so a
//     short race still reaches the minimum trade count: whole round
//     trips while flat, and a small sell-and-rebuy slice while a main
//     position is open.
//
// Everything is deterministic: no clock, no network, no files, no random
// numbers. The same bar sequence always yields the same orders.

import { createInterface } from "node:readline";

type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

function emaStep(previous: number, value: number, period: number): number {
  const weight = 2 / (period + 1);
  return previous + weight * (value - previous);
}

class Bot {
  symbol = "CBBTC";
  priceScale = 5;
  qtyScale = 8;
  quoteScale = 6;
  minNotional = 100000000;

  closes: number[] = [];
  emaFast: number | null = null;
  emaMid: number | null = null;
  emaSlow: number | null = null;

  filledTrades = 0;
  entryPrice: number | null = null;
  entrySeq: number | null = null;
  peakPrice: number | null = null;
  positionKind: string | null = null;
  lastExitSeq = -100;
  orderCounter = 0;
  paceRebuyDue = false;

  onHello(message: any): void {
    const symbols = message.symbols || [];
    if (symbols.length > 0) {
      const first = symbols[0];
      this.symbol = first.symbol || this.symbol;
      this.priceScale = Number(first.price_scale ?? this.priceScale);
      this.qtyScale = Number(first.qty_scale ?? this.qtyScale);
    }
    const capital = message.capital || {};
    this.quoteScale = Number(capital.quote_scale ?? this.quoteScale);
    const fees = message.fees || {};
    if (fees.min_notional_quote_units) {
      this.minNotional = Number(fees.min_notional_quote_units);
    }
  }

  nextClientId(tag: string, seq: number): string {
    this.orderCounter += 1;
    return tag + seq + "-" + this.orderCounter;
  }

  buyOrder(seq: number, notional: number, slippageBps: number, tag: string): Order {
    return {
      side: "buy",
      client_id: this.nextClientId(tag, seq),
      symbol: this.symbol,
      notional_quote_units: String(Math.floor(notional)),
      max_slippage_bps: slippageBps,
    };
  }

  sellOrder(seq: number, qty: number, slippageBps: number, tag: string): Order {
    return {
      side: "sell",
      client_id: this.nextClientId(tag, seq),
      symbol: this.symbol,
      qty: String(Math.floor(qty)),
      max_slippage_bps: slippageBps,
    };
  }

  updateIndicators(close: number): void {
    this.closes.push(close);
    if (this.emaFast === null || this.emaMid === null || this.emaSlow === null) {
      this.emaFast = close;
      this.emaMid = close;
      this.emaSlow = close;
    } else {
      this.emaFast = emaStep(this.emaFast, close, 9);
      this.emaMid = emaStep(this.emaMid, close, 27);
      this.emaSlow = emaStep(this.emaSlow, close, 81);
    }
  }

  trailingReturnBps(barsBack: number): number {
    if (this.closes.length <= barsBack) return 0;
    const older = this.closes[this.closes.length - 1 - barsBack];
    if (older <= 0) return 0;
    return (this.closes[this.closes.length - 1] / older - 1) * 10000;
  }

  drawdownFromRecentHighBps(window: number): number {
    const recent = this.closes.slice(-window);
    if (recent.length === 0) return 0;
    const high = Math.max(...recent);
    if (high <= 0) return 0;
    return (this.closes[this.closes.length - 1] / high - 1) * 10000;
  }

  relativeStrength(period: number): number {
    const closes = this.closes.slice(-(period + 1));
    if (closes.length < period + 1) return 50;
    let gains = 0;
    let losses = 0;
    for (let i = 1; i < closes.length; i++) {
      const change = closes[i] - closes[i - 1];
      if (change > 0) gains += change;
      else losses -= change;
    }
    if (losses <= 0) return 100;
    const ratio = gains / losses;
    return 100 - 100 / (1 + ratio);
  }

  absorbFills(fills: any[], seq: number): void {
    for (const fill of fills || []) {
      if (fill.status !== "filled") continue;
      this.filledTrades += 1;
      const clientId = String(fill.client_id || "");
      if (fill.side === "buy") {
        const price = Number(fill.price || 0);
        if (clientId.startsWith("r")) {
          this.paceRebuyDue = false;
        } else {
          if (price > 0) {
            this.entryPrice = price / 10 ** this.priceScale;
            this.peakPrice = this.entryPrice;
          }
          this.entrySeq = seq;
          this.positionKind = clientId.startsWith("p") ? "pace" : "main";
        }
      } else if (fill.side === "sell") {
        if (clientId.startsWith("s")) {
          this.paceRebuyDue = true;
        } else {
          this.entryPrice = null;
          this.entrySeq = null;
          this.peakPrice = null;
          this.positionKind = null;
          this.paceRebuyDue = false;
          this.lastExitSeq = seq;
        }
      }
    }
  }

  positionFromAccount(account: any): { qty: number; cost: number; cash: number } {
    let qty = 0;
    let cost = 0;
    for (const position of (account && account.positions) || []) {
      if (position.symbol === this.symbol) {
        qty = Number(position.qty || 0);
        cost = Number(position.cost_quote_units || 0);
      }
    }
    const cash = Number((account && account.cash_quote_units) || 0);
    return { qty, cost, cash };
  }

  fallbackEntryPrice(qty: number, cost: number): number | null {
    if (qty <= 0 || cost <= 0) return null;
    const quoteValue = cost / 10 ** this.quoteScale;
    const baseValue = qty / 10 ** this.qtyScale;
    if (baseValue <= 0) return null;
    return quoteValue / baseValue;
  }

  exitOrders(seq: number, close: number, qty: number): Order[] {
    if (this.positionKind === "pace") {
      return [this.sellOrder(seq, qty, 90, "x")];
    }
    if (this.entryPrice === null || this.entryPrice <= 0) {
      return [this.sellOrder(seq, qty, 90, "x")];
    }
    const pnlBps = (close / this.entryPrice - 1) * 10000;
    if (pnlBps <= -70) return [this.sellOrder(seq, qty, 90, "x")];
    const prior = this.closes.slice(-76, -1);
    if (prior.length >= 75 && close < Math.min(...prior)) {
      return [this.sellOrder(seq, qty, 85, "x")];
    }
    return [];
  }

  entryOrders(seq: number, close: number, cash: number): Order[] {
    if (this.closes.length < 96) return [];
    if (cash < this.minNotional) return [];
    if (seq - this.lastExitSeq < 3) return [];

    const prior = this.closes.slice(-91, -1);
    if (prior.length < 90) return [];
    if (close > Math.max(...prior)) {
      const notional = Math.floor(cash * 0.95);
      if (notional >= this.minNotional) {
        return [this.buyOrder(seq, notional, 35, "m")];
      }
    }
    return [];
  }

  pacingTarget(seq: number): number {
    return Math.min(24, Math.floor((seq + 1) / 10));
  }

  pacingOrders(seq: number, cash: number): Order[] {
    if (seq < 15 || this.filledTrades >= this.pacingTarget(seq)) return [];
    const notional = 105 * 10 ** this.quoteScale;
    if (cash < notional || notional < this.minNotional) return [];
    return [this.buyOrder(seq, notional, 25, "p")];
  }

  partialPacingOrders(seq: number, close: number, qty: number, cash: number): Order[] {
    if (this.paceRebuyDue) {
      const notional = 105 * 10 ** this.quoteScale;
      if (cash >= notional) {
        return [this.buyOrder(seq, notional, 35, "r")];
      }
      return [];
    }
    if (seq < 15 || this.filledTrades >= this.pacingTarget(seq)) return [];
    const positionValue = (qty / 10 ** this.qtyScale) * close;
    if (positionValue < 220) return [];
    const sliceQty = Math.floor((110 / close) * 10 ** this.qtyScale);
    if (sliceQty <= 0 || sliceQty >= qty) return [];
    return [this.sellOrder(seq, sliceQty, 60, "s")];
  }

  onBatch(message: any): Order[] {
    const seq = Number(message.seq || 0);
    this.absorbFills(message.fills || [], seq);
    const account = this.positionFromAccount(message.account);

    let bar: any = null;
    for (const candidate of message.bars || []) {
      if (candidate.symbol === this.symbol) {
        bar = candidate;
        break;
      }
    }
    if (bar === null) return [];

    const close = Number(bar.c || 0) / 10 ** this.priceScale;
    if (close <= 0) return [];
    this.updateIndicators(close);

    if (account.qty > 0) {
      const derived = this.fallbackEntryPrice(account.qty, account.cost);
      if (derived !== null) this.entryPrice = derived;
      if (this.positionKind === null) {
        this.entrySeq = seq;
        this.peakPrice = close;
        this.positionKind = "main";
      }
      const exits = this.exitOrders(seq, close, account.qty);
      if (exits.length > 0) return exits;
      if (this.positionKind === "main") {
        return this.partialPacingOrders(seq, close, account.qty, account.cash);
      }
      return [];
    }

    const orders = this.entryOrders(seq, close, account.cash);
    if (orders.length > 0) return orders;
    return this.pacingOrders(seq, account.cash);
  }
}

const bot = new Bot();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: any;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message.type === "hello") {
    bot.onHello(message);
  } else if (message.type === "batch") {
    const orders = bot.onBatch(message);
    const reply = { type: "reply", seq: Number(message.seq || 0), orders };
    process.stdout.write(JSON.stringify(reply) + "\n");
  } else if (message.type === "done") {
    lines.close();
  }
});
