import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface StrategyConfig {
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
  minEntryNetSol: number;
  minRealSol: number;
  maxEntryRealSol: number;
  maxAddRealSol: number;
  harvestRealSol: number;
  maxEntriesPerMint: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  nearPeakRatio: number;
  pyramidRealBuyers: number;
  minAddNetSol: number;
  minAddGain: number;
  maxPosEquityFrac: number;
  maxTotalEquityFrac: number;
  stopLossFrac: number;
  trailArmFrac: number;
  trailDropFrac: number;
  highCurveTrailDrop: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  buySlippageBps: number;
  targetMints: number;
  probeSol: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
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
  minEntryNetSol: 1.0,
  minRealSol: 28,
  maxEntryRealSol: 36,
  maxAddRealSol: 48,
  harvestRealSol: 75,
  maxEntriesPerMint: 1,
  minAgeSlots: 15,
  maxAgeSlots: 1700,
  nearPeakRatio: 0.85,
  pyramidRealBuyers: 9,
  minAddNetSol: -1.2,
  minAddGain: -0.04,
  maxPosEquityFrac: 0.64,
  maxTotalEquityFrac: 0.96,
  stopLossFrac: 0.22,
  trailArmFrac: 0.45,
  trailDropFrac: 0.22,
  highCurveTrailDrop: 0.08,
  maxHoldSlots: 3000,
  cooldownSlots: 150,
  buySlippageBps: 1500,
  targetMints: 23,
  probeSol: 0.011,
};

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
}

interface MintTrack {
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
  lastTradeSlot: number;
  lastWasBuy: boolean;
  complete: boolean;
  recent: RecentTrade[];
  coolUntil: number;
  entries: number;
  isProbe: boolean;
}

interface PositionTrack {
  openSlot: number;
  peakPrice: number;
  entryPrice: number;
  isProbe: boolean;
  closing: boolean;
}

const LAMPORTS = 1e9;
const FEE_BPS = 125n;
const RESERVE_CASH_LAMPORTS = 50_000_000n;

function estimateCloseLamports(mark: Mark | undefined, tokens: bigint): bigint {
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

export function createCtoLadderBot(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  const tracks = new Map<Pubkey, MintTrack>();
  const posMeta = new Map<Pubkey, PositionTrack>();
  const tradedMints = new Set<Pubkey>();
  let firstSlot = -1;

  const getTrack = (mint: Pubkey): MintTrack => {
    let t = tracks.get(mint);
    if (!t) {
      t = {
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
        lastTradeSlot: -1,
        lastWasBuy: false,
        complete: false,
        recent: [],
        coolUntil: -1,
        entries: 0,
        isProbe: false,
      };
      tracks.set(mint, t);
    }
    return t;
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
            const tr = tracks.get(fill.mint);
            posMeta.set(fill.mint, {
              openSlot: slot,
              peakPrice: tr?.lastPrice ?? 0,
              entryPrice: tr?.lastPrice ?? 0,
              isProbe: tr?.isProbe ?? false,
              closing: false,
            });
          }
        }
      }

      const activeMints = new Set<Pubkey>();
      for (const ev of batch.events) {
        const tr = getTrack(ev.mint);
        activeMints.add(ev.mint);
        if (ev.event === 'CreateEvent') {
          tr.createSlot = ev.slot;
          tr.creator = ev.user;
        } else if (ev.event === 'TradeEvent') {
          if (tr.createSlot < 0) tr.createSlot = ev.slot;
          const rs = Number(ev.real_quote_reserves) / LAMPORTS;
          const vs = Number(ev.virtual_quote_reserves);
          const vt = Number(ev.virtual_token_reserves);
          const sol = Number(ev.quote_amount) / LAMPORTS;
          tr.lastRealSol = rs;
          tr.lastTradeSlot = ev.slot;
          if (rs > tr.peakRealSol) tr.peakRealSol = rs;
          if (vt > 0) tr.lastPrice = vs / vt;
          tr.lastWasBuy = ev.is_buy;
          if (ev.is_buy) {
            tr.buyers.add(ev.user);
            const prev = tr.buyerVol.get(ev.user) ?? 0;
            const nv = prev + sol;
            tr.buyerVol.set(ev.user, nv);
            if (nv >= cfg.minRealBuySol) tr.realBuyers.add(ev.user);
            tr.buyCount++;
            tr.totalBuySol += sol;
          } else {
            tr.sellCount++;
            tr.totalSellSol += sol;
            if (ev.user === tr.creator) tr.devSold = true;
          }
          tr.recent.push({ slot: ev.slot, isBuy: ev.is_buy, sol, user: ev.user });
        } else if (ev.event === 'CompleteEvent') {
          tr.complete = true;
        }
      }

      const openPositions = state.positions;
      for (const mint of [...posMeta.keys()]) {
        const p = openPositions.get(mint);
        if (!p || p.token_amount <= 0n) {
          posMeta.delete(mint);
          const tr = tracks.get(mint);
          if (tr) {
            tr.coolUntil = slot + (tr.isProbe ? 400 : cfg.cooldownSlots);
            tr.isProbe = false;
          }
        }
      }

      const hasPending = (mint: Pubkey, side?: 'buy' | 'sell'): boolean => {
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && (side === undefined || p.order.side === side)) return true;
        }
        return false;
      };
      const pendingBuyLamports = (mint: Pubkey): bigint => {
        let sum = 0n;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') {
            sum += BigInt(p.order.quote_lamports);
          }
        }
        return sum;
      };

      const markByMint = new Map<Pubkey, Mark>();
      for (const mk of batch.marks ?? []) markByMint.set(mk.mint, mk);

      let equity = state.cash;
      let totalCost = 0n;
      for (const [mint, p] of openPositions) {
        totalCost += p.cost_lamports + pendingBuyLamports(mint);
        equity += estimateCloseLamports(markByMint.get(mint), p.token_amount);
      }
      const maxPosLamports = BigInt(Math.floor(Number(equity) * cfg.maxPosEquityFrac));
      const maxExpLamports = BigInt(Math.floor(Number(equity) * cfg.maxTotalEquityFrac));

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      let cashLeft = state.freeCashLamports();

      const recentStats = (tr: MintTrack) => {
        while (tr.recent.length > 0 && slot - tr.recent[0].slot > cfg.velWindow) {
          tr.recent.shift();
        }
        const rb = new Set<Pubkey>();
        let buySol = 0;
        let sellSol = 0;
        for (const rt of tr.recent) {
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
        if (orders.length >= maxOrders || pos.token_amount <= 0n) continue;
        const tr = tracks.get(mint);
        if (!tr || tr.complete || hasPending(mint, 'sell')) continue;

        let pm = posMeta.get(mint);
        if (!pm) {
          pm = {
            openSlot: slot,
            peakPrice: tr.lastPrice,
            entryPrice: tr.lastPrice,
            isProbe: tr.isProbe,
            closing: false,
          };
          posMeta.set(mint, pm);
        }
        if (tr.lastPrice > pm.peakPrice) pm.peakPrice = tr.lastPrice;

        const mark = markByMint.get(mint);
        const val = estimateCloseLamports(mark, pos.token_amount);
        const costNum = Number(pos.cost_lamports);
        const valNum = Number(val);
        const ageHeld = slot - pm.openSlot;

        const rs = recentStats(tr);
        const extDrawdown = pm.peakPrice > 0 ? 1 - tr.lastPrice / pm.peakPrice : 0;
        const extGain = pm.entryPrice > 0 ? tr.lastPrice / pm.entryPrice - 1 : 0;
        const peakGain = pm.entryPrice > 0 ? pm.peakPrice / pm.entryPrice - 1 : 0;

        const hitHarvest = cfg.harvestRealSol > 0 && tr.lastRealSol >= cfg.harvestRealSol;
        const hitStop = costNum > 0 && valNum <= costNum * (1 - cfg.stopLossFrac);
        const effTrailDrop =
          tr.lastRealSol >= 68
            ? cfg.highCurveTrailDrop
            : tr.lastRealSol >= 58
              ? cfg.trailDropFrac * 0.65
              : cfg.trailDropFrac;
        const hitTrail = peakGain >= cfg.trailArmFrac && extDrawdown >= effTrailDrop;
        const hitTime = ageHeld >= cfg.maxHoldSlots;

        if (pm.isProbe || pm.closing || hitHarvest || hitStop || hitTrail || hitTime) {
          pm.closing = true;
          let sellTok = pos.token_amount;
          if (mark) {
            const rq = BigInt(mark.real_quote_reserves);
            const vq = BigInt(mark.virtual_quote_reserves);
            const vt = BigInt(mark.virtual_token_reserves);
            const maxQ = (rq * 92n) / 100n;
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

        const committed = pos.cost_lamports + pendingBuyLamports(mint);
        if (
          !pm.isProbe &&
          tr.lastRealSol >= cfg.minRealSol &&
          tr.lastRealSol <= cfg.maxAddRealSol &&
          rs.rbCount >= cfg.pyramidRealBuyers &&
          rs.netSol >= cfg.minAddNetSol &&
          extGain >= cfg.minAddGain &&
          committed < maxPosLamports &&
          totalCost < maxExpLamports &&
          cashLeft > RESERVE_CASH_LAMPORTS + 15_000_000n
        ) {
          const cap = (state.maxBuyLamports(mint) * 96n) / 100n;
          const roomPos = maxPosLamports - committed;
          const roomExp = maxExpLamports - totalCost;
          let spend = cap < roomPos ? cap : roomPos;
          if (spend > roomExp) spend = roomExp;
          if (spend > cashLeft - RESERVE_CASH_LAMPORTS) spend = cashLeft - RESERVE_CASH_LAMPORTS;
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
        if (totalCost >= maxExpLamports || cashLeft < RESERVE_CASH_LAMPORTS + 20_000_000n) break;
        if (openPositions.has(mint) || hasPending(mint)) continue;

        const tr = tracks.get(mint);
        if (!tr || tr.complete || slot < tr.coolUntil || tr.entries >= cfg.maxEntriesPerMint || !tr.lastWasBuy) continue;
        const age = slot - tr.createSlot;
        if (age < cfg.minAgeSlots || age > cfg.maxAgeSlots) continue;
        if (tr.lastRealSol < cfg.minRealSol || tr.lastRealSol > cfg.maxEntryRealSol) continue;
        if (tr.peakRealSol > 0 && tr.lastRealSol < tr.peakRealSol * cfg.nearPeakRatio) continue;

        const nb = tr.buyers.size;
        const realB = tr.realBuyers.size;
        if (cfg.requireDevSold && !tr.devSold) continue;
        if (tr.sellCount < cfg.minSellCount || realB < cfg.minTotalRealBuyers) continue;
        if (nb > 0 && realB / nb < cfg.minRealBuyerRatio) continue;
        if (tr.totalSellSol > 0 && tr.totalBuySol / tr.totalSellSol < cfg.minBuySellRatio) continue;
        if (tr.buyCount <= 0 || tr.totalBuySol / tr.buyCount > cfg.maxAvgBuySol) continue;

        const vols = [...tr.buyerVol.values()].sort((a, b) => b - a);
        const top1 = vols[0] ?? 0;
        let top5 = 0;
        for (let k = 0; k < 5 && k < vols.length; k++) top5 += vols[k];
        if (tr.totalBuySol <= 0 || top1 / tr.totalBuySol > cfg.maxTopBuyerShare) continue;
        if (top5 / tr.totalBuySol > cfg.maxTop5BuyerShare) continue;

        const rs = recentStats(tr);
        if (rs.rbCount < cfg.minRecentRealBuyers || rs.netSol < cfg.minEntryNetSol) continue;

        const cap = (state.maxBuyLamports(mint) * 96n) / 100n;
        const roomExp = maxExpLamports - totalCost;
        let spend = cap < roomExp ? cap : roomExp;
        if (spend > maxPosLamports) spend = maxPosLamports;
        if (spend > cashLeft - RESERVE_CASH_LAMPORTS) spend = cashLeft - RESERVE_CASH_LAMPORTS;
        if (spend < 15_000_000n) continue;

        tr.isProbe = false;
        tr.entries++;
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
      if (needMoreMints && openCount < maxOpen && orders.length < maxOrders && cashLeft > RESERVE_CASH_LAMPORTS + 30_000_000n) {
        const probeLamports = BigInt(Math.floor(cfg.probeSol * LAMPORTS));
        for (const mint of activeMints) {
          if (openCount >= maxOpen || orders.length >= maxOrders) break;
          if (openPositions.has(mint) || hasPending(mint) || tradedMints.has(mint)) continue;
          const tr = tracks.get(mint);
          if (!tr || tr.complete || slot < tr.coolUntil || !tr.lastWasBuy) continue;
          if (tr.lastRealSol < 5 || tr.lastRealSol > 75) continue;
          const cap = (state.maxBuyLamports(mint) * 90n) / 100n;
          const spend = probeLamports < cap ? probeLamports : cap;
          if (spend < 10_500_000n) continue;
          tr.isProbe = true;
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
