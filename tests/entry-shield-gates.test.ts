import { riskGuard } from '../src/risk/guard';
import { standaloneEngine } from '../src/engine/standalone-engine';
import { evaluateAITrapShield } from '../src/ai/trap-validator';
import { applySimPairDirectives, getPairOverrides } from '../src/strategy/manager';
import * as strategyManager from '../src/strategy/manager';
import * as simConsumer from '../src/pipeline/sim-consumer';

describe('Client V3 Entry & L4 Shield Gate Retest', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('skips L4 AI Shield & cool-off locks on NONE / HOLD / 0% confidence setups', () => {
    // 1. Direct triggerL4TrapCoolOff with invalid side 'NONE' should NOT create a lock
    riskGuard.triggerL4TrapCoolOff('DOGE/USD', 'NONE' as any, 'BEAR_TRAP', '0% confidence placeholder', 15);
    const activeLocks = riskGuard.getAllActiveCoolOffs().filter(c => c.symbol === 'DOGE/USD');
    expect(activeLocks.length).toBe(0);

    // 2. SimLab pair directive cool-off with bannedSide 'NONE' or '(0% confidence)' should be ignored
    applySimPairDirectives({
      'ZEC/USD': {
        coolOffActive: true,
        bannedSide: 'NONE',
        reason: 'LONG setup (0% confidence) falls below 72% sniper hurdle',
      },
    });
    const zecLocks = riskGuard.getAllActiveCoolOffs().filter(c => c.symbol === 'ZEC/USD');
    expect(zecLocks.length).toBe(0);

    // 3. evaluateAITrapShield with HOLD / 0% confidence should skip without vetoing
    const holdSignal: any = {
      symbol: 'ETH/USD',
      action: 'HOLD',
      confidence: 0,
      trend: 'BEARISH',
      entryPrice: 2000,
      indicators: { ema9: 1990, ema21: 2010, rsi14: 45, atr14: 20, adx14: 24 },
    };
    const res = evaluateAITrapShield(
      'ETH/USD',
      holdSignal,
      2000,
      -1.2,
      -0.5,
      -0.01,
      0.9,
      true,
      { activeStrategy: 'Robust Island', scoreFloor: 65, bullTrapUpperWickPct: 55, bannedSides: ['LONG'], regime: 'SIMULTANEOUS_OUTFLOW', source: 'SIMLAB_SUPERCHARGED', lastUpdated: Date.now() },
    );
    expect(res.vetoTrade).toBe(false);
  });

  test('tunes ADX (<28 -> <=25), preserves Freshness (<=24), and caps 85% pair confidence gates at 76%', () => {
    // Pair directive syncing 85% gate should be capped at 76%
    applySimPairDirectives({
      'TAO/USD': {
        minConfidenceGate: 85,
        maxLeverage: 3.5,
      },
    });
    const taoOverride = getPairOverrides('TAO/USD');
    expect(taoOverride?.minConfidenceGate).toBeLessThanOrEqual(76);

    // Mock rolling-window bundle with strict ADX 28 & freshness 24
    jest.spyOn(strategyManager, 'getActiveStrategy').mockReturnValue({
      id: 'champion_confirmed_retest_harvest30',
      name: 'Robust Island SMA Retest & 30% Dynamic Harvest Champion V3',
      layer1: { fastSmaRetestEnabled: true, fastSmaRetestTolerancePct: 0.35, maxBarsSinceCrossover: 24 },
    } as any);
    jest.spyOn(simConsumer, 'getLastSyncedBundle').mockReturnValue({
      rollingWindowDirectives: { active: true, quarantinedPairs: [] },
    } as any);
    jest.spyOn(simConsumer, 'getPairRollingDirectives').mockReturnValue({
      wfe: 0.78,
      maxBarsSinceCross: 24,
      barsSinceCross: 18,
      adxGate: 28.0,
      retestTolPct: 0.5,
      fastPeriod: 12,
      currentFastSma: 100.1,
      priceRetestLong: true,
    } as any);

    const solSignal: any = {
      symbol: 'SOL/USD',
      action: 'LONG',
      confidence: 72,
      entryPrice: 100.0,
      indicators: { adx14: 26.8, smaFast: 100.1 },
    };

    const block = riskGuard.preCheckDeterministicGates(solSignal);
    expect(block).toBeNull();

    // AI Brain dynamic ADX calibration stays bounded within [24.0, 26.5]
    expect(riskGuard.setAiRecommendedAdxGate('SOL/USD', 20.0)).toBe(24.0);
    expect(riskGuard.setAiRecommendedAdxGate('SOL/USD', 30.0)).toBe(26.5);
    expect(riskGuard.setAiRecommendedAdxGate('SOL/USD', 25.8)).toBe(25.8);
    expect(riskGuard.getEffectiveAdxGate('SOL/USD', 28.0)).toBe(25.8);

    // Extended POST_ONLY_LIMIT (> tol 0.50%) is blocked to avoid adverse selection; in-zone (<= 0.50%) passes
    const ethExtendedSignal: any = {
      symbol: 'ETH/USD',
      action: 'SHORT',
      confidence: 72,
      entryPrice: 2000.0,
      limitPrice: 2011.2,
      orderType: 'POST_ONLY_LIMIT',
      indicators: { adx14: 26.0, smaFast: 2011.2 },
    };
    const extBlock = riskGuard.preCheckDeterministicGates(ethExtendedSignal);
    expect(extBlock).not.toBeNull();
    expect(extBlock?.reason).toContain('Fast SMA Retest Gate');

    const ethInZoneSignal: any = {
      symbol: 'ETH/USD',
      action: 'SHORT',
      confidence: 72,
      entryPrice: 2000.0,
      limitPrice: 2004.0,
      orderType: 'POST_ONLY_LIMIT',
      indicators: { adx14: 26.0, smaFast: 2004.0 },
    };
    expect(riskGuard.preCheckDeterministicGates(ethInZoneSignal)).toBeNull();
  });

  test('AI-driven vReversalPolicy unlocks strict V-Bottom & 2-Bar V-Top while blocking normal counter-trend & disabled policy', () => {
    const aiPolicy = {
      enabled: true,
      allowedMode: 'BOTH' as const,
      vBottomMinWickPct: 45,
      vBottomMaxRsi: 24,
      vBottomMinRvol: 2.0,
      vTopPrevMinRvol: 2.2,
      vTopMinRsi: 65,
      minConfidence: 84,
      riskMultiplier: 0.5,
      slAtrMult: 1.2,
      tp1R: 1.0,
      tp2R: 2.0,
      maxHoldMinutes: 480,
      fastTrackMinutes: 3,
      fastTrackImpulsePct: 1.8,
    };

    // 1. Dump active (LONG banned): normal LONG (confidence 75, weak wick) stays blocked
    standaloneEngine.updateDirectivesFromSimLab({
      bannedSides: ['LONG'],
      regime: 'SIMULTANEOUS_OUTFLOW',
      vReversalPolicy: aiPolicy,
    });
    const normalLong: any = {
      symbol: 'SOL/USD',
      action: 'LONG',
      confidence: 75,
      entryPrice: 100,
      indicators: { adx14: 26, atr14: 2.0, lowerWickPct: 25, rsi14: 28, rvol: 1.4, candleColor: 'GREEN' },
    };
    const blockedLong = riskGuard.preCheckDeterministicGates(normalLong);
    expect(blockedLong?.category).toBe('DIRECTIONAL_BAN');

    // 2. Strict V-Bottom LONG passes with AI-driven SL/TP/0.5x/maxHold overrides
    const vBottomLong: any = {
      symbol: 'SOL/USD',
      action: 'LONG',
      confidence: 86,
      entryPrice: 100,
      indicators: { adx14: 26, atr14: 2.0, lowerWickPct: 48, rsi14: 21, rvol: 2.3, candleColor: 'GREEN' },
    };
    expect(riskGuard.preCheckDeterministicGates(vBottomLong)).toBeNull();
    expect(vBottomLong.vReversalCarveOut).toBe(true);
    expect(vBottomLong.vReversalMode).toBe('V_BOTTOM_WICK_STRICT');
    expect(vBottomLong.vReversalRiskMultiplier).toBe(0.5);
    expect(vBottomLong.vReversalMaxHoldMinutes).toBe(480);
    expect(vBottomLong.stopLoss).toBeCloseTo(97.6, 2); // 100 - 1.2 * 2.0
    expect(vBottomLong.takeProfit1).toBeCloseTo(102.4, 2); // +1.0R
    expect(vBottomLong.takeProfit2).toBeCloseTo(104.8, 2); // +2.0R

    // 3. Pump active (SHORT banned): single upper-wick SHORT blocked; 2-bar Climax Engulf SHORT passes
    standaloneEngine.updateDirectivesFromSimLab({
      bannedSides: ['SHORT'],
      regime: 'TRADFI_HEDGING',
      vReversalPolicy: aiPolicy,
    });
    const singleWickShort: any = {
      symbol: 'BTC/USD',
      action: 'SHORT',
      confidence: 88,
      entryPrice: 90000,
      indicators: { adx14: 26, atr14: 500, upperWickPct: 50, prevCandleGreen: false, prevRvol: 1.5, engulfBear: false, rsi14: 78 },
    };
    expect(riskGuard.preCheckDeterministicGates(singleWickShort)?.category).toBe('DIRECTIONAL_BAN');

    const vTopShort: any = {
      symbol: 'BTC/USD',
      action: 'SHORT',
      confidence: 86,
      entryPrice: 90000,
      indicators: { adx14: 26, atr14: 500, prevCandleGreen: true, prevRvol: 2.5, engulfBear: true, rsi14: 68 },
    };
    expect(riskGuard.preCheckDeterministicGates(vTopShort)).toBeNull();
    expect(vTopShort.vReversalCarveOut).toBe(true);
    expect(vTopShort.vReversalMode).toBe('V_TOP_2BAR_CLIMAX_ENGULF');

    // 4. When AI Brain disables vReversalPolicy, even strict V-Bottom is blocked
    standaloneEngine.updateDirectivesFromSimLab({
      bannedSides: ['LONG'],
      vReversalPolicy: { ...aiPolicy, enabled: false },
    });
    expect(riskGuard.preCheckDeterministicGates({ ...vBottomLong, vReversalCarveOut: false })?.category).toBe('DIRECTIONAL_BAN');
  });
});
