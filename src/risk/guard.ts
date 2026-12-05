/**
 * Risk Guard & Pre-Trade Validation Desk
 * 
 * Enforces rigorous capital preservation and strategy directives:
 * 1. Directional Banning: Checks if signal side is banned (either by Sim Lab or local directives).
 * 2. Candle Rejection Wick Shield: Checks if candle rejection wick exceeds active wick tolerance.
 * 3. Strategy Score Floor: Checks if AI confidence score is below active score floor.
 * 4. Budget Cap Guard: Ensures total deployed capital does not exceed BUDGET_USD.
 * 5. Position Sizing: Dynamically sizes position based on ATR risk and available margin.
 */

import { config } from '../config';
import { logger } from '../utils/logger';
import { standaloneEngine, StrategyDirectives } from '../engine/standalone-engine';
import { AIBrainEvaluation } from '../ai/brain';
import { StandaloneSignal } from '../engine/standalone-engine';
import { AUTHORITATIVE_DECIBEL_MARKETS } from '../mcp/client';

export interface RiskValidationResult {
  approved: boolean;
  reason: string;
  positionSizeUsd: number;
  positionSizeBase: number;
  allocatedUsd: number;
  leverage: number;
  accountEquityUsd: number;
  availableMarginUsd: number;
  directivesUsed: StrategyDirectives;
}

export function cleanImmunityReason(raw: string): string {
  if (!raw) return '';
  let cleaned = String(raw).replace(/\uFFFD+/g, '');
  if (cleaned.includes('[SHARED IMMUNITY]')) {
    const firstIdx = cleaned.indexOf('[SHARED IMMUNITY]');
    const lastIdx = cleaned.lastIndexOf('[SHARED IMMUNITY]');
    let startIdx = firstIdx;
    while (startIdx > 0 && /[^\w\s:()]/.test(cleaned[startIdx - 1])) {
      startIdx--;
    }
    const before = cleaned.slice(0, startIdx).trim();
    const after = cleaned.slice(lastIdx + '[SHARED IMMUNITY]'.length).trim();
    cleaned = `${before} 🛡️ [SHARED IMMUNITY] ${after}`.trim();
  }
  // Deduplicate multiple occurrences of shield emoji
  cleaned = cleaned.replace(/(?:🛡️?\s*)+/g, '🛡️ ');
  // Deduplicate multiple occurrences of (locked by ...)
  cleaned = cleaned.replace(/(?:\(locked by [^)]+\)\s*)+/g, (match) => {
    const m = match.match(/\(locked by [^)]+\)/);
    return m ? m[0] + ' ' : '';
  });
  // Clean up colon formatting
  cleaned = cleaned.replace(/:\s*🛡️\s*\[SHARED IMMUNITY\]/g, ': 🛡️ [SHARED IMMUNITY]');
  return cleaned.replace(/[ \t]{2,}/g, ' ').trim();
}

export class RiskGuard {
  private trapCoolOffs = new Map<string, { expiresAt: number; reason: string; trapCategory: string }>();
  private aiAdxGates = new Map<string, { adxGate: number; updatedAt: number }>();

  public setAiRecommendedAdxGate(symbol: string, adxGate: number): number {
    const norm = symbol.toUpperCase().replace('-', '/');
    const clamped = Math.max(24.0, Math.min(26.5, Number(adxGate)));
    this.aiAdxGates.set(norm, { adxGate: clamped, updatedAt: Date.now() });
    return clamped;
  }

  public getEffectiveAdxGate(symbol: string, simAdxGate = 0): number {
    const norm = symbol.toUpperCase().replace('-', '/');
    const rec = this.aiAdxGates.get(norm);
    if (rec && Date.now() - rec.updatedAt < 2 * 60 * 60 * 1000) {
      return rec.adxGate;
    }
    return simAdxGate > 0 ? Math.min(simAdxGate, 25.0) : 0;
  }

  /**
   * Trigger an automatic 15-minute cool-off when Layer 4 AI Shield vetoes a predatory trap
   */
  public triggerL4TrapCoolOff(
    symbol: string,
    action: 'LONG' | 'SHORT' | 'BOTH',
    trapCategory: string,
    reason: string,
    durationMinutes = 15,
    forcedExpiresAt?: number,
  ): void {
    const normSide = String(action || '').toUpperCase();
    if (normSide !== 'LONG' && normSide !== 'SHORT' && normSide !== 'BOTH') {
      return;
    }
    if (String(reason || '').includes('(0% confidence)')) {
      return;
    }
    const norm = symbol.toUpperCase().replace('-', '/');
    const cleanReason = cleanImmunityReason(reason);
    const now = Date.now();

    const setLock = (side: 'LONG' | 'SHORT') => {
      const lockKey = `${norm}:${side}`;
      const existing = this.trapCoolOffs.get(lockKey);
      let expiresAt: number;
      if (forcedExpiresAt && forcedExpiresAt > now) {
        expiresAt = forcedExpiresAt;
      } else if (existing && existing.expiresAt > now) {
        // MONOTONIC EXPIRATION: Retain existing timer so countdown never resets or jumps forward on heartbeat ticks!
        expiresAt = existing.expiresAt;
      } else {
        expiresAt = now + durationMinutes * 60 * 1000;
      }
      this.trapCoolOffs.set(lockKey, { expiresAt, reason: cleanReason, trapCategory });
    };

    if (action === 'BOTH') {
      setLock('LONG');
      setLock('SHORT');
    } else {
      setLock(action);
    }
    logger.warn(
      `🛡️ [AI SHIELD COOL-OFF] ${norm} ${action} locked for ${durationMinutes}m: ${trapCategory} — ${cleanReason}`
    );

    // Broadcast instant trap veto to Sim Lab and connected fleet desks out-of-band
    // CRITICAL: NEVER re-broadcast if this veto originated from Sim Lab (SIM_LAB_DIRECTIVE or SHARED IMMUNITY),
    // otherwise it creates an infinite feedback loop where each broadcast appends another prefix!
    if (trapCategory !== 'SIM_LAB_DIRECTIVE' && !reason.includes('SHARED IMMUNITY') && !reason.includes('Sim Lab')) {
      try {
        const { pushInstantVeto } = require('../pipeline/telemetry-feeder');
        pushInstantVeto(norm, action, trapCategory, cleanReason, durationMinutes).catch(() => {});
      } catch {}
    }
  }

  public getActiveTrapCoolOff(symbol: string, action: 'LONG' | 'SHORT'): { locked: boolean; reason?: string; trapCategory?: string; remainingMinutes?: number } {
    const norm = symbol.toUpperCase().replace('-', '/');
    const lockKey = `${norm}:${action}`;
    const activeLock = this.trapCoolOffs.get(lockKey);
    if (activeLock && activeLock.expiresAt > Date.now()) {
      const remainingMinutes = Math.ceil((activeLock.expiresAt - Date.now()) / 60000);
      return { locked: true, reason: cleanImmunityReason(activeLock.reason), trapCategory: activeLock.trapCategory, remainingMinutes };
    }
    return { locked: false };
  }

  public getAllActiveCoolOffs(): Array<{ symbol: string; action: string; trapCategory: string; reason: string; remainingMinutes: number; expiresAt: number }> {
    const now = Date.now();
    const results: any[] = [];
    for (const [key, lock] of this.trapCoolOffs.entries()) {
      if (lock.expiresAt > now) {
        const [symbol, action] = key.split(':');
        const remainingMinutes = Math.ceil((lock.expiresAt - now) / 60000);
        results.push({ symbol, action, trapCategory: lock.trapCategory, reason: cleanImmunityReason(lock.reason), remainingMinutes, expiresAt: lock.expiresAt });
      } else {
        this.trapCoolOffs.delete(key);
      }
    }
    return results;
  }

  /**
   * Pre-trade validation before placing or simulating any order
   */
  /**
   * Fast deterministic pre-AI gate check so disqualified setups (stale trend age,
   * WFE quarantine, SMA extension, AI Shield cool-off, macro freeze, banned side)
   * are blocked immediately without stalling 30-50s in AI VERIFYING.
   */
  public preCheckDeterministicGates(signal: StandaloneSignal): { category: string; reason: string } | null {
    const directives = standaloneEngine.getDirectives();
    const action = signal.action;
    if (action !== 'LONG' && action !== 'SHORT') {
      return { category: 'RISK_GUARD', reason: 'Signal action is HOLD or unspecified' };
    }

    // 1. Banned direction check (with AI-driven V-Reversal Carve-Out)
    if (directives.bannedSides && directives.bannedSides.includes(action)) {
      const { evaluateVReversalCarveOut } = require('../engine/standalone-engine');
      const vRevCheck = evaluateVReversalCarveOut(signal, directives.vReversalPolicy);
      if (vRevCheck.allowed && directives.vReversalPolicy) {
        const vp = directives.vReversalPolicy;
        signal.vReversalCarveOut = true;
        signal.vReversalMode = vRevCheck.mode;
        signal.vReversalRiskMultiplier = vp.riskMultiplier;
        signal.vReversalMaxHoldMinutes = vp.maxHoldMinutes;
        // Apply AI-driven V-Reversal SL/TP1/TP2 geometry when ATR is available
        if (signal.entryPrice > 0 && signal.indicators?.atr14 > 0) {
          const slDist = signal.indicators.atr14 * vp.slAtrMult;
          signal.stopLoss = action === 'LONG' ? signal.entryPrice - slDist : signal.entryPrice + slDist;
          signal.takeProfit1 = action === 'LONG' ? signal.entryPrice + slDist * vp.tp1R : signal.entryPrice - slDist * vp.tp1R;
          signal.takeProfit2 = action === 'LONG' ? signal.entryPrice + slDist * vp.tp2R : signal.entryPrice - slDist * vp.tp2R;
          signal.takeProfit = signal.takeProfit1;
          signal.isDualTp = true;
          signal.noFixedTp = false;
        }
        logger.info(`⚡ [AI V-REVERSAL CARVE-OUT] ${signal.symbol} ${action} bypassed ${directives.regime} ban: ${vRevCheck.reason} (Risk: ${vp.riskMultiplier}x, SL: ${vp.slAtrMult}x ATR, TP1: +${vp.tp1R}R, TP2: +${vp.tp2R}R)`);
      } else {
        return {
          category: 'DIRECTIONAL_BAN',
          reason: `🛑 Blocked by Sim Lab Directional Ban: ${action} is currently prohibited (${directives.regime || 'REGIME'}).`,
        };
      }
    }

    // 2. 15m AI Shield Trap Cool-Off
    const lock = this.getActiveTrapCoolOff(signal.symbol, action);
    if (lock.locked) {
      return {
        category: lock.trapCategory || 'RISK_GUARD',
        reason: `🛑 Blocked by 15m AI Shield Trap Cool-Off: ${lock.trapCategory} (${lock.reason}) — ${lock.remainingMinutes}m remaining.`,
      };
    }

    // 3. Rolling-Window Anti-Overfitting, Pure Freshness Gate & Fast SMA Retest Gate
    try {
      const { getLastSyncedBundle, getPairRollingDirectives } = require('../pipeline/sim-consumer');
      const b = getLastSyncedBundle();
      const rwDirectives = b?.rollingWindowDirectives;
      const pairRolling = getPairRollingDirectives(signal.symbol);

      if (rwDirectives?.active) {
        if (rwDirectives?.quarantinedPairs?.includes(signal.symbol) || (pairRolling && pairRolling.wfe < 0.50)) {
          const wfeVal = pairRolling?.wfe != null ? pairRolling.wfe.toFixed(2) : '< 0.50';
          return {
            category: 'RISK_GUARD',
            reason: `🛑 Blocked by Rolling-Window Anti-Overfitting Protocol: ${signal.symbol} Walk-Forward Efficiency (WFE ${wfeVal} < 0.50) degraded. Quarantined from live execution.`,
          };
        }

        const { getActiveStrategy, getSimPairDirective } = require('../strategy/manager');
        const activeStrat = getActiveStrategy();
        const pairDir = typeof getSimPairDirective === 'function' ? getSimPairDirective(signal.symbol) : undefined;
        if (activeStrat?.layer1?.fastSmaRetestEnabled && pairRolling) {
          // Trend-adaptive freshness gate: 0 from Sim Lab alpha-bundle means confirmed trend (unlimited continuation retests)
          const rawMaxBars = (pairRolling as any).maxBarsSinceCross ?? (pairDir as any)?.maxBarsSinceCross ?? activeStrat?.layer1?.maxBarsSinceCrossover ?? 24;
          const maxBars = Number(rawMaxBars);
          const barsSinceCross = (typeof pairRolling.barsSinceCross === 'number')
            ? pairRolling.barsSinceCross
            : (pairDir?.barsSinceCross);
          if (maxBars > 0 && typeof barsSinceCross === 'number' && barsSinceCross > maxBars) {
            return {
              category: 'RISK_GUARD',
              reason: `🛑 Blocked by Robust Island Pure Freshness Gate: ${signal.symbol} trend age is ${barsSinceCross} bars (> ${maxBars} bars limit). Awaiting fresh crossover cycle.`,
            };
          }

          // Dynamic ADX Chop Gate: AI Brain adaptive calibration within [24.0, 26.5], defaulting to 25.0 Sweet-Spot cap
          const rawAdxGate = Number((pairRolling as any).adxGate ?? (pairDir as any)?.adxGate ?? 0);
          const adxGate = this.getEffectiveAdxGate(signal.symbol, rawAdxGate);
          const adxObs = Number(signal.indicators?.adx14 ?? (pairRolling as any).adxObserved ?? (pairDir as any)?.adxObserved ?? 0);
          if (adxGate > 0 && adxObs > 0 && adxObs < adxGate) {
            return {
              category: 'RISK_GUARD',
              reason: `🛑 Blocked by Dynamic ADX Regime Gate: ${signal.symbol} ADX ${adxObs.toFixed(1)} < ${adxGate.toFixed(1)} (chop suppressed).`,
            };
          }

          // Live fresh #8_ATR_0.45x retest check using live bar/price + Sim Lab Fast SMA
          const liveTolPct = Number((pairRolling as any).retestTolPct ?? (pairDir as any)?.retestTolPct ?? activeStrat.layer1.fastSmaRetestTolerancePct ?? 0.35);
          const fastSma = Number(signal.indicators?.smaFast || pairRolling.currentFastSma || 0);
          const livePx = Number(signal.entryPrice || 0);
          const liveDistPct = (fastSma > 0 && livePx > 0) ? Math.abs((livePx - fastSma) / fastSma) * 100 : null;
          const retestPass = liveDistPct !== null
            ? liveDistPct <= liveTolPct
            : (action === 'LONG' ? pairRolling.priceRetestLong : pairRolling.priceRetestShort);
          if (retestPass === false) {
            const dist = liveDistPct !== null ? `${liveDistPct.toFixed(2)}%` : (pairRolling.priceVsFastSmaPct !== undefined ? `${pairRolling.priceVsFastSmaPct.toFixed(2)}%` : 'unconfirmed');
            return {
              category: 'RISK_GUARD',
              reason: `🛑 Blocked by Robust Island Fast SMA Retest Gate: ${signal.symbol} ${action} price extended from Fast SMA(${pairRolling.fastPeriod}) (${dist} away, tol ±${liveTolPct}%). Waiting for dynamic trampoline retest.`,
            };
          }
        }
      }
    } catch {}

    // 4. Sim Lab Macro News Freeze & Pair Directives
    try {
      const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
      const b = getLastSyncedBundle();
      if (typeof b?.macro?.nearestNewsMinutes === 'number' && b.macro.nearestNewsMinutes <= 30 && b.macro.nearestNewsMinutes >= -15) {
        return {
          category: 'MACRO_NEWS_WHIPSAW',
          reason: `🛑 Blocked by Sim Lab Macro News Freeze: Event "${b.macro.nearestNewsTitle || 'High-Impact USD Announcement'}" in ${b.macro.nearestNewsMinutes}m. Trading halted.`,
        };
      }
      const { getSimPairDirective } = require('../strategy/manager');
      const simDir = getSimPairDirective(signal.symbol);
      if (simDir?.coolOffActive && (!simDir.bannedSide || simDir.bannedSide === 'BOTH' || simDir.bannedSide === action)) {
        return {
          category: simDir.bannedSide === action ? 'DIRECTIONAL_BAN' : 'RISK_GUARD',
          reason: `🛑 Blocked by Sim Lab Pair Directives: ${simDir.reason || 'Automated Fleet Cooldown active'}.`,
        };
      }
    } catch {}

    return null;
  }

  public validateSignal(
    signal: StandaloneSignal,
    aiEval: AIBrainEvaluation,
    accountEquity: number,
    availableMargin: number,
    currentAllocatedUsd: number,
    openPositionsCount = 0,
  ): RiskValidationResult {
    const directives = standaloneEngine.getDirectives();
    const action = signal.action;
    let isCounterTrendTrade = false;

    // ── 0. Basic Sanity Check ──────────────────────────────────────────────────
    if (action !== 'LONG' && action !== 'SHORT') {
      return this.reject('Signal action is HOLD or unspecified', directives, accountEquity, availableMargin);
    }

    // ── 0b. 15-Minute AI Shield Directional Trap Cool-Off ─────────────────────
    const lock = this.getActiveTrapCoolOff(signal.symbol, action);
    if (lock.locked) {
      const reason = `🛑 Blocked by 15m AI Shield Trap Cool-Off: ${lock.trapCategory} (${lock.reason}) — ${lock.remainingMinutes}m remaining.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    // ── 0c. Rolling-Window Anti-Overfitting Walk-Forward Gate ────────────────
    try {
      const { getLastSyncedBundle, getPairRollingDirectives } = require('../pipeline/sim-consumer');
      const b = getLastSyncedBundle();
      const rwDirectives = b?.rollingWindowDirectives;
      const pairRolling = getPairRollingDirectives(signal.symbol);

      if (rwDirectives?.active) {
        if (rwDirectives?.quarantinedPairs?.includes(signal.symbol) || (pairRolling && pairRolling.wfe < 0.50)) {
          const wfeVal = pairRolling?.wfe != null ? pairRolling.wfe.toFixed(2) : '< 0.50';
          const reason = `🛑 Blocked by Rolling-Window Anti-Overfitting Protocol: ${signal.symbol} Walk-Forward Efficiency (WFE ${wfeVal} < 0.50) degraded. Quarantined from live execution.`;
          logger.warn(`[Risk Guard] ${reason}`);
          return this.reject(reason, directives, accountEquity, availableMargin);
        }

        // Confluence Gate: Fast dynamic SMA momentum alignment
        if (pairRolling && pairRolling.smaAlignment !== 'NEUTRAL') {
          const isOpposingLong = action === 'LONG' && pairRolling.smaAlignment === 'BEARISH';
          const isOpposingShort = action === 'SHORT' && pairRolling.smaAlignment === 'BULLISH';
          if (isOpposingLong || isOpposingShort) {
            const sigConfidence = signal.confidence || aiEval.confidenceScore || 0;
            if (sigConfidence < 75) {
              const reason = `🛑 Blocked by Rolling-Window Confluence Sentinel: Dynamic SMA(${pairRolling.fastPeriod}/${pairRolling.slowPeriod}) alignment is ${pairRolling.smaAlignment}, opposing ${action} with moderate confidence (${sigConfidence}% < 75%).`;
              logger.warn(`[Risk Guard] ${reason}`);
              return this.reject(reason, directives, accountEquity, availableMargin);
            }
            isCounterTrendTrade = true;
            logger.info(`⚖️ [Risk Guard] ${signal.symbol} Dynamic SMA(${pairRolling.fastPeriod}/${pairRolling.slowPeriod}) opposes ${action}, but strong conviction (${sigConfidence}% >= 75%) permits execution with 0.5x margin dampener.`);
          }
        }

        // Pre-Trade Retest Gate: Fast Robust Island SMA Retest & Pure Freshness Mandate (Option A)
        const { getActiveStrategy, getSimPairDirective } = require('../strategy/manager');
        const activeStrat = getActiveStrategy();
        const pairDir = typeof getSimPairDirective === 'function' ? getSimPairDirective(signal.symbol) : undefined;
        if (activeStrat?.layer1?.fastSmaRetestEnabled && pairRolling) {
          // 1. Pure Freshness Mandate: Hard Veto if barsSinceCross > maxBars (default <= 4)
          const maxBars = activeStrat?.layer1?.maxBarsSinceCrossover ?? 4;
          const barsSinceCross = (typeof pairRolling.barsSinceCross === 'number')
            ? pairRolling.barsSinceCross
            : (pairDir?.barsSinceCross);

          if (typeof barsSinceCross === 'number' && barsSinceCross > maxBars) {
            const reason = `🛑 Blocked by Robust Island Pure Freshness Gate: ${signal.symbol} trend age is ${barsSinceCross} bars (> ${maxBars} bars limit). Awaiting fresh crossover cycle.`;
            logger.warn(`[Risk Guard] ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }

          // 2. Strict Fast SMA Retest Tolerance (±0.35% trampoline)
          const isLong = action === 'LONG';
          const isShort = action === 'SHORT';
          const retestPass = isLong ? pairRolling.priceRetestLong : pairRolling.priceRetestShort;
          
          if (retestPass === false) {
            const tol = activeStrat.layer1.fastSmaRetestTolerancePct ?? 0.35;
            const dist = pairRolling.priceVsFastSmaPct !== undefined ? `${pairRolling.priceVsFastSmaPct.toFixed(2)}%` : 'unconfirmed';
            const reason = `🛑 Blocked by Robust Island Fast SMA Retest Gate: ${signal.symbol} ${action} price extended from Fast SMA(${pairRolling.fastPeriod}) (${dist} away, tol ±${tol}%). Waiting for dynamic trampoline retest.`;
            logger.warn(`[Risk Guard] ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          } else {
            logger.info(`🎯 [Risk Guard] ${signal.symbol} Fast SMA Pullback Retest CONFIRMED by Sim Lab Alpha Bundle for ${action} (age: ${barsSinceCross ?? 'fresh'} bars).`);
          }
        }
      }
    } catch {}

    const { superchargeClient } = require('../simlab/supercharge-client');
    const isSupercharged = superchargeClient.isActive() || directives.source === 'SIMLAB_SUPERCHARGED';

    if (isSupercharged) {

      // Check Sim Lab Macro News Freeze
      try {
        const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
        const b = getLastSyncedBundle();
        if (typeof b?.macro?.nearestNewsMinutes === 'number' && b.macro.nearestNewsMinutes <= 30 && b.macro.nearestNewsMinutes >= -15) {
          const reason = `🛑 Blocked by Sim Lab Macro News Freeze: Event "${b.macro.nearestNewsTitle || 'High-Impact USD Announcement'}" in ${b.macro.nearestNewsMinutes}m. Trading halted.`;
          logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
          return this.reject(reason, directives, accountEquity, availableMargin);
        }
      } catch {}

      // Check Sim Lab Pair Directive Cooldowns & Banned Sides
      try {
        const { getSimPairDirective } = require('../strategy/manager');
        const simDir = getSimPairDirective(signal.symbol);
        if (simDir?.coolOffActive) {
          if (!simDir.bannedSide || simDir.bannedSide === 'BOTH' || simDir.bannedSide === action) {
            const reason = `🛑 Blocked by Sim Lab Pair Directives: ${simDir.reason || 'Automated Fleet Cooldown active'}.`;
            logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }
        }

        // Check Kronos Financial Foundation Multi-Shield Directives
        if (simDir?.kronosForecast) {
          const kf = simDir.kronosForecast;
          // 1. Falling Knife Shield for Longs
          if (action === 'LONG' && kf.knifeRiskScore >= 0.70) {
            const reason = `🔪 Blocked by Kronos Falling Knife Shield: Neural down-tail probability is ${(kf.knifeRiskScore * 100).toFixed(0)}% (Expected Return: ${kf.expectedReturnPct.toFixed(2)}%). Entry vetoed.`;
            logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }
          // 2. Runaway Melt-Up Shield for Shorts
          if (action === 'SHORT' && kf.meltUpRiskScore && kf.meltUpRiskScore >= 0.70) {
            const reason = `🚀 Blocked by Kronos Runaway Melt-Up Shield: Squeeze impulse velocity is ${(kf.meltUpRiskScore * 100).toFixed(0)}% (Expected Return: +${kf.expectedReturnPct.toFixed(2)}%). Entry vetoed.`;
            logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }
          // 3. Entropy Chop Gate
          if ((kf.entropyScore && kf.entropyScore >= 0.68) || simDir.confidenceSizing?.entropyState === 'HIGH_ENTROPY_CHOP') {
            const reason = `🌪️ Blocked by Kronos Entropy Chop Gate: High market randomness (${((kf.entropyScore || 0.7) * 100).toFixed(0)}%) suppresses entry to preserve capital.`;
            logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }

          // 4. Adopt Optimal Limit Entry from Kronos (Passive Maker Offset Only)
          // Strict Invariant: Kronos NEVER touches Take-Profit (TP) or Stop-Loss (SL)!
          // Robust Island Champion V3 architecture (Entry #1 Retest, Fast SMA Trail, and Exit #3 Dynamic Gap Harvest) is 100% sovereign.
          if (simDir.optimalEntry?.limitPrice && simDir.optimalEntry.limitPrice > 0) {
            signal.limitPrice = simDir.optimalEntry.limitPrice;
            signal.entryPrice = simDir.optimalEntry.limitPrice;
          }

          // 5. Check Capital Routing: Exclusive Funneling to Top 10 Most Predictable Assets
          if (simDir.capitalRouting) {
            const isHighConviction = (aiEval.confidenceScore ?? 0) >= 85;
            if (!simDir.capitalRouting.isRouted && !isHighConviction) {
              const reason = `🛑 Blocked by Capital Routing Gate: ${signal.symbol} is rank #${simDir.capitalRouting.rank} outside Top 10 predictable pairs. Capital funneled exclusively to top predictable assets.`;
              logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
              return this.reject(reason, directives, accountEquity, availableMargin);
            }
            if (!simDir.capitalRouting.isRouted && isHighConviction) {
              logger.info(
                `✨ [Risk Guard] ${signal.symbol} (Rank #${simDir.capitalRouting.rank}) granted High-Conviction Exemption ` +
                `(${aiEval.confidenceScore}% confidence >= 85%) through Capital Routing Gate.`
              );
            }
          }

          // 6. Check Lead-Lag Alpha: Front-Running via BTC Impulse Forecasts
          if (simDir.leadLagAlpha && simDir.leadLagAlpha.impulseDetected) {
            const lla = simDir.leadLagAlpha;
            if (lla.action === action) {
              logger.info(
                `⚡ [Risk Guard - Lead-Lag Alpha] Authorizing early breakout for ${signal.symbol} ` +
                `via BTC impulse (+${lla.leaderExpectedReturnPct.toFixed(2)}%). Confidence Bonus: +${lla.frontRunConfidenceBonus}pts.`
              );
              if (aiEval.confidenceScore) {
                aiEval.confidenceScore = Math.min(99, aiEval.confidenceScore + lla.frontRunConfidenceBonus);
              }
            }
          }
        }
      } catch {}

      // Check Institutional Liquidity Depth Screening ($4M Min Clusters per Pillar 3)
      try {
        const { getSimPairDirective } = require('../strategy/manager');
        const simDir = getSimPairDirective(signal.symbol);
        const clusters = simDir?.orderflow?.liquidationClusters;
        if (clusters) {
          const totalDepth = (clusters.longLiquidationUsd || 0) + (clusters.shortLiquidationUsd || 0);
          const PRIMARY_MAJORS = ['BTC/USD', 'ETH/USD', 'SOL/USD'];
          if (totalDepth > 0 && totalDepth < 4_000_000 && !PRIMARY_MAJORS.includes(signal.symbol)) {
            if (aiEval.confidenceScore < 85) {
              const reason = `🛑 Institutional Liquidity Gate: Total cluster depth ($${(totalDepth / 1e6).toFixed(2)}M) is below institutional threshold ($4M) and score (${aiEval.confidenceScore}) < 85.`;
              logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
              return this.reject(reason, directives, accountEquity, availableMargin);
            }
          }
        }
      } catch {}

      // Quantum Einsteinian Microstructure & Hoax Collapse Check
      try {
        const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
        const { getSimPairDirective } = require('../strategy/manager');
        const b = getLastSyncedBundle();
        const simDir = getSimPairDirective(signal.symbol);
        const qMicro = (simDir as any)?.quantumMicrostructure;
        const of = simDir?.orderflow;

        if (b?.quantumDirectives?.active || qMicro) {
          const cvdTrend = of?.cvdTrend;
          const imb = of?.orderflowImbalancePct;
          const tbr = (of as any)?.takerBuyRatio;
          
          // Hard veto if fake gravity well detected or adverse hoax collapse
          const isBearishHoax = action === 'LONG' && (
            qMicro?.isFakeGravityWell ||
            qMicro?.isHoaxCollapse ||
            cvdTrend === 'SELL' ||
            cvdTrend === 'STRONG_SELL' ||
            (typeof imb === 'number' && imb < -25) ||
            (typeof tbr === 'number' && tbr < 0.44)
          );

          const isBullishHoax = action === 'SHORT' && (
            qMicro?.isFakeGravityWell ||
            qMicro?.isHoaxCollapse ||
            cvdTrend === 'BUY' ||
            cvdTrend === 'STRONG_BUY' ||
            (typeof imb === 'number' && imb > 25) ||
            (typeof tbr === 'number' && tbr > 0.56)
          );

          if (isBearishHoax) {
            const reason = `🛑 Blocked by Quantum Microstructure Guard: Bearish Hoax Collapse on ${signal.symbol}. Bid mass evaporated with net negative CVD (${cvdTrend || 'SELL'}) and seller dominance.`;
            logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }
          if (isBullishHoax) {
            const reason = `🛑 Blocked by Quantum Microstructure Guard: Bullish Hoax Collapse / Squeeze on ${signal.symbol}. Ask mass evaporated with net positive CVD (${cvdTrend || 'BUY'}) and buyer dominance.`;
            logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }
        }
      } catch {}
    }

    // ── 1. Asymmetric Regime Directional Hurdle Gate ───────────────────────────
    const COUNTER_TREND_CONFIDENCE_HURDLE = 85;

    const isBearRegime = Boolean(
      (directives.regime && (directives.regime.includes('BEAR') || directives.regime.includes('DUMP') || String(directives.notes || '').includes('SHORT ONLY')))
    );

    if (isBearRegime && action === 'LONG') {
      isCounterTrendTrade = true;
      if (aiEval.confidenceScore < COUNTER_TREND_CONFIDENCE_HURDLE) {
        const reason = `🛑 [ASYMMETRIC REGIME HURDLE] Counter-trend LONG under ${directives.regime || 'BEARISH'} requires elevated confidence (>= ${COUNTER_TREND_CONFIDENCE_HURDLE}%). Current score (${aiEval.confidenceScore}%) is insufficient.`;
        logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
        return this.reject(reason, directives, accountEquity, availableMargin);
      }
      logger.info(`✨ [Risk Guard] ${signal.symbol} Counter-trend LONG authorized under ${directives.regime} with elevated confidence (${aiEval.confidenceScore}% >= ${COUNTER_TREND_CONFIDENCE_HURDLE}%). Sizing damped to 0.5x.`);
    }

    // ── 2. Rejection Wick Tolerance Check ──────────────────────────────────────
    const wickTolerance = directives.bullTrapUpperWickPct || 50;
    if (action === 'LONG' && (signal.indicators?.upperWickPct ?? 0) > wickTolerance) {
      const reason = `🛑 Rejection Wick Trap: Upper wick ${signal.indicators!.upperWickPct.toFixed(1)}% exceeds max tolerance of ${wickTolerance}%.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    if (action === 'SHORT' && (signal.indicators?.lowerWickPct ?? 0) > wickTolerance) {
      const reason = `🛑 Rejection Wick Trap: Lower wick ${signal.indicators!.lowerWickPct.toFixed(1)}% exceeds max tolerance of ${wickTolerance}%.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    // ── 2b. Pullback Candle Confirmation & Falling Knife Guard ─────────────────
    if (action === 'LONG' && signal.indicators?.candleColor === 'RED' && (signal.indicators?.lowerWickPct ?? 0) < 25) {
      const reason = `🛑 Falling Knife Guard: Active 15m candle is red without buyer absorption (lower wick ${(signal.indicators?.lowerWickPct ?? 0).toFixed(1)}% < 25%). Waiting for green reversal candle.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }
    if (action === 'SHORT' && signal.indicators?.candleColor === 'GREEN' && (signal.indicators?.upperWickPct ?? 0) < 25) {
      const reason = `🛑 Rocket Knife Guard: Active 15m candle is green without seller absorption (upper wick ${(signal.indicators?.upperWickPct ?? 0).toFixed(1)}% < 25%). Waiting for red reversal candle.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    // ── 3. Dynamic Score Floor & AI Confirmation Check ─────────────────────────
    let pairGateOverride: number | undefined;
    try {
      const { getPairOverrides } = require('../strategy/manager');
      pairGateOverride = getPairOverrides(signal.symbol)?.minConfidenceGate;
    } catch {}
    const scoreFloor = pairGateOverride || directives.scoreFloor || 80;
    if (aiEval.confidenceScore < scoreFloor) {
      const reason = `🛑 Confidence score ${aiEval.confidenceScore} is below active score floor (${scoreFloor}). [${aiEval.provider}]`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    if (!aiEval.confirmed) {
      const reason = `🛑 AI Brain (${aiEval.provider}) rejected trade: ${aiEval.reasoning}`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    // ── 3b. Emergency Market Cooling / News Shockwave Guard ───────────────────
    try {
      const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
      const b = getLastSyncedBundle();
      if (b?.macro?.marketCoolingActive) {
        const reason = `🛑 Market Cooling Active: Sim Lab emergency news or shockwave freeze (${b.macro.coolingReason || 'High volatility shockwave'}). Trading halted.`;
        logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
        return this.reject(reason, directives, accountEquity, availableMargin);
      }

      // ── Directional Regime Ban & Empirical Pair Quarantine Guard ──
      const normSym = signal.symbol.replace('-', '/').toUpperCase();
      const pairDir = b?.pairDirectives?.[signal.symbol] || b?.pairDirectives?.[normSym];
      if (pairDir) {
        if (pairDir.bannedSide === 'BOTH' || pairDir.probationActive || pairDir.shadowModeOnly) {
          const reason = `🛑 [QUANT QUARANTINE] ${signal.symbol} is quarantined to Paper Shadow Simulation: ${pairDir.reason || 'Persistent negative expectancy'}. Order blocked.`;
          logger.warn(`[Risk Guard] ${reason}`);
          return this.reject(reason, directives, accountEquity, availableMargin);
        } else if (pairDir.bannedSide === action) {
          const reason = `🛑 [PAIR BAN] Direction ${action} is banned for ${signal.symbol} by Sim Lab directive: ${pairDir.reason || 'Restricted'}.`;
          logger.warn(`[Risk Guard] ${reason}`);
          return this.reject(reason, directives, accountEquity, availableMargin);
        }
      }

      const isBullRegime = b?.macro?.regime === 'RISK_ON_BETA' || b?.macro?.regime === 'TRENDING_BULL' || b?.macro?.marketBias === 'BULLISH';
      if (action === 'SHORT' && isBullRegime) {
        isCounterTrendTrade = true;
        if (aiEval.confidenceScore < COUNTER_TREND_CONFIDENCE_HURDLE) {
          const reason = `🛑 [ASYMMETRIC REGIME HURDLE] Counter-trend SHORT under ${b?.macro?.regime || 'RISK_ON_BETA'} requires elevated confidence (>= ${COUNTER_TREND_CONFIDENCE_HURDLE}%). Current score (${aiEval.confidenceScore}%) is insufficient.`;
          logger.warn(`[Risk Guard] ${reason}`);
          return this.reject(reason, directives, accountEquity, availableMargin);
        }
        logger.info(`✨ [Risk Guard] ${signal.symbol} Counter-trend SHORT authorized under ${b?.macro?.regime || 'RISK_ON_BETA'} with elevated confidence (${aiEval.confidenceScore}% >= ${COUNTER_TREND_CONFIDENCE_HURDLE}%). Sizing damped to 0.5x.`);
      }

      // Fleet Quarantine Directive Check from Sim Lab
      if (b?.quarantineDirectives && b.quarantineDirectives[normSym]) {
        const q = b.quarantineDirectives[normSym];
        if (q.quarantinedUntil && Date.now() < q.quarantinedUntil) {
          const remMin = Math.ceil((q.quarantinedUntil - Date.now()) / 60000);
          const reason = `🛑 Blocked by Sim Lab Fleet Quarantine: ${normSym} is quarantined for ${remMin}m (${q.reason || 'Post-stop toxic flow'}). Order blocked.`;
          logger.warn(`[Risk Guard] ${reason}`);
          return this.reject(reason, directives, accountEquity, availableMargin);
        }
      }
    } catch {}

    // ── 3c. Concurrent & Directional Basket Caps ──────────────────────────────
    let simLabBundle: any = null;
    try {
      const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
      simLabBundle = getLastSyncedBundle();
    } catch {}
    const activeDirectives: any = directives || simLabBundle;

    const clientMaxOpen = Number((config as any).MAX_OPEN_POSITIONS);
    const maxOpenPositions = (clientMaxOpen > 0) ? clientMaxOpen : 2;
    if (openPositionsCount >= maxOpenPositions) {
      const reason = `🛑 Max Concurrent Positions Reached: Active open positions (${openPositionsCount}) >= configured limit (${maxOpenPositions}). Order rejected.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    let sameDirCount = 0;
    let sameDirMargin = 0;
    try {
      const { tradeExecutor } = require('../trades/executor');
      const open = tradeExecutor.getOpenTrades();
      for (const t of open) {
        if (t.action === action) {
          sameDirCount++;
          sameDirMargin += (t.allocatedUsd || 0);
        }
      }
    } catch {}

    if (sameDirCount >= maxOpenPositions) {
      const reason = `🛑 Directional Basket Cap Reached: Maximum ${maxOpenPositions} concurrent ${action} positions active. New ${action} for ${signal.symbol} blocked for portfolio diversification.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    // ── 4. Budget & Allocation Ceiling ─────────────────────────────────────────
    // Live capital guard & Dynamic Budget Ceiling:
    // 1. If user set BUDGET_USD > 0 and accountEquity > 0:
    //    Gracefully clamp to min(config.BUDGET_USD, accountEquity) if budget ceiling is higher than real balance.
    // 2. If user left BUDGET_USD <= 0 or unset:
    //    Automatically authorize 100% of available on-chain account equity (or availableMargin) instead of locking.
    const effectiveBudget = (accountEquity > 0)
      ? (config.BUDGET_USD > 0 ? Math.min(config.BUDGET_USD, accountEquity) : accountEquity)
      : (config.BUDGET_USD > 0 ? config.BUDGET_USD : Math.max(0, availableMargin));

    if (effectiveBudget <= 0) {
      const reason = `🛑 Budget Locked: Both configured trading budget and available account equity are $0.00. Deposit collateral before live trading.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    const userConfiguredMaxPos = Number((config as any).MAX_POSITION_USD);
    const maxDirMargin = (userConfiguredMaxPos > 0)
      ? Math.max(userConfiguredMaxPos, effectiveBudget)
      : effectiveBudget;
    if (sameDirMargin >= maxDirMargin) {
      const reason = `🛑 Directional Margin Ceiling Reached: Total ${action} margin deployed is $${sameDirMargin.toFixed(2)} (>= $${maxDirMargin.toFixed(2)} limit). New ${action} blocked to prevent correlated beta cascade.`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }
    const maxBudget = effectiveBudget;
    if (currentAllocatedUsd >= maxBudget) {
      const reason = `🛑 Budget Exhausted: Currently deployed $${currentAllocatedUsd.toFixed(2)} reaches max budget $${maxBudget.toFixed(2)} (Configured: $${config.BUDGET_USD.toFixed(2)}, Real Equity: $${accountEquity.toFixed(2)}).`;
      logger.warn(`[Risk Guard] ${signal.symbol} — ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    // Size this trade: default 30% of remaining budget scaled by Sim Lab macro risk multiplier (0.5x to 1.2x)
    let macroMultiplier = 1.0;
    if (simLabBundle && typeof simLabBundle.macro?.riskMultiplier === 'number') {
      macroMultiplier = Math.max(0.5, Math.min(1.2, simLabBundle.macro.riskMultiplier));
    }

    const remainingBudget = Math.max(0, maxBudget - currentAllocatedUsd);
    // User Max Position: Strictly governed by config.MAX_POSITION_USD or config.MAX_ALLOC_PCT
    const clientMaxPos = Number((config as any).MAX_POSITION_USD);
    const userMaxPosUsd = (clientMaxPos > 0)
      ? Math.min(clientMaxPos, remainingBudget)
      : ((config.MAX_ALLOC_PCT && config.MAX_ALLOC_PCT > 0)
          ? Math.min(remainingBudget, Number((maxBudget * (config.MAX_ALLOC_PCT / 100)).toFixed(2)))
          : remainingBudget);

    const normSym = signal.symbol.toUpperCase().replace('-', '/');
    const pairDir = activeDirectives?.pairDirectives?.[normSym] || activeDirectives?.pairDirectives?.[signal.symbol];

    // Probation / Sandbox Protection:
    if (pairDir?.assignedTier === 'TIER_3_PROBATION' || pairDir?.tierAllocPct === 0) {
      const reason = `🛑 Tier 3 Probation: ${signal.symbol} is quarantined in paper shadow mode. Live allocation is 0%.`;
      logger.warn(`[Risk Guard] ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }
    if (pairDir?.shadowModeOnly || (pairDir?.sandboxTradesRemaining || 0) > 0) {
      const reason = `🧪 Sandbox Shadow Mode: ${signal.symbol} has ${pairDir?.sandboxTradesRemaining || 3} trial trades remaining. Live execution held.`;
      logger.info(`[Risk Guard] ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    const isReversalLoop = signal.strategyName === 'Robust Island SMA Reversal Loop';
    
    // Dynamic minimum margin based on user settings and remaining budget
    const configuredMinMargin = Number((config as any).MIN_POSITION_USD);
    const minMarginFloor = (configuredMinMargin > 0)
      ? Math.min(configuredMinMargin, remainingBudget)
      : ((config.MIN_ALLOC_PCT && config.MIN_ALLOC_PCT > 0)
          ? Math.min(userMaxPosUsd, Number((maxBudget * (config.MIN_ALLOC_PCT / 100)).toFixed(2)))
          : Math.min(userMaxPosUsd, Math.max(1.0, Number((maxBudget * 0.20).toFixed(2)))));

    const clientMinPosUsd = isReversalLoop
      ? ((signal as any).customMarginUsd || minMarginFloor)
      : minMarginFloor;

    let stratMinMargin = Math.min(userMaxPosUsd, clientMinPosUsd);

    let targetAllocUsd: number;
    if (isReversalLoop) {
      targetAllocUsd = Math.min((signal as any).customMarginUsd || stratMinMargin, remainingBudget);
    } else {
      // Dynamic Sizing: Sized between stratMinMargin and userMaxPosUsd based on signal confidence
      const confScore = signal.confidence || 75;
      const baseGate = activeDirectives?.strategy?.layer5?.minConfidenceGate || 70;
      const confFactor = Math.min(1.0, Math.max(0.0, (confScore - baseGate) / Math.max(10, 100 - baseGate)));
      
      const allocRange = Math.max(0, userMaxPosUsd - stratMinMargin);
      targetAllocUsd = Number((stratMinMargin + (confFactor * allocRange)).toFixed(2));

      // Macro multiplier scaling if available
      if (macroMultiplier !== 1.0) {
        targetAllocUsd = Number((targetAllocUsd * macroMultiplier).toFixed(2));
      }
    }

    // STRICT USER BOUNDS:
    // 1. Never below stratMinMargin (user's sovereign min setting)
    // 2. Never above userMaxPosUsd (user's sovereign max setting)
    // 3. Never above remainingBudget (budget ceiling)
    targetAllocUsd = Math.max(stratMinMargin, Math.min(targetAllocUsd, userMaxPosUsd, remainingBudget));

    if (targetAllocUsd < stratMinMargin) {
      const reason = `🛑 Remaining budget ($${remainingBudget.toFixed(2)}) is insufficient for minimum margin allocation of $${stratMinMargin.toFixed(2)} (allocated: $${targetAllocUsd.toFixed(2)}).`;
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    // Adaptive Leverage Sovereign Clamp:
    // Client enforces sovereign minLeverage (default 10x) and maxLeverage (default 15x)
    // User configuration is authoritative floor: external directives cannot lower leverage below effectiveMinLev
    // (bounded only by exchange maximum leverage)
    const marketAuth = AUTHORITATIVE_DECIBEL_MARKETS[normSym];
    const exchangeMaxLev = marketAuth?.maxLeverage || 20;

    const clientMinLev = typeof (config as any).MIN_LEVERAGE === 'number' && (config as any).MIN_LEVERAGE > 0
      ? (config as any).MIN_LEVERAGE
      : 10;
    const clientMaxLev = Math.max(
      clientMinLev,
      typeof (config as any).MAX_LEVERAGE === 'number' && (config as any).MAX_LEVERAGE > 0
        ? (config as any).MAX_LEVERAGE
        : 15
    );

    const effectiveMinLev = Math.min(clientMinLev, exchangeMaxLev);
    const effectiveMaxLev = Math.min(clientMaxLev, exchangeMaxLev);

    const simLabSuggestedLev = pairDir?.confidenceSizing?.recommendedLeverage || pairDir?.maxLeverage || signal.suggestedLeverage || activeDirectives?.strategy?.leverage || effectiveMinLev;
    const candidateLev = Math.max(effectiveMinLev, Math.min(simLabSuggestedLev, effectiveMaxLev));
    let leverage = Math.min(candidateLev, exchangeMaxLev);
    // External pair directives cannot suppress leverage below effectiveMinLev!
    if (pairDir?.maxLeverage && pairDir.maxLeverage > 0) {
      leverage = Math.max(effectiveMinLev, Math.min(leverage, Math.min(pairDir.maxLeverage, exchangeMaxLev)));
    }

    // ── Risk-Parity Hard Cap: Maximum Dollar Loss at Stop Loss (UNCONDITIONAL) ──
    const entryPrice = signal.entryPrice || signal.limitPrice || (signal as any).suggestedEntry || 0;
    const stopLossPrice = signal.stopLoss || (signal as any).suggestedStopLoss || 0;
    const rawSlDistPct = (entryPrice > 0 && stopLossPrice > 0)
      ? Math.abs(entryPrice - stopLossPrice) / entryPrice
      : 0.02;
    const bufferedSlDistPct = rawSlDistPct + 0.0030; // 30 bps slippage & taker fee buffer

    // Client Settings Page Sovereignty:
    // Respects user's configured MAX_RISK_PER_TRADE_PCT (up to 50%) and BUDGET_USD / accountEquity
    const userRiskPct = (typeof config.MAX_RISK_PER_TRADE_PCT === 'number' && config.MAX_RISK_PER_TRADE_PCT > 0)
      ? Math.min(Math.max(config.MAX_RISK_PER_TRADE_PCT, 0.5), 50.0)
      : 30.0;

    const effectiveCapitalBase = accountEquity > 0
      ? (config.BUDGET_USD > 0 ? Math.min(config.BUDGET_USD, accountEquity) : accountEquity)
      : Math.max(0, Number(config.BUDGET_USD) || 0);

    let userAuthorizedLossCeiling = Number((effectiveCapitalBase * (userRiskPct / 100)).toFixed(2));

    // If explicit MAX_LOSS_PER_TRADE_USD is set in config, respect it
    if (typeof (config as any).MAX_LOSS_PER_TRADE_USD === 'number' && (config as any).MAX_LOSS_PER_TRADE_USD > 0) {
      userAuthorizedLossCeiling = (config as any).MAX_LOSS_PER_TRADE_USD;
    }

    if (bufferedSlDistPct > 0 && leverage > 0) {
      const projectedLossAtAlloc = targetAllocUsd * bufferedSlDistPct * leverage;

      if (userAuthorizedLossCeiling > 0 && projectedLossAtAlloc > userAuthorizedLossCeiling) {
        const safeAlloc = Math.floor((userAuthorizedLossCeiling / (bufferedSlDistPct * leverage)) * 100) / 100;
        if (safeAlloc >= stratMinMargin) {
          logger.info(
            `🛡️ [RISK PARITY CAP] ${signal.symbol} — Allocation capped from $${targetAllocUsd.toFixed(2)} to $${safeAlloc.toFixed(2)} ` +
            `to guarantee max SL loss is strictly ≤ $${userAuthorizedLossCeiling.toFixed(2)} (${(bufferedSlDistPct * 100).toFixed(2)}% buffered SL dist @ ${leverage}x)`
          );
          targetAllocUsd = safeAlloc;
        } else {
          const projectedLossAtMin = stratMinMargin * bufferedSlDistPct * leverage;
          if (projectedLossAtMin <= userAuthorizedLossCeiling * 1.5) {
            targetAllocUsd = stratMinMargin;
            logger.info(
              `⚖️ [Risk Guard] ${signal.symbol} — Keeping user configured minimum margin ($${stratMinMargin.toFixed(2)}) ` +
              `with projected loss $${projectedLossAtMin.toFixed(2)} within tolerance of risk ceiling ($${userAuthorizedLossCeiling.toFixed(2)}).`
            );
          } else {
            const reason = `🛑 [HARD RISK REJECTION] Configured minimum margin ($${stratMinMargin.toFixed(2)}) at ${leverage}x leverage ` +
              `would risk $${projectedLossAtMin.toFixed(2)} on stop out, strictly exceeding user risk ceiling ` +
              `of $${userAuthorizedLossCeiling.toFixed(2)} (${userRiskPct}% of $${effectiveCapitalBase.toFixed(2)}). Trade aborted to protect capital.`;
            logger.warn(reason);
            return this.reject(reason, directives, accountEquity, availableMargin);
          }
        }
      }
    }

    // Clamp allocation so directional margin does not exceed directional margin ceiling
    const remainingDirMargin = Math.max(0, maxDirMargin - sameDirMargin);
    if (targetAllocUsd > remainingDirMargin) {
      logger.info(
        `🛡️ [DIRECTIONAL MARGIN CAP] ${signal.symbol} — Allocation trimmed from $${targetAllocUsd.toFixed(2)} to $${remainingDirMargin.toFixed(2)} to respect $${maxDirMargin.toFixed(2)} ceiling on ${action}s`
      );
      targetAllocUsd = Math.max(0, Number(remainingDirMargin.toFixed(2)));
    }

    if (targetAllocUsd < stratMinMargin) {
      const reason = `🛑 Sizing clamped allocation ($${targetAllocUsd.toFixed(2)}) is insufficient for minimum margin allocation of $${stratMinMargin.toFixed(2)}.`;
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    const positionSizeUsd = targetAllocUsd * leverage;

    // Safety sanity check: block anomalous sizing beyond configured budget x maxLeverage
    const maxAllowedNotional = (maxBudget * clientMaxLev) * 1.25;
    if (positionSizeUsd > maxAllowedNotional) {
      const reason = `🛑 Safety Cap: Sizing calculation anomaly ($${positionSizeUsd.toFixed(2)}) exceeds absolute max allowable notional ($${maxAllowedNotional.toFixed(2)}). Order aborted.`;
      logger.error(`[Risk Guard] ${reason}`);
      return this.reject(reason, directives, accountEquity, availableMargin);
    }

    const positionSizeBase = signal.entryPrice > 0 ? positionSizeUsd / signal.entryPrice : 0;

    this.recordEntryValidation(signal.symbol, signal.action, signal.entryPrice || 0);

    return {
      approved: true,
      reason: `✅ Trade Approved: Score ${aiEval.confidenceScore} >= ${scoreFloor} | Alloc $${targetAllocUsd.toFixed(2)} @ ${leverage}x | Wick safe`,
      positionSizeUsd,
      positionSizeBase,
      allocatedUsd: targetAllocUsd,
      leverage,
      accountEquityUsd: accountEquity,
      availableMarginUsd: availableMargin,
      directivesUsed: directives,
    };
  }

  private validatedEntries: Map<string, { timestamp: number; action: string; entryPrice: number }> = new Map();

  public recordEntryValidation(symbol: string, action: string, entryPrice: number): void {
    const sym = symbol.replace('-', '/').toUpperCase();
    this.validatedEntries.set(sym, { timestamp: Date.now(), action, entryPrice });
  }

  public hasEntryValidation(symbol: string): boolean {
    const sym = symbol.replace('-', '/').toUpperCase();
    const entry = this.validatedEntries.get(sym);
    if (!entry) return false;
    // Valid for 24 hours
    return Date.now() - entry.timestamp < 86_400_000;
  }

  private reject(
    reason: string,
    directives: StrategyDirectives,
    accountEquity: number,
    availableMargin: number,
  ): RiskValidationResult {
    return {
      approved: false,
      reason,
      positionSizeUsd: 0,
      positionSizeBase: 0,
      allocatedUsd: 0,
      leverage: 1,
      accountEquityUsd: accountEquity,
      availableMarginUsd: availableMargin,
      directivesUsed: directives,
    };
  }
}

export const riskGuard = new RiskGuard();

export type RiskAssessment = RiskValidationResult;

export async function assessRisk(signal: any, cachedBalance?: any): Promise<RiskAssessment> {
  const equity = config.BUDGET_USD;
  const dummyAi = {
    confirmed: true,
    confidenceScore: signal.confidence ?? 80,
    action: signal.action,
    sentiment: 'NEUTRAL' as const,
    reasoning: 'Pre-trade assessment',
    provider: 'local_rules' as const,
    role: 'PRIMARY_VALIDATOR' as const,
    riskFlags: [],
  };
  return riskGuard.validateSignal(signal, dummyAi, equity, equity, 0);
}
