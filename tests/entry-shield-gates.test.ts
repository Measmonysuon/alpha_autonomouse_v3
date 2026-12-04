import { riskGuard } from '../src/risk/guard';
import { evaluateAITrapShield } from '../src/ai/trap-validator';
import { applySimPairDirectives, getPairOverrides } from '../src/strategy/manager';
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
  });
});
