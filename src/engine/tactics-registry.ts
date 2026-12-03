/**
 * Master Quantitative Tactical Registry (10-Tactic Regime-Adaptive Suite)
 * ─────────────────────────────────────────────────────────────────────────────
 * Institutional catalog of all 10 modular market entry tactics:
 * 1. Decouples macro Strategy (Portfolio Budget, 30% Harvester exits, Risk Sentinel)
 *    from micro Entry Tactics.
 * 2. Coded permanently so that source code never needs to be modified for pattern changes.
 * 3. Enforces the strict "Regime Top 3 Rule": strictly only the top 3 best-performing
 *    tactics are enabled for any given market regime.
 * 4. Eliminates counter-trend knife-catching waivers by enforcing trend alignment.
 */

import { KlineBar, TechnicalIndicators } from './standalone-engine';

export type TacticId =
  | 'TACTIC_01_SMA_RETEST'
  | 'TACTIC_02_POC_RETEST'
  | 'TACTIC_03_FUNDING_SQUEEZE'
  | 'TACTIC_04_TURTLE_SOUP'
  | 'TACTIC_05_FVG_TAP'
  | 'TACTIC_06_ORDER_BLOCK'
  | 'TACTIC_07_RVOL_BREAKOUT'
  | 'TACTIC_08_EQUILIBRIUM_SNAP'
  | 'TACTIC_09_V_BOUNCE'
  | 'TACTIC_10_SMC_MICRO_SCALP';

export type MarketRegimeId =
  | 'TRENDING_EXPANSION'
  | 'RANGING_CHOP'
  | 'HIGH_VOLATILITY'
  | 'SIMULTANEOUS_OUTFLOW';

export interface TacticDefinition {
  id: TacticId;
  name: string;
  category: 'TREND_CONTINUATION' | 'VALUE_REVERSION' | 'ONCHAIN_EXHAUSTION' | 'BREAKOUT_IMPULSE' | 'QUARANTINED';
  description: string;
  backtestWinRatePct: number;
  backtestProfitFactor: number;
  optimalRegimes: MarketRegimeId[];
  isQuarantined: boolean;
  defaultParameters: Record<string, any>;
}

export interface TacticEvaluation {
  tacticId: TacticId;
  tacticName: string;
  triggered: boolean;
  direction: 'LONG' | 'SHORT' | 'HOLD';
  confidenceScore: number;
  reasons: string[];
  optimalStopLoss?: number;
  optimalTakeProfit?: number;
}

export interface TacticalContext {
  symbol: string;
  currentPrice: number;
  klines: KlineBar[];
  indicators: TechnicalIndicators;
  extraMetrics?: {
    fundingRate?: number;
    oiChange24h?: number;
    lsRatio?: number;
    cvdTrend?: 'BUY' | 'SELL' | 'NEUTRAL';
    change24h?: number;
  };
  customParameters?: Record<string, any>;
  bannedSides?: ('LONG' | 'SHORT')[];
}

// ── Complete Catalog of All 10 Tactical Definitions ──────────────────────────
export const TACTICAL_REGISTRY: Record<TacticId, TacticDefinition> = {
  TACTIC_01_SMA_RETEST: {
    id: 'TACTIC_01_SMA_RETEST',
    name: 'Dynamic Rolling-Window SMA Pullback Retest',
    category: 'TREND_CONTINUATION',
    description: 'Enters on pullback touch and absorption bounce off rolling Fast SMA in dominant trend alignment.',
    backtestWinRatePct: 65.0,
    backtestProfitFactor: 3.13,
    optimalRegimes: ['TRENDING_EXPANSION', 'HIGH_VOLATILITY', 'SIMULTANEOUS_OUTFLOW'],
    isQuarantined: false,
    defaultParameters: {
      tolerancePct: 0.35,
      minWickPct: 25.0,
      strictTrend: true,
      maxTrendBars: 24,
    },
  },

  TACTIC_02_POC_RETEST: {
    id: 'TACTIC_02_POC_RETEST',
    name: 'Volume Profile Developing POC & Value Area Retest',
    category: 'VALUE_REVERSION',
    description: 'Enters on pullback to the 24-hour Developing Point of Control within the 70% Value Area.',
    backtestWinRatePct: 66.7,
    backtestProfitFactor: 2.10,
    optimalRegimes: ['RANGING_CHOP', 'SIMULTANEOUS_OUTFLOW'],
    isQuarantined: false,
    defaultParameters: {
      lookbackBars: 96,
      valueAreaPct: 70.0,
      tolerancePct: 0.20,
      minRvol: 1.4,
    },
  },

  TACTIC_03_FUNDING_SQUEEZE: {
    id: 'TACTIC_03_FUNDING_SQUEEZE',
    name: 'Institutional Funding Squeeze & Liquidation Flush',
    category: 'ONCHAIN_EXHAUSTION',
    description: 'Captures forced retail stop runs where funding asymmetry is extreme and Delta OI flushes.',
    backtestWinRatePct: 61.5,
    backtestProfitFactor: 1.85,
    optimalRegimes: ['HIGH_VOLATILITY', 'SIMULTANEOUS_OUTFLOW'],
    isQuarantined: false,
    defaultParameters: {
      minAbsFunding: 0.03,
      minDeltaOiFlushPct: -1.5,
      requireCvdDivergence: true,
    },
  },

  TACTIC_04_TURTLE_SOUP: {
    id: 'TACTIC_04_TURTLE_SOUP',
    name: 'Classic Turtle Soup Sweep (False Breakout Reversal)',
    category: 'VALUE_REVERSION',
    description: 'Fades swing high/low stop runs that fail to sustain breakout momentum and close back inside range.',
    backtestWinRatePct: 64.7,
    backtestProfitFactor: 1.72,
    optimalRegimes: ['RANGING_CHOP'],
    isQuarantined: false,
    defaultParameters: {
      swingLookback: 20,
      minSweepPct: 0.15,
      maxSweepPct: 0.60,
      minRejectionWickPct: 35.0,
    },
  },

  TACTIC_05_FVG_TAP: {
    id: 'TACTIC_05_FVG_TAP',
    name: 'SMC Fair Value Gap (FVG) Mitigation Tap',
    category: 'TREND_CONTINUATION',
    description: 'Enters trend continuation when price retests the 50% Consequent Encroachment of an unmitigated FVG.',
    backtestWinRatePct: 58.3,
    backtestProfitFactor: 1.62,
    optimalRegimes: ['TRENDING_EXPANSION'],
    isQuarantined: false,
    defaultParameters: {
      minFvgSizePct: 0.40,
      midpointConsequentEncroachment: true,
      minRejectionWickPct: 20.0,
    },
  },

  TACTIC_06_ORDER_BLOCK: {
    id: 'TACTIC_06_ORDER_BLOCK',
    name: 'Institutional Order Block (OB) Defense',
    category: 'TREND_CONTINUATION',
    description: 'Defends the institutional accumulation/distribution candle that originated a structural break (BOS).',
    backtestWinRatePct: 57.1,
    backtestProfitFactor: 1.65,
    optimalRegimes: ['TRENDING_EXPANSION', 'HIGH_VOLATILITY'],
    isQuarantined: false,
    defaultParameters: {
      minImpulseRvol: 2.0,
      maxBodyPenetrationPct: 50.0,
    },
  },

  TACTIC_07_RVOL_BREAKOUT: {
    id: 'TACTIC_07_RVOL_BREAKOUT',
    name: 'Volatility Squeeze & RVOL Expansion Breakout',
    category: 'BREAKOUT_IMPULSE',
    description: 'Takes aggressive momentum expansion entries out of Bollinger/Keltner volatility compression.',
    backtestWinRatePct: 54.5,
    backtestProfitFactor: 1.78,
    optimalRegimes: ['TRENDING_EXPANSION'],
    isQuarantined: false,
    defaultParameters: {
      minSqueezeBars: 6,
      minRvol: 2.2,
      minAdx: 25.0,
      minBodyPct: 70.0,
    },
  },

  TACTIC_08_EQUILIBRIUM_SNAP: {
    id: 'TACTIC_08_EQUILIBRIUM_SNAP',
    name: 'Premium/Discount 50% Dealing Range Equilibrium Snap',
    category: 'VALUE_REVERSION',
    description: 'Mean-reverts price from extreme discount/premium boundaries back toward the 50% equilibrium midpoint.',
    backtestWinRatePct: 59.0,
    backtestProfitFactor: 1.55,
    optimalRegimes: ['RANGING_CHOP'],
    isQuarantined: false,
    defaultParameters: {
      minAtrStretch: 1.8,
      oversoldRsi: 28.0,
      overboughtRsi: 72.0,
    },
  },

  TACTIC_09_V_BOUNCE: {
    id: 'TACTIC_09_V_BOUNCE',
    name: 'Liquidity Sweep V-Bounce / Knife Reversal',
    category: 'ONCHAIN_EXHAUSTION',
    description: 'Aggressive counter-trend attempt to buy after a steep drop. Highly dangerous in trending outflows.',
    backtestWinRatePct: 24.0,
    backtestProfitFactor: 0.58,
    optimalRegimes: [],
    isQuarantined: true, // Quarantined: only permitted under explicit AI Trap Shield exception
    defaultParameters: {
      minWickPct: 40.0,
      minWhaleCvdUsd: 2500000,
    },
  },

  TACTIC_10_SMC_MICRO_SCALP: {
    id: 'TACTIC_10_SMC_MICRO_SCALP',
    name: 'SMC Micro-Scalper (+$0.20 Target)',
    category: 'QUARANTINED',
    description: 'High-frequency sub-minute imbalance scalper. Destroyed by on-chain taker fees and slippage.',
    backtestWinRatePct: 20.5,
    backtestProfitFactor: 0.32,
    optimalRegimes: [],
    isQuarantined: true, // Permanently quarantined in mainnet live execution
    defaultParameters: {},
  },
};

// ── Strict Dynamic Regime-to-Top-3 Tactical Mapping ──────────────────────────
export const REGIME_TACTICAL_TOP3: Record<MarketRegimeId, TacticId[]> = {
  TRENDING_EXPANSION: [
    'TACTIC_01_SMA_RETEST',
    'TACTIC_05_FVG_TAP',
    'TACTIC_07_RVOL_BREAKOUT',
  ],
  RANGING_CHOP: [
    'TACTIC_02_POC_RETEST',
    'TACTIC_04_TURTLE_SOUP',
    'TACTIC_08_EQUILIBRIUM_SNAP',
  ],
  HIGH_VOLATILITY: [
    'TACTIC_03_FUNDING_SQUEEZE',
    'TACTIC_06_ORDER_BLOCK',
    'TACTIC_01_SMA_RETEST',
  ],
  SIMULTANEOUS_OUTFLOW: [
    'TACTIC_01_SMA_RETEST',
    'TACTIC_02_POC_RETEST',
    'TACTIC_03_FUNDING_SQUEEZE',
  ],
};

// ── TACTICAL EVALUATORS ───────────────────────────────────────────────────────

/**
 * Tactic 01: Dynamic SMA Retest Evaluator
 */
export function evaluateTactic01SmaRetest(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, bannedSides } = ctx;
  const params = { ...TACTICAL_REGISTRY.TACTIC_01_SMA_RETEST.defaultParameters, ...ctx.customParameters };

  // Dynamic ADX Regime Gate from Sim Lab alpha-bundle (prevents SMA chop churn)
  const adxGate = Number(params.adxGate ?? 22);
  if (typeof ind.adx14 === 'number' && ind.adx14 > 0 && ind.adx14 < adxGate) {
    return { tacticId: 'TACTIC_01_SMA_RETEST', tacticName: 'Dynamic SMA Retest', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [`ADX ${ind.adx14.toFixed(1)} < dynamic gate ${adxGate} (chop suppressed)`] };
  }

  const isBullishAlignment = ind.smaAlignment === 'BULLISH';
  const isBearishAlignment = ind.smaAlignment === 'BEARISH';
  const atrPct = currentPrice > 0 && ind.atr14 ? (ind.atr14 / currentPrice) * 100 : 0.8;
  const atrScaledTol = Number(Math.max(0.18, Math.min(0.70, atrPct * 0.45)).toFixed(3));
  const tolerance = Number(params.tolerancePct || atrScaledTol || 0.35);
  const minWick = Number(params.minWickPct || 25.0);

  // Long check
  if (isBullishAlignment && !bannedSides?.includes('LONG')) {
    const isNearFastSma = ind.distToFastSmaPct !== undefined
      ? Math.abs(ind.distToFastSmaPct) <= tolerance
      : Boolean(ind.isNearFastSma);
    const hasBounceConfirmation = ind.lowerWickPct >= minWick || ind.isPullbackBounce || ind.candleColor === 'GREEN';

    if (isNearFastSma && hasBounceConfirmation) {
      return {
        tacticId: 'TACTIC_01_SMA_RETEST',
        tacticName: 'Dynamic SMA Retest (Trend Pullback Long)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 78,
        reasons: [
          `Dynamic Fast SMA support test within ${tolerance}% tolerance`,
          `Bullish SMA alignment confirmed (Price >= Fast SMA > Slow SMA)`,
          `Lower absorption wick: ${ind.lowerWickPct.toFixed(1)}%`,
        ],
        optimalStopLoss: currentPrice * 0.992,
        optimalTakeProfit: currentPrice * 1.018,
      };
    }
  }

  // Short check
  if (isBearishAlignment && !bannedSides?.includes('SHORT')) {
    const isNearFastSma = ind.distToFastSmaPct !== undefined
      ? Math.abs(ind.distToFastSmaPct) <= tolerance
      : Boolean(ind.isNearFastSma);
    const hasRejectionConfirmation = ind.upperWickPct >= minWick || ind.isPullbackBounce || ind.candleColor === 'RED';

    if (isNearFastSma && hasRejectionConfirmation) {
      return {
        tacticId: 'TACTIC_01_SMA_RETEST',
        tacticName: 'Dynamic SMA Retest (Trend Resistance Short)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 78,
        reasons: [
          `Dynamic Fast SMA resistance test within ${tolerance}% tolerance`,
          `Bearish SMA alignment confirmed (Price <= Fast SMA < Slow SMA)`,
          `Upper rejection wick: ${ind.upperWickPct.toFixed(1)}%`,
        ],
        optimalStopLoss: currentPrice * 1.008,
        optimalTakeProfit: currentPrice * 0.982,
      };
    }
  }

  return { tacticId: 'TACTIC_01_SMA_RETEST', tacticName: 'Dynamic SMA Retest', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 02: Volume Profile POC Retest Evaluator
 */
export function evaluateTactic02PocRetest(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, bannedSides, klines } = ctx;
  const params = { ...TACTICAL_REGISTRY.TACTIC_02_POC_RETEST.defaultParameters, ...ctx.customParameters };
  if (klines.length < 24) {
    return { tacticId: 'TACTIC_02_POC_RETEST', tacticName: 'Volume Profile POC Retest', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
  }

  // Calculate developing POC from recent lookback bars
  const lookback = Math.min(klines.length, Number(params.lookbackBars || 96));
  const slice = klines.slice(-lookback);
  let totalVolume = 0;
  const priceVolMap = new Map<number, number>();

  for (const bar of slice) {
    const bucket = Number(bar.close.toFixed(3));
    priceVolMap.set(bucket, (priceVolMap.get(bucket) || 0) + bar.volume);
    totalVolume += bar.volume;
  }

  let pocPrice = currentPrice;
  let maxVol = 0;
  priceVolMap.forEach((vol, price) => {
    if (vol > maxVol) {
      maxVol = vol;
      pocPrice = price;
    }
  });

  const distToPocPct = Math.abs((currentPrice - pocPrice) / pocPrice) * 100;
  const tolerance = Number(params.tolerancePct || 0.20);
  const minRvol = Number(params.minRvol || 1.4);

  if (distToPocPct <= tolerance && ind.rvol >= minRvol) {
    // Determine bounce direction from local structure
    if (currentPrice >= pocPrice && ind.lowerWickPct >= 20 && !bannedSides?.includes('LONG')) {
      return {
        tacticId: 'TACTIC_02_POC_RETEST',
        tacticName: 'Volume Profile POC Retest (Support Bounce)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 74,
        reasons: [
          `Retesting 24h Developing VPOC ($${pocPrice.toFixed(3)}) within ${distToPocPct.toFixed(2)}%`,
          `High Volume confirmation (RVOL: ${ind.rvol.toFixed(1)}x >= ${minRvol}x)`,
        ],
        optimalStopLoss: pocPrice * 0.993,
        optimalTakeProfit: currentPrice * 1.015,
      };
    } else if (currentPrice <= pocPrice && ind.upperWickPct >= 20 && !bannedSides?.includes('SHORT')) {
      return {
        tacticId: 'TACTIC_02_POC_RETEST',
        tacticName: 'Volume Profile POC Retest (Resistance Rejection)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 74,
        reasons: [
          `Retesting 24h Developing VPOC ($${pocPrice.toFixed(3)}) within ${distToPocPct.toFixed(2)}%`,
          `High Volume confirmation (RVOL: ${ind.rvol.toFixed(1)}x >= ${minRvol}x)`,
        ],
        optimalStopLoss: pocPrice * 1.007,
        optimalTakeProfit: currentPrice * 0.985,
      };
    }
  }

  return { tacticId: 'TACTIC_02_POC_RETEST', tacticName: 'Volume Profile POC Retest', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 03: Funding Squeeze & Liquidation Flush Evaluator
 */
export function evaluateTactic03FundingSqueeze(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, extraMetrics, bannedSides } = ctx;
  const params = { ...TACTICAL_REGISTRY.TACTIC_03_FUNDING_SQUEEZE.defaultParameters, ...ctx.customParameters };

  const funding = extraMetrics?.fundingRate ?? 0;
  const oiChange = extraMetrics?.oiChange24h ?? 0;
  const cvd = extraMetrics?.cvdTrend || ind.cvdTrend || 'NEUTRAL';
  const minFunding = Number(params.minAbsFunding || 0.03);

  // Short Squeeze Setup (Negative funding: shorts paying carry, price absorbing liquidity)
  if (funding <= -minFunding && !bannedSides?.includes('LONG')) {
    if (cvd === 'BUY' || ind.lowerWickPct >= 25) {
      return {
        tacticId: 'TACTIC_03_FUNDING_SQUEEZE',
        tacticName: 'Funding Squeeze (Short Squeeze Long)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 76,
        reasons: [
          `Excessive negative funding carry: ${(funding * 100).toFixed(4)}% per 8h`,
          `Whale accumulation delta confirmed (CVD: ${cvd})`,
        ],
        optimalStopLoss: currentPrice * 0.990,
        optimalTakeProfit: currentPrice * 1.025,
      };
    }
  }

  // Long Liquidation Flush Setup (High positive funding: retail long carry trapped)
  if (funding >= minFunding && !bannedSides?.includes('SHORT')) {
    if (cvd === 'SELL' || ind.upperWickPct >= 25 || oiChange <= -1.5) {
      return {
        tacticId: 'TACTIC_03_FUNDING_SQUEEZE',
        tacticName: 'Long Liquidation Cascade (Exhaustion Short)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 76,
        reasons: [
          `High positive funding carry: ${(funding * 100).toFixed(4)}% per 8h`,
          `Institutional distribution delta confirmed (CVD: ${cvd}, OI: ${oiChange.toFixed(1)}%)`,
        ],
        optimalStopLoss: currentPrice * 1.010,
        optimalTakeProfit: currentPrice * 0.975,
      };
    }
  }

  return { tacticId: 'TACTIC_03_FUNDING_SQUEEZE', tacticName: 'Funding Squeeze', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 04: Classic Turtle Soup Sweep Evaluator
 */
export function evaluateTactic04TurtleSoup(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, bannedSides } = ctx;
  const params = { ...TACTICAL_REGISTRY.TACTIC_04_TURTLE_SOUP.defaultParameters, ...ctx.customParameters };
  const minWick = Number(params.minRejectionWickPct || 35.0);

  const smc = ind.smc;
  if (smc?.turtleSoup?.isTurtleSoup) {
    if (smc.turtleSoup.type === 'BULLISH_TURTLE_SOUP' && ind.lowerWickPct >= minWick && !bannedSides?.includes('LONG')) {
      return {
        tacticId: 'TACTIC_04_TURTLE_SOUP',
        tacticName: 'Turtle Soup Sweep (Sell-Stop Liquidity Grab)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 75,
        reasons: [
          'Confirmed False Breakout: pierced swing low and closed back inside range',
          `Strong rejection wick: ${ind.lowerWickPct.toFixed(1)}% >= ${minWick}%`,
        ],
        optimalStopLoss: (ind.swingLow || currentPrice) * 0.995,
        optimalTakeProfit: currentPrice * 1.020,
      };
    }
    if (smc.turtleSoup.type === 'BEARISH_TURTLE_SOUP' && ind.upperWickPct >= minWick && !bannedSides?.includes('SHORT')) {
      return {
        tacticId: 'TACTIC_04_TURTLE_SOUP',
        tacticName: 'Turtle Soup Sweep (Buy-Stop Liquidity Grab)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 75,
        reasons: [
          'Confirmed False Breakout: pierced swing high and closed back inside range',
          `Strong rejection wick: ${ind.upperWickPct.toFixed(1)}% >= ${minWick}%`,
        ],
        optimalStopLoss: (ind.swingHigh || currentPrice) * 1.005,
        optimalTakeProfit: currentPrice * 0.980,
      };
    }
  }

  return { tacticId: 'TACTIC_04_TURTLE_SOUP', tacticName: 'Turtle Soup Sweep', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 05: SMC Fair Value Gap (FVG) Mitigation Tap Evaluator
 */
export function evaluateTactic05FvgTap(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, bannedSides } = ctx;
  const smc = ind.smc;

  if (smc?.fvg?.isPriceInsideFVG && smc.fvg.nearestFVG) {
    const fvg = smc.fvg.nearestFVG;
    if (fvg.type === 'BULLISH_FVG' && ind.smaAlignment === 'BULLISH' && !bannedSides?.includes('LONG')) {
      return {
        tacticId: 'TACTIC_05_FVG_TAP',
        tacticName: 'SMC Fair Value Gap (Bullish Imbalance Tap)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 73,
        reasons: [
          'Price retesting unmitigated Bullish Fair Value Gap zone',
          'Bullish trend alignment confirmed',
        ],
        optimalStopLoss: (fvg.bottom || currentPrice * 0.993),
        optimalTakeProfit: currentPrice * 1.022,
      };
    }
    if (fvg.type === 'BEARISH_FVG' && ind.smaAlignment === 'BEARISH' && !bannedSides?.includes('SHORT')) {
      return {
        tacticId: 'TACTIC_05_FVG_TAP',
        tacticName: 'SMC Fair Value Gap (Bearish Imbalance Tap)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 73,
        reasons: [
          'Price retesting unmitigated Bearish Fair Value Gap zone',
          'Bearish trend alignment confirmed',
        ],
        optimalStopLoss: (fvg.top || currentPrice * 1.007),
        optimalTakeProfit: currentPrice * 0.978,
      };
    }
  }

  return { tacticId: 'TACTIC_05_FVG_TAP', tacticName: 'SMC Fair Value Gap Tap', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 06: Institutional Order Block (OB) Defense Evaluator
 */
export function evaluateTactic06OrderBlock(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, bannedSides } = ctx;
  const smc = ind.smc;

  if (smc?.orderBlock?.isTestingOB) {
    if (smc.orderBlock.testingType === 'BULLISH_OB' && smc.orderBlock.nearestBullishOB && ind.smaAlignment === 'BULLISH' && !bannedSides?.includes('LONG')) {
      return {
        tacticId: 'TACTIC_06_ORDER_BLOCK',
        tacticName: 'Institutional Order Block Defense (Bullish)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 72,
        reasons: ['Retesting institutional accumulation order block with structural defense'],
        optimalStopLoss: smc.orderBlock.nearestBullishOB.bottom * 0.997,
        optimalTakeProfit: currentPrice * 1.024,
      };
    }
    if (smc.orderBlock.testingType === 'BEARISH_OB' && smc.orderBlock.nearestBearishOB && ind.smaAlignment === 'BEARISH' && !bannedSides?.includes('SHORT')) {
      return {
        tacticId: 'TACTIC_06_ORDER_BLOCK',
        tacticName: 'Institutional Order Block Defense (Bearish)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 72,
        reasons: ['Retesting institutional distribution order block with structural defense'],
        optimalStopLoss: smc.orderBlock.nearestBearishOB.top * 1.003,
        optimalTakeProfit: currentPrice * 0.976,
      };
    }
  }

  return { tacticId: 'TACTIC_06_ORDER_BLOCK', tacticName: 'Institutional Order Block', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 07: Volatility Squeeze & RVOL Expansion Breakout Evaluator
 */
export function evaluateTactic07RvolBreakout(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, bannedSides } = ctx;
  const params = { ...TACTICAL_REGISTRY.TACTIC_07_RVOL_BREAKOUT.defaultParameters, ...ctx.customParameters };
  const minRvol = Number(params.minRvol || 2.0);
  const minAdx = Number(params.minAdx || 25.0);

  if (ind.rvol >= minRvol && ind.adx14 >= minAdx && ind.bodyPct >= 65) {
    if (ind.candleColor === 'GREEN' && ind.smaAlignment === 'BULLISH' && !bannedSides?.includes('LONG')) {
      return {
        tacticId: 'TACTIC_07_RVOL_BREAKOUT',
        tacticName: 'Volatility & RVOL Expansion (Momentum Long)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 71,
        reasons: [
          `Volume explosion breakout (RVOL: ${ind.rvol.toFixed(1)}x >= ${minRvol}x)`,
          `Directional ADX expansion: ${ind.adx14.toFixed(1)} >= ${minAdx}`,
        ],
        optimalStopLoss: currentPrice * 0.988,
        optimalTakeProfit: currentPrice * 1.030,
      };
    }
    if (ind.candleColor === 'RED' && ind.smaAlignment === 'BEARISH' && !bannedSides?.includes('SHORT')) {
      return {
        tacticId: 'TACTIC_07_RVOL_BREAKOUT',
        tacticName: 'Volatility & RVOL Expansion (Momentum Short)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 71,
        reasons: [
          `Volume explosion breakdown (RVOL: ${ind.rvol.toFixed(1)}x >= ${minRvol}x)`,
          `Directional ADX expansion: ${ind.adx14.toFixed(1)} >= ${minAdx}`,
        ],
        optimalStopLoss: currentPrice * 1.012,
        optimalTakeProfit: currentPrice * 0.970,
      };
    }
  }

  return { tacticId: 'TACTIC_07_RVOL_BREAKOUT', tacticName: 'RVOL Expansion Breakout', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 08: Premium/Discount 50% Dealing Range Equilibrium Snap Evaluator
 */
export function evaluateTactic08EquilibriumSnap(ctx: TacticalContext): TacticEvaluation {
  const { indicators: ind, currentPrice, bannedSides } = ctx;
  const pd = ind.smc?.premiumDiscount;

  if (pd) {
    if (pd.zone === 'DISCOUNT' && ind.rsi14 <= 30 && ind.lowerWickPct >= 20 && !bannedSides?.includes('LONG')) {
      return {
        tacticId: 'TACTIC_08_EQUILIBRIUM_SNAP',
        tacticName: 'Dealing Range Equilibrium Snap (Discount Rebound)',
        triggered: true,
        direction: 'LONG',
        confidenceScore: 70,
        reasons: [
          `Price in Deep Discount (${pd.distFromEqPct.toFixed(1)}% below 50% equilibrium)`,
          `Oversold RSI condition: ${ind.rsi14.toFixed(1)}`,
        ],
        optimalStopLoss: currentPrice * 0.991,
        optimalTakeProfit: pd.equilibrium,
      };
    }
    if (pd.zone === 'PREMIUM' && ind.rsi14 >= 70 && ind.upperWickPct >= 20 && !bannedSides?.includes('SHORT')) {
      return {
        tacticId: 'TACTIC_08_EQUILIBRIUM_SNAP',
        tacticName: 'Dealing Range Equilibrium Snap (Premium Exhaustion)',
        triggered: true,
        direction: 'SHORT',
        confidenceScore: 70,
        reasons: [
          `Price in Deep Premium (${pd.distFromEqPct.toFixed(1)}% above 50% equilibrium)`,
          `Overbought RSI condition: ${ind.rsi14.toFixed(1)}`,
        ],
        optimalStopLoss: currentPrice * 1.009,
        optimalTakeProfit: pd.equilibrium,
      };
    }
  }

  return { tacticId: 'TACTIC_08_EQUILIBRIUM_SNAP', tacticName: 'Equilibrium Snap', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 09: Liquidity Sweep V-Bounce (Quarantined Knife Reversal)
 */
export function evaluateTactic09VBounce(ctx: TacticalContext): TacticEvaluation {
  // Enforces strict quarantine: returns false unless explicitly unquarantined in customParameters
  if (!ctx.customParameters?.allowQuarantinedVBounce) {
    return { tacticId: 'TACTIC_09_V_BOUNCE', tacticName: 'V-Bounce (Quarantined)', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
  }
  const { indicators: ind, currentPrice, bannedSides } = ctx;
  if (ind.lowerWickPct >= 40 && ind.cvdTrend === 'BUY' && !bannedSides?.includes('LONG')) {
    return {
      tacticId: 'TACTIC_09_V_BOUNCE',
      tacticName: 'V-Bounce (AI Certified Absorption)',
      triggered: true,
      direction: 'LONG',
      confidenceScore: 65,
      reasons: ['Extreme 40% rejection wick with certified whale CVD absorption'],
      optimalStopLoss: currentPrice * 0.985,
      optimalTakeProfit: currentPrice * 1.035,
    };
  }
  return { tacticId: 'TACTIC_09_V_BOUNCE', tacticName: 'V-Bounce', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

/**
 * Tactic 10: SMC Micro-Scalper (Permanently Quarantined)
 */
export function evaluateTactic10SmcMicroScalp(_ctx: TacticalContext): TacticEvaluation {
  return { tacticId: 'TACTIC_10_SMC_MICRO_SCALP', tacticName: 'SMC Micro-Scalper (Permanently Banned)', triggered: false, direction: 'HOLD', confidenceScore: 0, reasons: [] };
}

// ── Master Evaluator: Evaluates ONLY the Active Top 3 Tactics ────────────────
export function evaluateActiveTactics(
  ctx: TacticalContext,
  activeTacticIds: TacticId[],
): TacticEvaluation | null {
  // Hard cap at strictly 3 active tactics per regime
  const effectiveTactics = activeTacticIds.slice(0, 3);
  let bestCandidate: TacticEvaluation | null = null;

  for (const tid of effectiveTactics) {
    let result: TacticEvaluation | null = null;
    switch (tid) {
      case 'TACTIC_01_SMA_RETEST':
        result = evaluateTactic01SmaRetest(ctx);
        break;
      case 'TACTIC_02_POC_RETEST':
        result = evaluateTactic02PocRetest(ctx);
        break;
      case 'TACTIC_03_FUNDING_SQUEEZE':
        result = evaluateTactic03FundingSqueeze(ctx);
        break;
      case 'TACTIC_04_TURTLE_SOUP':
        result = evaluateTactic04TurtleSoup(ctx);
        break;
      case 'TACTIC_05_FVG_TAP':
        result = evaluateTactic05FvgTap(ctx);
        break;
      case 'TACTIC_06_ORDER_BLOCK':
        result = evaluateTactic06OrderBlock(ctx);
        break;
      case 'TACTIC_07_RVOL_BREAKOUT':
        result = evaluateTactic07RvolBreakout(ctx);
        break;
      case 'TACTIC_08_EQUILIBRIUM_SNAP':
        result = evaluateTactic08EquilibriumSnap(ctx);
        break;
      case 'TACTIC_09_V_BOUNCE':
        result = evaluateTactic09VBounce(ctx);
        break;
      case 'TACTIC_10_SMC_MICRO_SCALP':
        result = evaluateTactic10SmcMicroScalp(ctx);
        break;
    }

    if (result && result.triggered && result.direction !== 'HOLD') {
      if (!bestCandidate || result.confidenceScore > bestCandidate.confidenceScore) {
        bestCandidate = result;
      }
    }
  }

  return bestCandidate;
}
