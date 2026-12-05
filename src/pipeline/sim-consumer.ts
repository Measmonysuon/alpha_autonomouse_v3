/**
 * Central Alpha Server / Sim Lab Pipeline Consumer
 * 
 * Periodically pulls client-tailored Alpha Bundles from the Central Alpha Server.
 * Enforces live mainnet financial guardrails and synchronizes:
 *  - Active strategy confidence gates & dynamic score floor
 *  - Market macro regimes & cooling states
 *  - Pair directives, cooldowns & directional bans
 *  - Dynamic portfolio harvester thresholds
 */

import axios from 'axios';
import { config } from '../config';
import { logger } from '../utils/logger';
import { applySimStrategyDirectives, applySimPairDirectives } from '../strategy/manager';
import { standaloneEngine } from '../engine/standalone-engine';
import { applySimHarvesterCalibration } from '../risk/portfolio-harvester';
import { simConnectionManager, formatPipelineUrl } from './connection-manager';
import { superchargeClient } from '../simlab/supercharge-client';
import { hotSwapNodeKey, triggerNodeKeyFailover } from '../utils/node-key-resolver';

export interface AlphaBundleResponse {
  success: boolean;
  status: 'LICENSED' | 'UNLICENSED';
  licenseRequired?: boolean;
  timestamp: number;
  policyVersion?: string;
  policyHash?: string;
  maxTtlMs?: number;
  portfolioLimits?: {
    maxLossUsdPerTrade: number;
    maxGrossDeployedPct: number;
    maxDirectionalMarginUsd: number;
    maxConcurrentPositions: number;
    maxPositionsSameDirection: number;
    basketStaggerCooldownMs: number;
    slippageBufferBps: number;
  };
  quarantineDirectives?: Record<string, {
    symbol: string;
    quarantinedUntil: number;
    reason: string;
    triggeredAt: number;
  }>;
  rollingWindowDirectives?: {
    active: boolean;
    minWfeThreshold: number;
    quarantinedPairs: string[];
    governanceMode: 'ENFORCED' | 'ADVISORY';
    pairParameters?: Record<string, {
      symbol: string;
      fastPeriod: number;
      slowPeriod: number;
      currentFastSma: number;
      currentSlowSma: number;
      smaSpreadPct: number;
      smaAlignment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
      wfe: number;
      wfeRegime: 'STATIONARY' | 'TRANSITIONAL' | 'OVERFITTING';
      wfeDirective: 'EXECUTE_FULL' | 'REDUCE_SIZE_HALF' | 'DEFENSE_VETO';
      isParameterIsland: boolean;
      robustScore: number;
      barsSinceCross?: number;
      isFreshCross?: boolean;
      isCrossConfirmed?: boolean;
      priceRetestLong?: boolean;
      priceRetestShort?: boolean;
      retestLimitShort?: number;
      retestLimitLong?: number;
      trailingStopLong?: number;
      trailingStopShort?: number;
      priceVsFastSmaPct?: number;
      exit3FastSma?: number;
      exit3SlowSma?: number;
      exit3GapDist?: number;
    }>;
  };
  macro: {
    regime: 'TRENDING_BULL' | 'TRENDING_BEAR' | 'RANGING_CHOP' | 'HIGH_VOLATILITY';
    riskMultiplier: number;
    marketCoolingActive: boolean;
    marketBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
    coolingReason: string | null;
    nearestNewsMinutes?: number | null;
    nearestNewsTitle?: string | null;
    summary?: string;
    bannedSides?: ('LONG' | 'SHORT')[];
    emergencyHardBanSide?: 'LONG' | 'SHORT' | null;
    counterTrendHurdleSide?: 'LONG' | 'SHORT' | null;
    counterTrendHurdleScore?: number;
    netflow?: any;
  };
  netflow?: any;
  strategy?: {
    activeStrategyId: string;
    activeStrategyName: string;
    targetAssets?: string[];
    minConfidenceGate: number;    // e.g. 75 -> 85 during chop
    leverage: number;
    minAllocPct: number;
    maxAllocPct: number;
    minRiskRewardRatio: number;
    tp1CloseRatio: number;
    layer1: any;
    layer2: any;
    layer3: any;
    layer4: any;
    layer5?: any;
    exitPolicy?: any;
    harvestPolicy?: any;
    dynamicScoreFloor: number;
    minMarginUsd?: number;
  };
  exitPolicy?: any;
  positionExitTargets?: Record<string, {
    symbol: string;
    tradeId?: string;
    side: 'LONG' | 'SHORT';
    exitMode: 'SMA_DYNAMIC_GAP' | 'FIXED_RR' | 'CONFLUENCE_SCORE' | 'VOLATILITY_ATR_TRAIL';
    tier1Price?: number;
    tier2Price?: number;
    gap30Price?: number;
    gap50Price?: number;
    fastSma?: number;
    slowSma?: number;
    fastPeriod?: number;
    slowPeriod?: number;
    tier1CloseRatio: number;
    beFloorPrice: number;
    allowDiscretionaryHarvest: boolean;
    source: string;
  }>;
  harvester?: {
    active: boolean;
    vulnerabilityHarvestThreshold: number; // Tailored to client equity & regime (e.g. 55-75)
    vulnerabilityRunnerThreshold: number;  // e.g. 35-50
    minHarvestNetPnlPct: number;          // e.g. 1.0% - 2.5%
    minHarvestNetUsd: number;             // Minimum net $ after round-trip taker fees & gas ($0.15 for $30 acc)
    accelerateBreakevenR: number;         // Advance SL to breakeven at 1.0R - 1.5R
    breakevenFeeBufferPct: number;        // e.g. +0.25% fee cover buffer
    breakevenMinAtrMultiple?: number;     // e.g. 2.0x - 2.5x ATR breakaway clearance
  };
  pairDirectives: Record<string, {
    symbol: string;
    layer1?: boolean;
    layer2?: boolean;
    layer3?: boolean;
    layer4?: boolean;
    maxLeverage?: number;
    slMultiplier?: number;
    minConfidenceGate?: number;
    bullTrapSensitivity?: 'relaxed' | 'standard' | 'strict';
    upperWickThresholdPct?: number;
    coolOffActive: boolean;
    bannedSide?: 'LONG' | 'SHORT' | 'BOTH';
    reason?: string;
    orderflow?: {
      fundingRate?: number;
      oiChange24h?: number;
      lsRatio?: number;
      predictedFundingRate?: number;
      liquidationClusters?: {
        longLiquidationUsd?: number;
        shortLiquidationUsd?: number;
        maxPainPrice?: number;
      };
      cvdTrend?: 'STRONG_BUY' | 'BUY' | 'NEUTRAL' | 'SELL' | 'STRONG_SELL';
      orderflowImbalancePct?: number;
      takerBuyRatio?: number;
      vpinToxicity?: number;
      isToxicFlow?: boolean;
      l2DepthRatio?: number;
      l2BidDepthUsd?: number;
      l2AskDepthUsd?: number;
      shannonEntropy?: number;
      totalOiUsd?: number;
      binanceOiUsd?: number;
      bybitOiUsd?: number;
      hyperliquidOiUsd?: number;
      coinbasePremiumPct?: number;
      updatedAt?: number;
      isFresh?: boolean;
      isAvailable?: boolean;
    };
    smcPolicy?: any;
    accelerateBreakevenR?: number;
    makerOffsetPct?: number;
    orderbookSpreadPct?: number;
    executionProfile?: 'STANDARD_SWING';
    regime?: {
      type: string;
      displayName: string;
      trendDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
      confidence: number;
      primaryBlueprint: string;
      recommendedBlueprints: string[];
      adx: number;
      atrExpansionRatio: number;
      isBbSqueeze: boolean;
      isNr7: boolean;
      reasons: string[];
    };
    keyLevels?: {
      poc: number;
      vah: number;
      val: number;
      valueAreaWidthPct: number;
      activeVpocs: number[];
      dProcTrend?: string;
      lvns: number[];
      consolidationBox?: any;
    };
  }>;
  learning: {
    overallWinRatePct: number;
    dynamicScoreFloor: number;
    totalClosedTrades: number;
    shadowVetoAccuracyPct: number;
    actionRecommendations: string[];
  };
  breakingNews?: {
    headlines: Array<{
      id: string;
      title: string;
      source: string;
      url?: string;
      publishedAt: number;
      impact: 'EXTREME' | 'HIGH' | 'MEDIUM' | 'LOW';
      sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
      sentimentScore: number;
      category: 'GEOPOLITICAL' | 'REGULATORY' | 'CENTRAL_BANK' | 'CRYPTO_NATIVE' | 'MACRO_DATA';
      symbolsAffected?: string[];
    }>;
    aggregateSentimentScore: number;
    highestImpactTier: string;
    shockwaveAlert: boolean;
    shockwaveReason?: string;
    updatedAt: number;
  };
  quantumDirectives?: {
    active: boolean;
    trackedWallsCount: number;
    baseMassThresholdUsd: number;
    criticalDistancePct: number;
  };
}

// ─── Retry State Machine ──────────────────────────────────────────────────────
const RETRY_BASE_MS  = 15_000;   // 15s base poll / first retry interval
const RETRY_MAX_MS   = 300_000;  // 5-minute hard cap
let pollTimer: NodeJS.Timeout | null = null;
let lastSyncedBundle: AlphaBundleResponse | null = null;
let lastSyncTimestamp = 0;
let consecutiveErrors = 0;
let retryDelayMs = RETRY_BASE_MS;
let connectionState: 'CONNECTED' | 'RETRYING' | 'DISCONNECTED' = 'DISCONNECTED';
let isConsumerRunning = false;

/** Returns current Sim Lab connection health for dashboard API */
export function getConnectionState(): 'CONNECTED' | 'RETRYING' | 'DISCONNECTED' {
  return connectionState;
}

/** Returns retry diagnostic info for the dashboard status endpoint */
export function getRetryInfo(): { consecutiveErrors: number; nextRetryMs: number; state: string } {
  return { consecutiveErrors, nextRetryMs: retryDelayMs, state: connectionState };
}

export const SEED_BREAKING_NEWS = {
  headlines: [
    {
      id: 'seed_1',
      title: 'Federal Reserve holds interest rates steady, signals data-dependent path for Q4',
      source: 'Macro Wire',
      publishedAt: Date.now() - 1800000,
      impact: 'HIGH',
      sentiment: 'NEUTRAL',
      sentimentScore: 0.1,
      category: 'CENTRAL_BANK',
      symbolsAffected: ['BTC', 'ETH'],
    },
    {
      id: 'seed_2',
      title: 'Institutional US Spot Bitcoin ETF net inflows record +$220M expansion over 48h',
      source: 'CoinDesk',
      publishedAt: Date.now() - 3600000,
      impact: 'HIGH',
      sentiment: 'BULLISH',
      sentimentScore: 0.65,
      category: 'CRYPTO_NATIVE',
      symbolsAffected: ['BTC'],
    },
    {
      id: 'seed_3',
      title: 'Global stablecoin supply expands +1.8% as USDT/USDC minting accelerates on EVM and Aptos',
      source: 'CryptoSlate',
      publishedAt: Date.now() - 7200000,
      impact: 'MEDIUM',
      sentiment: 'BULLISH',
      sentimentScore: 0.5,
      category: 'CRYPTO_NATIVE',
      symbolsAffected: ['APT', 'SOL', 'ETH'],
    },
    {
      id: 'seed_4',
      title: 'Treasury refilling cash account post-auction cycle; bank reserve drain manageable',
      source: 'Fiscal Daily',
      publishedAt: Date.now() - 14400000,
      impact: 'MEDIUM',
      sentiment: 'NEUTRAL',
      sentimentScore: -0.1,
      category: 'MACRO_DATA',
      symbolsAffected: ['BTC'],
    },
  ],
  aggregateSentimentScore: 0.29,
  highestImpactTier: 'HIGH',
  shockwaveAlert: false,
  updatedAt: Date.now(),
};

export function getLastSyncTime(): number {
  return lastSyncTimestamp;
}

/** Updates the synced bundle from external supercharge client or direct pipeline */
export function setSyncedBundle(bundle: AlphaBundleResponse | any): void {
  if (!bundle) return;
  lastSyncedBundle = bundle;
  lastSyncTimestamp = Date.now();
  connectionState = 'CONNECTED';
  consecutiveErrors = 0;
}

/** Returns latest breaking news and geopolitical catalysts streamed from Sim Lab Port 4000 or initial seed */
export function getLatestBreakingNews(): any {
  if (lastSyncedBundle?.breakingNews && Array.isArray(lastSyncedBundle.breakingNews.headlines) && lastSyncedBundle.breakingNews.headlines.length > 0) {
    return lastSyncedBundle.breakingNews;
  }
  return SEED_BREAKING_NEWS;
}

export function isSimPipelineActive(): boolean {
  return isConsumerRunning && connectionState === 'CONNECTED' && Boolean(lastSyncedBundle && (Date.now() - lastSyncTimestamp < 120000));
}

export function isSimConsumerRunning(): boolean {
  return isConsumerRunning;
}

/**
 * Fetch and apply the latest Alpha Bundle from the central Alpha Server
 */
export async function fetchAlphaBundle(): Promise<AlphaBundleResponse | null> {
  // STRICT STANDALONE ENFORCEMENT:
  // Standalone mode MUST NEVER receive, query, or ingest any Alpha Bundle from Sim Lab.
  if (config.OPERATING_MODE === 'STANDALONE' || !isConsumerRunning || !superchargeClient.isActive()) {
    return null;
  }
  try {
    // Resolve API key: env vars first, then config, then supercharge client, then persisted settings.json
    let apiKey = process.env.CLIENT_API_KEY || process.env.SIMLAB_CONNECTION_TOKEN || (config as any).CLIENT_API_KEY || config.SIMLAB_KEY || '';
    if (!apiKey) {
      try {
        apiKey = superchargeClient.getRawToken() || '';
      } catch {}
    }
    if (!apiKey) {
      try {
        const fs = require('fs');
        const path = require('path');
        const settingsPath = path.resolve(process.cwd(), 'data/settings.json');
        if (fs.existsSync(settingsPath)) {
          const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
          if (settings?.simlab?.key) apiKey = String(settings.simlab.key).trim();
        }
      } catch { /* settings.json unreadable — proceed without */ }
    }

    const headers: Record<string, string> = {
      'X-Client-Id': config.CLIENT_ID || 'v3-client',
      'x-client-id': config.CLIENT_ID || 'v3-client',
      'Accept': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
      headers['x-api-key'] = apiKey;
    }

    const result = await simConnectionManager.fetchAlphaBundle({ clientId: config.CLIENT_ID || 'v3-client' }, headers);
    if (!result || !result.data) {
      return null;
    }

    const bundle: AlphaBundleResponse = result.data.bundle || result.data;

    // Always preserve fresh breaking news from incoming bundle
    if (bundle.breakingNews && Array.isArray((bundle.breakingNews as any).headlines) && (bundle.breakingNews as any).headlines.length > 0) {
      if (!lastSyncedBundle) lastSyncedBundle = bundle;
      else lastSyncedBundle.breakingNews = bundle.breakingNews;
    }

    // ── 1. Timestamp Freshness Guard (allow up to 180s for internet latency & clock drift) ─────────
    if (bundle.timestamp && typeof bundle.timestamp === 'number') {
      const ageMs = Math.abs(Date.now() - bundle.timestamp);
      const maxAllowedAgeMs = Math.max(bundle.maxTtlMs || 45_000, 180_000);
      if (ageMs > maxAllowedAgeMs) {
        logger.warn(
          `⚠️ [SIM PIPELINE] Stale alpha bundle received (${(ageMs / 1000).toFixed(1)}s old > ${(maxAllowedAgeMs / 1000).toFixed(0)}s limit). Preserving breaking news.`
        );
        return null;
      }
    }

    // ── Dynamic Fleet Node Key Synchronization (Fresh Bundle Verified) ─────────
    const incomingGateway = (result.data as any)?.nodeGateway || (bundle as any)?.nodeGateway;
    if (incomingGateway) {
      if (incomingGateway.activeNodeKey && typeof incomingGateway.activeNodeKey === 'string' && incomingGateway.activeNodeKey.trim().length >= 10) {
        hotSwapNodeKey(incomingGateway.activeNodeKey.trim());
      } else if (incomingGateway.fallbackToProxy) {
        triggerNodeKeyFailover(undefined, 'Central Alpha server directed builder proxy fallback');
      }
    }

    // ── 2. Intelligence Inheritance Gate ─────────────────────────────────────
    // ALL proprietary intelligence delivery (strategy directives, pair score
    // calibrations, directional bans, breakeven clearances, fee buffers, and
    // harvester thresholds) is ONLY applied after Sim Lab confirms a valid
    // LICENSED connection. Unlicensed clients receive ONLY non-proprietary
    // public macro data (regime, bias, cooling state).
    //
    // Gate logic:
    //   isLicensed = true  → server explicitly confirmed a valid license
    //   isLicensed = false → UNLICENSED, unknown status, or no status field
    //                        Steps 4-6 are BLOCKED; engine gets macro only.
    if ((bundle as any).status === 'EXPIRED' || (result.data as any)?.expired) {
      logger.warn(`⛔ [SIM PIPELINE] Sim Lab confirmed API key is EXPIRED! Halting consumer and reverting to Standalone.`);
      superchargeClient.markKeyExpired((result.data as any)?.error || 'Sim Lab API key has expired');
      return null;
    }

    const isLicensed = bundle.status === 'LICENSED';

    if (!isLicensed) {
      logger.warn(
        `⚠️ [SIM PIPELINE] Intelligence Inheritance BLOCKED — ` +
        `status="${bundle.status ?? 'unknown'}". ` +
        `Connect with a valid CLIENT_API_KEY to unlock proprietary strategy, ` +
        `pair calibrations, and harvester directives.`
      );
      // Apply ONLY public macro data (regime-awareness is non-proprietary).
      // All swarm-inherited intelligence layers (steps 4-6) are hard-blocked.
      if (bundle.macro) {
        standaloneEngine.updateDirectivesFromSimLab({
          regime: bundle.macro.regime,
          notes: `Unlicensed — Standalone mode. Public regime: ${bundle.macro.regime}`,
        });
      }
      lastSyncedBundle = bundle;
      return null;
    }

    // ── 3. Financial Guardrails (Live Mainnet Safety) ──────────────────────────
    const maxLeverageLimit = config.MAX_LEVERAGE || 15;
    const maxAllocLimit = (config as any).MAX_POSITION_ALLOC_PCT || config.MAX_ALLOC_PCT || 35;

    const safeLeverage = bundle.strategy?.leverage
      ? Math.min(bundle.strategy.leverage, maxLeverageLimit)
      : maxLeverageLimit;

    const isStarvation = Boolean((bundle.strategy as any)?.starvationModeActive);
    const riskMultiplier = isStarvation ? (Number((bundle.strategy as any)?.recommendedRiskMultiplier) || 0.5) : 1.0;

    const safeMaxAlloc = bundle.strategy?.maxAllocPct
      ? Math.min(Math.round(bundle.strategy.maxAllocPct * riskMultiplier), maxAllocLimit)
      : Math.round(maxAllocLimit * riskMultiplier);

    // ════════════════════════════════════════════════════════════════════════════
    // LICENSED GATE — Steps 4-6 only execute for confirmed LICENSED connections.
    // This is the intelligence inheritance boundary: everything below this line
    // is swarm-inherited proprietary data from Sim Lab Fleet Command.
    // ════════════════════════════════════════════════════════════════════════════

    const flags = superchargeClient.getFeatureFlags();

    // ── 4. Strategy Directives (LICENSED) ──────────────────────────────────────
    // Feature 6: Dynamic Strategy Adaptation + Feature 2: Dynamic Technical Indicators
    if (bundle.strategy && flags.syncStrategyStudio) {
      applySimStrategyDirectives({
        activeStrategyId: bundle.strategy.activeStrategyId,
        activeStrategyName: bundle.strategy.activeStrategyName,
        targetAssets: bundle.strategy.targetAssets || (bundle as any).liveTargetAssets,
        minConfidenceGate: bundle.strategy.minConfidenceGate,
        leverage: safeLeverage,
        minAllocPct: Math.max(5, Math.round((bundle.strategy.minAllocPct || 15) * riskMultiplier)),
        maxAllocPct: safeMaxAlloc,
        minRiskRewardRatio: bundle.strategy.minRiskRewardRatio,
        tp1CloseRatio: bundle.strategy.tp1CloseRatio,
        layer1: flags.syncIndicators ? bundle.strategy.layer1 : undefined,
        layer2: flags.syncIndicators ? bundle.strategy.layer2 : undefined,
        layer3: flags.syncIndicators ? bundle.strategy.layer3 : undefined,
        layer4: bundle.strategy.layer4,
        layer5: bundle.strategy.layer5,
        exitPolicy: bundle.exitPolicy || bundle.strategy.exitPolicy || bundle.strategy.harvestPolicy,
        harvestPolicy: bundle.strategy.harvestPolicy || bundle.exitPolicy,
        fullStrategy: (bundle.strategy as any).fullStrategy,
        dynamicScoreFloor: bundle.strategy.dynamicScoreFloor,
        minMarginUsd: Math.max(80, bundle.strategy.minMarginUsd || 80),
        overallWinRatePct: bundle.learning?.overallWinRatePct,
      });
    }

    // Directional policy: Rather than hard banning, counter-trend sides are evaluated
    // dynamically by RiskGuard with an Asymmetric Confidence Hurdle (>=85% required + 0.5x sizing).
    const bannedSides: ('LONG' | 'SHORT')[] = [];
    if (flags.syncDirectionalBans && bundle.macro?.emergencyHardBanSide) {
      bannedSides.push(bundle.macro.emergencyHardBanSide);
    }
    if (flags.syncDirectionalBans && Array.isArray(bundle.macro?.bannedSides)) {
      for (const bs of bundle.macro.bannedSides) {
        if ((bs === 'LONG' || bs === 'SHORT') && !bannedSides.includes(bs)) {
          bannedSides.push(bs);
        }
      }
    }
    if (flags.syncDirectionalBans && bundle.netflow?.bannedSide && bundle.netflow.bannedSide !== 'NONE') {
      const nbs = bundle.netflow.bannedSide;
      if ((nbs === 'LONG' || nbs === 'SHORT') && !bannedSides.includes(nbs)) {
        bannedSides.push(nbs);
      }
    }

    const engineUpdates: any = {};
    if (flags.syncStrategyStudio && bundle.strategy) {
      engineUpdates.activeStrategy = bundle.strategy.activeStrategyName || bundle.strategy.activeStrategyId;
      engineUpdates.scoreFloor = bundle.strategy.dynamicScoreFloor || bundle.strategy.minConfidenceGate || (isStarvation ? 65 : 75);
      engineUpdates.starvationModeActive = isStarvation;
      engineUpdates.riskMultiplier = riskMultiplier;
    }
    if (flags.syncMacroRegime && bundle.macro) {
      engineUpdates.regime = bundle.macro.regime || 'TRENDING_BULL';
      engineUpdates.starvationBreakerEnabled = (bundle.macro as any)?.starvationBreakerEnabled;
      engineUpdates.recommendedStarvationGate = (bundle.macro as any)?.recommendedStarvationGate ?? bundle.strategy?.minConfidenceGate;
      engineUpdates.vReversalPolicy = (bundle.macro as any)?.vReversalPolicy;
      engineUpdates.notes = isStarvation
        ? `Starvation Breaker Active (Gate: ${bundle.strategy?.minConfidenceGate}%, Risk: ${riskMultiplier}x)`
        : (bundle.macro.coolingReason || bundle.macro.marketBias || 'Central Alpha Pipeline Synced');
    }
    if (flags.syncDirectionalBans) {
      engineUpdates.bannedSides = bannedSides;
    } else {
      engineUpdates.bannedSides = [];
    }

    if (Object.keys(engineUpdates).length > 0) {
      standaloneEngine.updateDirectivesFromSimLab(engineUpdates);
    }

    // ── 5. Pair Directives & Cooldowns (LICENSED) ──────────────────────────────
    // Inherited: per-pair cooldowns, directional bans, SL multipliers,
    // confidence gate overrides, bull-trap sensitivity calibration.
    if (flags.syncStrategyStudio && bundle.pairDirectives && typeof bundle.pairDirectives === 'object') {
      const sanitizedPairDirectives: Record<string, any> = {};
      const rwParams = (bundle.rollingWindowDirectives?.pairParameters || {}) as Record<string, any>;
      for (const [sym, dir] of Object.entries(bundle.pairDirectives as Record<string, any>)) {
        if (dir && typeof dir === 'object') {
          const norm = sym.toUpperCase().replace(/[-_/]/g, '');
          let rw: any = rwParams[sym] || rwParams[sym.replace('/', '')];
          if (!rw) {
            for (const [rk, rv] of Object.entries(rwParams)) {
              if (rk.toUpperCase().replace(/[-_/]/g, '') === norm) { rw = rv; break; }
            }
          }
          sanitizedPairDirectives[sym] = {
            ...dir,
            ...(rw ? {
              fastPeriod: rw.fastPeriod,
              slowPeriod: rw.slowPeriod,
              currentFastSma: rw.currentFastSma,
              currentSlowSma: rw.currentSlowSma,
              smaSpreadPct: rw.smaSpreadPct,
              smaAlignment: rw.smaAlignment,
              wfe: rw.wfe,
              robustScore: rw.robustScore,
              barsSinceCross: rw.barsSinceCross,
              isFreshCross: rw.isFreshCross,
              isCrossConfirmed: rw.isCrossConfirmed,
              priceRetestLong: rw.priceRetestLong,
              priceRetestShort: rw.priceRetestShort,
              retestLimitShort: rw.retestLimitShort,
              retestLimitLong: rw.retestLimitLong,
              trailingStopLong: rw.trailingStopLong,
              trailingStopShort: rw.trailingStopShort,
              priceVsFastSmaPct: rw.priceVsFastSmaPct,
              exit3FastSma: (rw as any).exit3FastSma,
              exit3SlowSma: (rw as any).exit3SlowSma,
              exit3GapDist: (rw as any).exit3GapDist,
              gap30Price: (rw as any).exit3Target30 ?? (dir as any)?.gap30Price,
              gap50Price: (rw as any).exit3Target50 ?? (dir as any)?.gap50Price,
              makerFillTimeoutMs: rw.makerFillTimeoutMs ?? (dir as any)?.makerFillTimeoutMs,
            } : {}),
            ...(typeof dir.maxLeverage === 'number' ? { maxLeverage: Math.min(dir.maxLeverage, maxLeverageLimit) } : {}),
          };
        }
      }
      applySimPairDirectives(sanitizedPairDirectives);
    }

    // ── 6. Harvester Profile (LICENSED) ────────────────────────────────────────
    // Inherited: breakeven clearance R-level, fee buffer %, vulnerability
    // harvest threshold, runner threshold, minimum net PnL gate.
    if (bundle.harvester) {
      applySimHarvesterCalibration(bundle.harvester);
    }

    // Cache latest bundle in superchargeClient for Feature 4: Counterfactual Shadow Advisory
    superchargeClient.updateLastBundle(bundle);

    const urlUsed = result.urlUsed;
    lastSyncedBundle = bundle;
    lastSyncTimestamp = Date.now();
    consecutiveErrors = 0;

    // ── Success: Reset retry state ————————————————————————————
    const wasRetrying = connectionState !== 'CONNECTED';
    connectionState = 'CONNECTED';
    retryDelayMs = RETRY_BASE_MS;

    const regime = bundle.macro?.regime || 'ACTIVE';
    const harvesterGate = bundle.harvester?.vulnerabilityHarvestThreshold ?? 'N/A';
    const pairCount = Object.keys(bundle.pairDirectives || {}).length;
    if (wasRetrying) {
      logger.info(
        `✅ [SIM PIPELINE] Reconnected to Sim Lab! Source: ${formatPipelineUrl(urlUsed)} (Regime: ${regime}, Harvester Gate: ${harvesterGate}, Pairs: ${pairCount})`
      );
    } else {
      logger.info(
        `📥 [ALPHA BUNDLE] Synced from ${formatPipelineUrl(urlUsed)} (Regime: ${regime}, Harvester Gate: ${harvesterGate}, Pairs: ${pairCount})`
      );
    }

    return bundle;
  } catch (err: any) {
    if (err.response?.status === 403 && (err.response?.data?.expired || err.response?.data?.error?.toLowerCase().includes('expired'))) {
      logger.warn(`⛔ [SIM PIPELINE] Sim Lab rejected connection (403 Expired): ${err.response.data.error || 'Sim Lab API key has expired'}`);
      superchargeClient.markKeyExpired(err.response.data.error || 'Sim Lab API key has expired');
      return null;
    }

    consecutiveErrors++;

    // ── Failure: Advance retry state ————————————————————————
    connectionState = consecutiveErrors >= 3 ? 'DISCONNECTED' : 'RETRYING';
    // Exponential backoff: 15s → 30s → 60s → 120s → 300s (cap)
    retryDelayMs = Math.min(RETRY_BASE_MS * Math.pow(2, Math.max(0, consecutiveErrors - 1)), RETRY_MAX_MS);

    if (consecutiveErrors <= 3 || consecutiveErrors % 10 === 0) {
      logger.warn(
        `⏳ [SIM PIPELINE] Disconnected. Retrying in ${(retryDelayMs / 1000).toFixed(0)}s (attempt ${consecutiveErrors}): ${err.message}`
      );
    }
    return null;
  }
}

/**
 * Starts the Alpha Bundle consumer with adaptive exponential-backoff retry.
 *
 * Behaviour:
 *  - On success  : schedules next fetch in RETRY_BASE_MS (15s) — back to normal cadence.
 *  - On failure  : doubles the interval each attempt (15s → 30s → 60s → 120s → 300s cap).
 *  - State machine: CONNECTED | RETRYING | DISCONNECTED exposed via getConnectionState().
 */
export function startSimPipelineConsumer(): void {
  // STRICT STANDALONE ENFORCEMENT:
  // If in STANDALONE mode, consumer must never start polling for alpha bundles.
  if (config.OPERATING_MODE === 'STANDALONE' || !superchargeClient.isActive()) {
    logger.info('🛡️ [STANDALONE MODE] Operating locally. Alpha bundle ingestion disabled.');
    return;
  }
  if (isConsumerRunning) return; // Guard against double-start
  isConsumerRunning = true;
  retryDelayMs = RETRY_BASE_MS;
  connectionState = 'RETRYING';

  logger.info(`📡 [SIM PIPELINE] Starting Alpha Bundle consumer (base interval: ${RETRY_BASE_MS / 1000}s, max backoff: ${RETRY_MAX_MS / 1000}s)`);

  /** Self-rescheduling fetch loop */
  async function scheduledFetch(): Promise<void> {
    if (!isConsumerRunning) return; // Stopped externally

    await fetchAlphaBundle().catch(() => {});

    if (!isConsumerRunning) return; // Stopped during async fetch

    // Schedule next tick using the current retryDelayMs (reset on success, grown on failure)
    pollTimer = setTimeout(scheduledFetch, retryDelayMs) as unknown as NodeJS.Timeout;
  }

  // Kick off immediately
  scheduledFetch();
}

/**
 * Stops the consumer and resets all retry state.
 * Also reverts the engine to pure standalone directives so that no stale
 * inherited intelligence (breakeven clearances, score floors, pair bans)
 * continues to influence live trades after Sim Lab disconnects.
 */
export function stopSimPipelineConsumer(): void {
  isConsumerRunning = false;
  connectionState = 'DISCONNECTED';
  lastSyncedBundle = null;
  lastSyncTimestamp = 0;
  if (pollTimer) {
    clearTimeout(pollTimer as unknown as ReturnType<typeof setTimeout>);
    clearInterval(pollTimer); // Safety: clear in case legacy interval was set
    pollTimer = null;
    logger.info('🛑 [SIM PIPELINE] Alpha Bundle consumer stopped. Retry state cleared.');
  }
  // Revert engine to standalone defaults so no stale Sim Lab intelligence
  // persists in the trading engine after disconnection
  try {
    standaloneEngine.resetToStandaloneDirectives('Sim Lab pipeline stopped — reverting to standalone local directives');
  } catch { /* engine may not be initialized yet on first start */ }
  try {
    const { resetSimLabOverrides } = require('../strategy/manager');
    resetSimLabOverrides();
  } catch {}
}

/**
 * Get last successfully synced bundle
 */
export function getLastSyncedBundle(): AlphaBundleResponse | null {
  return lastSyncedBundle;
}

export function getRollingWindowDirectives() {
  return lastSyncedBundle?.rollingWindowDirectives;
}

export function getPairRollingDirectives(symbol: string) {
  const norm = symbol.toUpperCase().replace(/[-_/]/g, '');
  const params = lastSyncedBundle?.rollingWindowDirectives?.pairParameters;
  if (!params) return undefined;
  for (const [k, v] of Object.entries(params)) {
    if (k.toUpperCase().replace(/[-_/]/g, '') === norm) return v;
  }
  return undefined;
}
