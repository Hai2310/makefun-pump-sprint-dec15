import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface HarvestConfig {
  velWindow: number;
  minRealBuySol: number;
  minRecentRealBuyers: number;
  minTotalRealBuyers: number;
  minRealBuyerRatio: number;
  maxTopBuyerShare: number;
  maxTop5BuyerShare: number;
  maxAvgBuySol: number;
  minSellCount: number;
  requireDevSold: boolean;
  minBuySellRatio: number;
  minRealSol: number;
  maxRealSol: number;
  harvestRealSol: number;
  maxEntriesPerMint: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  nearPeakRatio: number;
  pyramidRealBuyers: number;
  maxPosEquityFrac: number;
  maxTotalEquityFrac: number;
  stopLossFrac: number;
  trailArmFrac: number;
  trailDropFrac: number;
  exitVelDropBuyers: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  buySlippageBps: number;
  targetMints: number;
  probeSol: number;
}

export const DEFAULT_CONFIG: HarvestConfig = {
  velWindow: 30,
  minRealBuySol: 0.05,
  minRecentRealBuyers: 26,
  minTotalRealBuyers: 55,
  minRealBuyerRatio: 0.65,
  maxTopBuyerShare: 0.22,
  maxTop5BuyerShare: 0.36,
  maxAvgBuySol: 0.85,
  minSellCount: 12,
  requireDevSold: true,
  minBuySellRatio: 1.25,
  minRealSol: 28,
  maxRealSol: 56,
  harvestRealSol: 72,
  maxEntriesPerMint: 1,
  minAgeSlots: 15,
  maxAgeSlots: 1500,
  nearPeakRatio: 0.85,
  pyramidRealBuyers: 16,
  maxPosEquityFrac: 0.45,
  maxTotalEquityFrac: 0.85,
  stopLossFrac: 0.18,
  trailArmFrac: 0.20,
  trailDropFrac: 0.12,
  exitVelDropBuyers: 6,
  maxHoldSlots: 900,
  cooldownSlots: 150,
  buySlippageBps: 1500,
  targetMints: 22,
  probeSol: 0.011,
};

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
}

interface CurveBook {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  devSold: boolean;
  buyers: Set<Pubkey>;
  realBuyers: Set<Pubkey>;
  buyerVol: Map<Pubkey, number>;
  buyCount: number;
  sellCount: number;
  totalBuySol: number;
  totalSellSol: number;
  peakRealSol: number;
  lastRealSol: number;
  lastPrice: number;
  lastWasBuy: boolean;
  complete: boolean;
  recent: RecentTrade[];
  coolUntil: number;
  entries: number;
  isProbe: boolean;
}

interface PositionState {
  openSlot: number;
  peakPrice: number;
  entryPrice: number;
  isProbe: boolean;
  closing: boolean;
}

const LAMPORTS = 1e9;
const FEE_BPS = 125n;

function estimateCloseValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (!mark || tokens <= 0n) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens <= 0n) return 0n;
  let gross = (tokens * vq) / (vt + tokens);
  if (gross > rq) gross = rq;
  const fee = (gross * FEE_BPS + BPS - 1n) / BPS;
  return gross > fee ? gross - fee : 0n;
}

export function createHarvestBot(cfg: HarvestConfig = DEFAULT_CONFIG): Bot {
  const books = new Map<Pubkey, CurveBook>();
  const posMeta = new Map<Pubkey, PositionState>();
  const tradedMints = new Set<Pubkey>();
  let firstSlot = -1;

  const getBook = (mint: Pubkey): CurveBook => {
    let b = books.get(mint);
    if (!b) {
      b = {
        mint,
        creator: '',
        createSlot: -1,
        devSold: false,
        buyers: new Set<Pubkey>(),
        realBuyers: new Set<Pubkey>(),
        buyerVol: new Map<Pubkey, number>(),
        buyCount: 0,
        sellCount: 0,
        totalBuySol: 0,
        totalSellSol: 0,
        peakRealSol: 0,
        lastRealSol: 0,
        lastPrice: 0,
        lastWasBuy: false,
        complete: false,
        recent: [],
        coolUntil: -1,
        entries: 0,
        isProbe: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;

      for (const fill of batch.fills ?? []) {
        if (fill.status === 'filled') {
          if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
            tradedMints.add(fill.mint);
          }
          if (fill.side === 'buy' && !posMeta.has(fill.mint)) {
            const b = books.get(fill.mint);
            posMeta.set(fill.mint, {
              openSlot: slot,
              peakPrice: b?.lastPrice ?? 0,
              entryPrice: b?.lastPrice ?? 0,
              isProbe: b?.isProbe ?? false,
              closing: false,
            });
          }
        }
      }

      const activeMints = new Set<Pubkey>();
      for (const ev of batch.events) {
        const b = getBook(ev.mint);
        activeMints.add(ev.mint);
        if (ev.event === 'CreateEvent') {
          b.createSlot = ev.slot;
          b.creator = ev.user;
        } else if (ev.event === 'TradeEvent') {
          if (b.createSlot < 0) b.createSlot = ev.slot;
          const rs = Number(ev.real_quote_reserves) / LAMPORTS;
          const vs = Number(ev.virtual_quote_reserves);
          const vt = Number(ev.virtual_token_reserves);
          const sol = Number(ev.quote_amount) / LAMPORTS;
          b.lastRealSol = rs;
          if (rs > b.peakRealSol) b.peakRealSol = rs;
          if (vt > 0) b.lastPrice = vs / vt;
          b.lastWasBuy = ev.is_buy;
          if (ev.is_buy) {
            b.buyers.add(ev.user);
            const nv = (b.buyerVol.get(ev.user) ?? 0) + sol;
            b.buyerVol.set(ev.user, nv);
            if (nv >= cfg.minRealBuySol) b.realBuyers.add(ev.user);
            b.buyCount++;
            b.totalBuySol += sol;
          } else {
            b.sellCount++;
            b.totalSellSol += sol;
            if (ev.user === b.creator) b.devSold = true;
          }
          b.recent.push({ slot: ev.slot, isBuy: ev.is_buy, sol, user: ev.user });
        } else if (ev.event === 'CompleteEvent') {
          b.complete = true;
        }
      }

      const openPositions = state.positions;
      for (const mint of [...posMeta.keys()]) {
        const p = openPositions.get(mint);
        if (!p || p.token_amount <= 0n) {
          posMeta.delete(mint);
          const b = books.get(mint);
          if (b) {
            b.coolUntil = slot + (b.isProbe ? 400 : cfg.cooldownSlots);
            b.isProbe = false;
          }
        }
      }

      const hasPending = (mint: Pubkey, side?: 'buy' | 'sell'): boolean => {
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && (side === undefined || p.order.side === side)) return true;
        }
        return false;
      };
      const markByMint = new Map<Pubkey, Mark>();
      for (const mk of batch.marks ?? []) markByMint.set(mk.mint, mk);

      let equity = state.cash;
      let totalCost = 0n;
      for (const [mint, p] of openPositions) {
        totalCost += p.cost_lamports;
        equity += estimateCloseValue(markByMint.get(mint), p.token_amount);
      }
      const maxPosLamports = BigInt(Math.floor(Number(equity) * cfg.maxPosEquityFrac));
      const maxExpLamports = BigInt(Math.floor(Number(equity) * cfg.maxTotalEquityFrac));

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      let cashLeft = state.freeCashLamports();

      const windowFlow = (b: CurveBook) => {
        while (b.recent.length > 0 && slot - b.recent[0].slot > cfg.velWindow) {
          b.recent.shift();
        }
        const rb = new Set<Pubkey>();
        let buySol = 0;
        let sellSol = 0;
        for (const rt of b.recent) {
          if (rt.isBuy) {
            buySol += rt.sol;
            if (rt.sol >= cfg.minRealBuySol) rb.add(rt.user);
          } else {
            sellSol += rt.sol;
          }
        }
        return { rbCount: rb.size, netSol: buySol - sellSol };
      };

      for (const [mint, pos] of openPositions) {
        if (orders.length >= maxOrders) break;
        if (pos.token_amount <= 0n) continue;
        const b = books.get(mint);
        if (!b || b.complete || hasPending(mint, 'sell')) continue;

        let pm = posMeta.get(mint);
        if (!pm) {
          pm = {
            openSlot: slot,
            peakPrice: b.lastPrice,
            entryPrice: b.lastPrice,
            isProbe: b.isProbe,
            closing: false,
          };
          posMeta.set(mint, pm);
        }
        if (b.lastPrice > pm.peakPrice) pm.peakPrice = b.lastPrice;

        const mark = markByMint.get(mint);
        const val = estimateCloseValue(mark, pos.token_amount);
        const costNum = Number(pos.cost_lamports);
        const valNum = Number(val);
        const ageHeld = slot - pm.openSlot;

        const wf = windowFlow(b);
        const extDrawdown = pm.peakPrice > 0 ? 1 - b.lastPrice / pm.peakPrice : 0;
        const extGain = pm.entryPrice > 0 ? b.lastPrice / pm.entryPrice - 1 : 0;
        const peakGain = pm.entryPrice > 0 ? pm.peakPrice / pm.entryPrice - 1 : 0;

        const hitHarvest = cfg.harvestRealSol > 0 && b.lastRealSol >= cfg.harvestRealSol;
        const hitStop = costNum > 0 && valNum <= costNum * (1 - cfg.stopLossFrac);
        const effTrail = b.lastRealSol >= 55 ? cfg.trailDropFrac * 0.65 : cfg.trailDropFrac;
        const hitTrail = peakGain >= cfg.trailArmFrac && extDrawdown >= effTrail;
        const hitVelCollapse = ageHeld >= 30 && wf.rbCount < cfg.exitVelDropBuyers && wf.netSol < -1.0;
        const hitTime = ageHeld >= cfg.maxHoldSlots;

        if (pm.isProbe || pm.closing || hitHarvest || hitStop || hitTrail || hitVelCollapse || hitTime) {
          pm.closing = true;
          let sellTok = pos.token_amount;
          if (mark) {
            const rq = BigInt(mark.real_quote_reserves);
            const vq = BigInt(mark.virtual_quote_reserves);
            const vt = BigInt(mark.virtual_token_reserves);
            const maxQ = (rq * 75n) / 100n;
            if (vq > maxQ && maxQ > 0n) {
              const estQ = (sellTok * vq) / (vt + sellTok);
              if (estQ > maxQ) {
                const clamped = (maxQ * vt) / (vq - maxQ);
                if (clamped > 0n && clamped < sellTok) sellTok = clamped;
              }
            }
          }
          orders.push({
            mint,
            side: 'sell',
            token_amount: sellTok.toString(),
            max_slippage_bps: 10_000,
          });
          continue;
        }

        if (
          activeMints.has(mint) &&
          !hasPending(mint, 'buy') &&
          b.lastWasBuy &&
          b.lastRealSol >= cfg.minRealSol &&
          b.lastRealSol <= cfg.maxRealSol &&
          wf.rbCount >= cfg.pyramidRealBuyers &&
          wf.netSol > 0 &&
          extGain >= -0.02 &&
          pos.cost_lamports < maxPosLamports &&
          totalCost < maxExpLamports
        ) {
          const cap = (state.maxBuyLamports(mint) * 95n) / 100n;
          const roomPos = maxPosLamports - pos.cost_lamports;
          const roomExp = maxExpLamports - totalCost;
          let spend = cap < roomPos ? cap : roomPos;
          if (spend > roomExp) spend = roomExp;
          if (spend > cashLeft - 500_000n) spend = cashLeft - 500_000n;
          if (spend >= 15_000_000n) {
            orders.push({
              mint,
              side: 'buy',
              quote_lamports: spend.toString(),
              max_slippage_bps: cfg.buySlippageBps,
            });
            cashLeft -= spend + 110_000n;
            totalCost += spend;
          }
        }
      }

      const maxOpen = state.hello.caps.max_open_positions;
      let openCount = state.committedPositionCount();

      for (const mint of activeMints) {
        if (orders.length >= maxOrders || openCount >= maxOpen) break;
        if (totalCost >= maxExpLamports || cashLeft < 20_000_000n) break;
        if (openPositions.has(mint) || hasPending(mint)) continue;

        const b = books.get(mint);
        if (!b || b.complete || slot < b.coolUntil || b.entries >= cfg.maxEntriesPerMint || !b.lastWasBuy) {
          continue;
        }
        const age = slot - b.createSlot;
        if (age < cfg.minAgeSlots || age > cfg.maxAgeSlots) continue;
        if (b.lastRealSol < cfg.minRealSol || b.lastRealSol > cfg.maxRealSol) continue;
        if (b.peakRealSol > 0 && b.lastRealSol < b.peakRealSol * cfg.nearPeakRatio) continue;

        const nb = b.buyers.size;
        const realB = b.realBuyers.size;
        if (cfg.requireDevSold && !b.devSold) continue;
        if (b.sellCount < cfg.minSellCount) continue;
        if (realB < cfg.minTotalRealBuyers) continue;
        if (nb > 0 && realB / nb < cfg.minRealBuyerRatio) continue;
        if (b.totalSellSol > 0 && b.totalBuySol / b.totalSellSol < cfg.minBuySellRatio) continue;
        if (b.buyCount <= 0 || b.totalBuySol / b.buyCount > cfg.maxAvgBuySol) continue;

        const vols = [...b.buyerVol.values()].sort((x, y) => y - x);
        const top1 = vols[0] ?? 0;
        let top5 = 0;
        for (let k = 0; k < 5 && k < vols.length; k++) top5 += vols[k];
        if (b.totalBuySol <= 0 || top1 / b.totalBuySol > cfg.maxTopBuyerShare) continue;
        if (top5 / b.totalBuySol > cfg.maxTop5BuyerShare) continue;

        const wf = windowFlow(b);
        if (wf.rbCount < cfg.minRecentRealBuyers || wf.netSol < 1.0) continue;

        const cap = (state.maxBuyLamports(mint) * 95n) / 100n;
        const roomExp = maxExpLamports - totalCost;
        let spend = cap < roomExp ? cap : roomExp;
        if (spend > maxPosLamports) spend = maxPosLamports;
        if (spend > cashLeft - 500_000n) spend = cashLeft - 500_000n;
        if (spend < 15_000_000n) continue;

        b.isProbe = false;
        b.entries++;
        orders.push({
          mint,
          side: 'buy',
          quote_lamports: spend.toString(),
          max_slippage_bps: cfg.buySlippageBps,
        });
        cashLeft -= spend + 110_000n;
        totalCost += spend;
        openCount++;
      }

      const elapsedSlots = slot - firstSlot;
      const frac = Math.min(1, elapsedSlots / 38000);
      const needMoreMints = tradedMints.size < Math.floor(cfg.targetMints * frac);
      if (needMoreMints && openCount < maxOpen && orders.length < maxOrders && cashLeft > 50_000_000n) {
        const probeLamports = BigInt(Math.floor(cfg.probeSol * LAMPORTS));
        for (const mint of activeMints) {
          if (openCount >= maxOpen || orders.length >= maxOrders) break;
          if (openPositions.has(mint) || hasPending(mint) || tradedMints.has(mint)) continue;
          const b = books.get(mint);
          if (!b || b.complete || slot < b.coolUntil || !b.lastWasBuy) continue;
          if (b.lastRealSol < 5 || b.lastRealSol > 75) continue;
          const cap = (state.maxBuyLamports(mint) * 90n) / 100n;
          const spend = probeLamports < cap ? probeLamports : cap;
          if (spend < 10_500_000n) continue;
          b.isProbe = true;
          orders.push({
            mint,
            side: 'buy',
            quote_lamports: spend.toString(),
            max_slippage_bps: 1500,
          });
          cashLeft -= spend + 110_000n;
          openCount++;
          break;
        }
      }

      return orders;
    },
  };
}
