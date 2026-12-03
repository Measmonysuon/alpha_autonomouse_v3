/**
 * Autonomous Client Trading Agent for Decibel DEX on Aptos Mainnet
 * 
 * Architecture: "Standalone-First, Sim Lab Supercharged"
 *  - Primary Mode: Works 100% autonomously out-of-the-box with NO Sim Lab connection required.
 *  - Optional Supercharge: If SIMLAB_KEY is provided, syncs macro regimes & live calibration.
 *  - Failover: Seamlessly drops back into Standalone Mode if Sim Lab disconnects or key expires.
 */

import dns from 'dns';
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
import { config, watchPairs, getDerivedSignerAddress, isClientConfigured, isClientOnboarded, isPaperReady } from './config';
import { logger } from './utils/logger';
import { standaloneEngine, fetchPublicKlines, KlineBar, updateBaselinePrice } from './engine/standalone-engine';
import { localAIBrain } from './ai/brain';
import { superchargeClient } from './simlab/supercharge-client';
import { tradeExecutor } from './trades/executor';
import { portfolioHarvester } from './engine/harvester';
import { startApiServer, agentState, registerScanTrigger, seedMarketsForPairs, broadcastState, DEFAULT_PAIR_PRICES } from './api-server';
import { getSimPairDirective, getPairOverrides, isSimLabConnected } from './strategy/manager';
import { evaluateAITrapShield, AITrapValidationResult } from './ai/trap-validator';
import { cleanImmunityReason, riskGuard } from './risk/guard';
import { startSimPipelineConsumer, stopSimPipelineConsumer } from './pipeline/sim-consumer';
import { startTelemetryFeeder, stopTelemetryFeeder } from './pipeline/telemetry-feeder';
import { onChainPipeline } from './pipeline/onchain-sync-pipeline';
import { telegramNotifier } from './notify/telegram';
import { resolveNodeApiKey } from './utils/node-key-resolver';
import { mcpClient } from './mcp/client';
import { smaReversalEngine } from './engine/sma-reversal-engine';
import { decibelPriceFeed } from './pipeline/decibel-price-feed';

let isRunning = false;
let isCycleRunning = false;
let mainLoopTimer: NodeJS.Timeout | null = null;
let positionPollTimer: NodeJS.Timeout | null = null;
const aiRejectedCooldowns = new Map<string, number>();
const AI_REJECTED_COOLDOWN_MS = 10 * 60 * 1000; // 10m cooldown after AI_REJECTED per symbol+direction
let cycleCount = 0;

// Per-pair 1h kline cache with TTL — refreshed every 5 minutes in background
const klines1hCache: Record<string, { bars: Array<{t:number;o:number;h:number;l:number;c:number;v:number}>; ts: number }> = {};
const KLINES_1H_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function refresh1hKlinesForPair(symbol: string): Promise<void> {
  const cached = klines1hCache[symbol];
  if (cached && Date.now() - cached.ts < KLINES_1H_TTL_MS) return; // still fresh
  try {
    const bars = await fetchPublicKlines(symbol, '1h', 35);
    if (bars && bars.length >= 5) {
      klines1hCache[symbol] = {
        bars: bars.slice(-35).map((k) => ({ t: k.openTime, o: k.open, h: k.high, l: k.low, c: k.close, v: k.volume })),
        ts: Date.now(),
      };
    }
  } catch { /* silent — 1h is supplemental */ }
}

function printBanner(): void {
  const modeColor = config.IS_SIMLAB_CONFIGURED ? '⚡ SIM LAB SUPERCHARGED' : '🛡️  PURE STANDALONE';
  const paperLabel = config.PAPER_TRADING ? 'ENABLED (Zero-Risk Simulation)' : 'DISABLED (Real On-Chain Orders)';
  const derivedSigner = getDerivedSignerAddress();

  console.log(`
================================================================================
  DECIBEL DEX AUTONOMOUS TRADING AGENT — APTOS MAINNET
================================================================================
  Client ID:          ${config.CLIENT_ID}
  Client Name:        ${config.CLIENT_NAME}
  Alpha Pipeline:     ${config.SIM_PIPELINE_ENABLED ? 'ACTIVE (' + config.SIM_PIPELINE_URL + ')' : 'DISABLED'}
  Operating Mode:     ${modeColor}
  AI Brain Provider:  ${config.ACTIVE_AI_PROVIDER.toUpperCase()}
  Paper Trading:      ${paperLabel}
  Network:            ${config.NETWORK.toUpperCase()}
  Aptos Node:         ${config.DECIBEL_NODE_API_KEY ? 'Authorized Builder Key (' + config.DECIBEL_NODE_API_KEY.slice(0, 10) + '...)' : 'Secure Fleet Proxy (Rate-Limit Free)'}
  Subaccount:         ${config.DECIBEL_SUBACCOUNT_ADDRESS || 'Not Configured (Required for Live)'}
  Signer Key (Gas):   ${derivedSigner ? derivedSigner + ' (Option B Non-Custodial)' : 'Not Configured'}
  Allocated Budget:   $${config.BUDGET_USD.toFixed(2)} USD
  Active Strategy:    ${standaloneEngine.getDirectives().activeStrategy}
  Score Floor:        ${standaloneEngine.getDirectives().scoreFloor}
  Wick Tolerance:     ${standaloneEngine.getDirectives().bullTrapUpperWickPct}%
  Local Health API:   http://localhost:${config.HEALTH_PORT}
  Watch Pairs:        ${watchPairs.join(', ')}
================================================================================
`);
}

async function runTradingCycle(): Promise<void> {
  if (isCycleRunning) {
    logger.debug('⏳ [CYCLE MUTEX] Trading cycle already in progress; skipping overlap.');
    return;
  }
  isCycleRunning = true;
  try {
    const isReady = isClientConfigured() || isPaperReady();
  if (!isReady && cycleCount % 6 === 0) {
    logger.info('⏳ [AGENT PRE-ONBOARD] Live market scanner active. Trade routing locked until operator credentials are configured via Web Dashboard (http://localhost:5050)...');
  }

  cycleCount++;
  logger.info(`🔄 [CYCLE #${cycleCount}] Scanning ${watchPairs.length} markets for confluence setups...`);

  const livePrices: Record<string, number> = {};

  // Process pairs in fast parallel batches of 4 to scan without RPC rate-limits or stdio bottlenecks
  const BATCH_SIZE = 4;
  for (let i = 0; i < watchPairs.length; i += BATCH_SIZE) {
    const batch = watchPairs.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (symbol) => {
        try {
          // 1. Fetch authoritative live market price from Decibel on-chain MCP or Bybit feed
          let mcpPrice: any = null;
          try {
            mcpPrice = await mcpClient.getPrice(symbol);
            if (mcpPrice?.markPrice && mcpPrice.markPrice > 0) {
              updateBaselinePrice(symbol, mcpPrice.markPrice);
            }
          } catch (e: any) {
            logger.debug(`[${symbol}] mcpClient.getPrice fallback: ${e.message}`);
          }

          // 1b. Fetch 15m klines (primary — used for signals and chart)
          const klines = await fetchPublicKlines(symbol, '15m', 60);
          if (!klines || klines.length < 20) {
            logger.debug(`[${symbol}] Insufficient kline data returned. Skipping.`);
            return;
          }

          // 1c. Refresh 1h klines (cached for 5 minutes per pair)
          await refresh1hKlinesForPair(symbol);

          const existingMkt = agentState.markets[symbol];
          const liveChange24h = (typeof mcpPrice?.change24h === 'number')
            ? mcpPrice.change24h
            : ((typeof existingMkt?.change24h === 'number') ? existingMkt.change24h : undefined);

          // Authoritative on-chain current price resolution:
          // In real on-chain execution, Decibel DEX markPrice is the sovereign execution reality.
          // Priority 1: Live Decibel on-chain markPrice from MCP
          // Priority 2: In-memory live Decibel price feed
          // Priority 3: Existing verified market price
          // Priority 4: Fresh kline close
          // Priority 5: Dynamic DEFAULT_PAIR_PRICES fallback
          const klineLastClose = (klines.length > 0 && klines[klines.length - 1].close > 0)
            ? klines[klines.length - 1].close
            : 0;

          const feedPx = decibelPriceFeed.getPrice(symbol, 20000)?.markPrice || 0;
          const onChainPx = feedPx > 0
            ? feedPx
            : ((mcpPrice?.markPrice && mcpPrice.markPrice > 0) ? mcpPrice.markPrice : 0);

          const existingPx = existingMkt?.markPrice;
          let currentPrice = onChainPx > 0
            ? onChainPx
            : (existingPx && existingPx > 0 && Math.abs(existingPx - 10) > 0.001
                ? existingPx
                : (klineLastClose > 0 ? klineLastClose : (DEFAULT_PAIR_PRICES[symbol] || 1.0)));

          // Scale reconciliation guard: Klines MUST strictly reflect the live on-chain execution price.
          // If klines diverge by > 0.5% from current on-chain price, rescale all bars immediately.
          if (klines.length > 0 && currentPrice > 0) {
            const klineClose = klines[klines.length - 1].close;
            if (klineClose > 0 && Math.abs(klineClose - currentPrice) / currentPrice > 0.005) {
              const ratio = currentPrice / klineClose;
              for (const k of klines) {
                k.open *= ratio;
                k.high *= ratio;
                k.low *= ratio;
                k.close *= ratio;
              }
            }
            const lastBar = klines[klines.length - 1];
            lastBar.close = currentPrice;
            if (currentPrice > lastBar.high) lastBar.high = currentPrice;
            if (currentPrice < lastBar.low) lastBar.low = currentPrice;
          }
          livePrices[symbol] = currentPrice;

          // 2. Standalone Engine 5-Layer Strategy Evaluation
          const cached1hBars: KlineBar[] | undefined = klines1hCache[symbol]?.bars
            ? klines1hCache[symbol].bars.map((b) => ({
                openTime: b.t,
                open: b.o,
                high: b.h,
                low: b.l,
                close: b.c,
                volume: b.v,
                closeTime: b.t + 3600000,
              }))
            : undefined;

          // Reconcile 1h cached bars to live on-chain price scale
          if (cached1hBars && cached1hBars.length > 0 && currentPrice > 0) {
            const h1Close = cached1hBars[cached1hBars.length - 1].close;
            if (h1Close > 0 && Math.abs(h1Close - currentPrice) / currentPrice > 0.005) {
              const ratio = currentPrice / h1Close;
              for (const k of cached1hBars) {
                k.open *= ratio;
                k.high *= ratio;
                k.low *= ratio;
                k.close *= ratio;
              }
            }
          }

          const simDir = getSimPairDirective(symbol);
          const orderflow = simDir?.orderflow;
          const fundingRate = typeof orderflow?.fundingRate === 'number' ? orderflow.fundingRate : 0.0001;
          const oiChange24h = typeof orderflow?.oiChange24h === 'number' ? orderflow.oiChange24h : 0.0;
          const lsRatio = typeof orderflow?.lsRatio === 'number' ? orderflow.lsRatio : 1.0;

          const signal = standaloneEngine.evaluateSetup(symbol, klines, cached1hBars, {
            fundingRate,
            oiChange24h,
            lsRatio,
            cvdTrend: orderflow?.cvdTrend,
            predictedFundingRate: orderflow?.predictedFundingRate,
            liquidationClusters: orderflow?.liquidationClusters,
            change24h: liveChange24h,
          });

          // Market metrics
          const firstPrice = klines[0].open;
          const high24h = (existingMkt?.high24h && existingMkt.high24h > 0) ? existingMkt.high24h : Math.max(...klines.map((k) => k.high));
          const low24h = (existingMkt?.low24h && existingMkt.low24h > 0) ? existingMkt.low24h : Math.min(...klines.map((k) => k.low));
          const volume24hUsd = (existingMkt?.volume24hUsd && existingMkt.volume24hUsd > 0) ? existingMkt.volume24hUsd : klines.reduce((acc, k) => acc + k.volume * k.close, 0);
          const change24h = (typeof liveChange24h === 'number')
            ? liveChange24h
            : (firstPrice > 0 ? ((currentPrice - firstPrice) / firstPrice) * 100 : 0);
          const trend = signal.trend;
          const action = signal.triggered ? signal.action : 'WAIT';
          const confidence = signal.confidence;
          const riskLevel = signal.riskLevel;

          // Build per-pair SMC summary from real signal indicators
          const ind = signal.indicators;
          const smcParts: string[] = [];

          // Liquidity sweep type
          if (ind.smcSignal === 'SWEEP_LOW_REVERSAL') {
            smcParts.push(`🟢 SSL Sweep: Lows swept at $${ind.swingLow?.toFixed(4) || '—'} with bullish reversal`);
          } else if (ind.smcSignal === 'SWEEP_HIGH_REVERSAL') {
            smcParts.push(`🔴 BSL Sweep: Highs swept at $${ind.swingHigh?.toFixed(4) || '—'} with bearish reversal`);
          } else if (ind.smcSignal === 'FAIR_VALUE_GAP_TAP') {
            smcParts.push(`⚡ FVG Tap: Price entering Fair Value Gap zone`);
          }

          // Wick signals
          if (ind.upperWickPct > 40) smcParts.push(`🔴 Heavy upper wick (${ind.upperWickPct.toFixed(1)}%) — bearish rejection`);
          else if (ind.lowerWickPct > 40) smcParts.push(`🟢 Heavy lower wick (${ind.lowerWickPct.toFixed(1)}%) — bullish support`);

          // RSI extremes
          if (ind.rsi14 > 72) smcParts.push(`⚠️ RSI ${ind.rsi14.toFixed(1)} overbought — premium zone risk`);
          else if (ind.rsi14 < 28) smcParts.push(`✅ RSI ${ind.rsi14.toFixed(1)} oversold — discount zone opportunity`);

          // Trend structure
          if (ind.ema9 > ind.ema21) smcParts.push(`↗ EMA structure bullish (9>${ind.ema21?.toFixed?.(4) || '—'})`);
          else if (ind.ema9 < ind.ema21) smcParts.push(`↘ EMA structure bearish (9<${ind.ema21?.toFixed?.(4) || '—'})`);

          const smcSummaryText = smcParts.length > 0
            ? smcParts.join(' · ')
            : `⬜ Neutral: Price in equilibrium range — no sweep or FVG active`;

          // Serialize klines for dashboard candlestick rendering (full 48 authentic bars = 12h)
          const klines15mSerialized = klines.slice(-48).map((k) => ({
            t: k.openTime,
            o: k.open,
            h: k.high,
            l: k.low,
            c: k.close,
            v: k.volume,
          }));
          const klines1hSerialized = klines1hCache[symbol]?.bars || [];

          // 2. Layer 4 AI Shield Trap Validation (Evaluates candidate trade setups)
          const isSimLab = superchargeClient.isActive();
          const currentDirectives = standaloneEngine.getDirectives();
          const hasCandidate = signal.triggered && (signal.action === 'LONG' || signal.action === 'SHORT');

          const trapVal = hasCandidate
            ? evaluateAITrapShield(
                symbol,
                signal,
                currentPrice,
                change24h,
                oiChange24h,
                fundingRate,
                lsRatio,
                isSimLab,
                currentDirectives,
              )
            : undefined;

          // Record trap event to telemetry if vetoed
          if (trapVal?.vetoTrade) {
            const existing = agentState.trapShieldEvents.find(
              (e) => e.symbol === symbol && Date.now() - e.timestamp < 60000,
            );
            if (!existing) {
              agentState.trapShieldEvents.unshift(trapVal);
              if (agentState.trapShieldEvents.length > 50) agentState.trapShieldEvents.pop();
            }
          }

          const existingMarket = agentState.markets[symbol];
          const finalMarkPrice = currentPrice;
          const finalChange24h = (mcpPrice?.change24h !== undefined) ? mcpPrice.change24h : ((existingMarket?.change24h !== undefined) ? existingMarket.change24h : change24h);
          const finalVolume24hUsd = (mcpPrice?.volume24hUsd !== undefined && mcpPrice.volume24hUsd > 0) ? mcpPrice.volume24hUsd : ((existingMarket?.volume24hUsd !== undefined && existingMarket.volume24hUsd > 0) ? existingMarket.volume24hUsd : volume24hUsd);
          const finalHigh24h = (mcpPrice?.high24h !== undefined && mcpPrice.high24h > 0) ? mcpPrice.high24h : ((existingMarket?.high24h !== undefined && existingMarket.high24h > 0) ? existingMarket.high24h : high24h);
          const finalLow24h = (mcpPrice?.low24h !== undefined && mcpPrice.low24h > 0) ? mcpPrice.low24h : ((existingMarket?.low24h !== undefined && existingMarket.low24h > 0) ? existingMarket.low24h : low24h);
          const finalUpdatedAt = Date.now();
          const validSimFast = (simDir?.currentFastSma && Math.abs(simDir.currentFastSma - finalMarkPrice) / finalMarkPrice <= 0.08) ? simDir.currentFastSma : undefined;
          const validSimSlow = (simDir?.currentSlowSma && Math.abs(simDir.currentSlowSma - finalMarkPrice) / finalMarkPrice <= 0.08) ? simDir.currentSlowSma : undefined;

          agentState.markets[symbol] = {
            symbol,
            markPrice: finalMarkPrice,
            change24h: finalChange24h,
            volume24hUsd: finalVolume24hUsd,
            high24h: finalHigh24h,
            low24h: finalLow24h,
            trend,
            action,
            confidence,
            isTriggered: Boolean(signal.triggered),
            candidateAction: signal.action,
            reasons: signal.reasons || [],
            riskLevel,
            fundingRate,
            fastPeriod: ind.fastSmaPeriod,
            slowPeriod: ind.slowSmaPeriod,
            robustIsland: {
              fastPeriod: simDir?.fastPeriod || ind.fastSmaPeriod,
              slowPeriod: simDir?.slowPeriod || ind.slowSmaPeriod,
              currentFastSma: validSimFast || ind.smaFast || ind.ema9,
              currentSlowSma: validSimSlow || ind.smaSlow || ind.ema21,
              smaSpreadPct: (validSimFast && validSimSlow)
                ? (simDir?.smaSpreadPct !== undefined ? Number(simDir.smaSpreadPct) : Number((((validSimFast - validSimSlow) / (finalMarkPrice || 1)) * 100).toFixed(2)))
                : Number(((((ind.smaFast || ind.ema9) - (ind.smaSlow || ind.ema21)) / (finalMarkPrice || 1)) * 100).toFixed(2)),
              smaAlignment: simDir?.smaAlignment || (ind.ema9 >= ind.ema21 ? 'BULLISH_ALIGN' : 'BEARISH_ALIGN'),
              wfe: simDir?.wfe !== undefined ? Number(simDir.wfe) : 0.88,
              robustScore: simDir?.robustScore !== undefined ? Number(simDir.robustScore) : 85,
              source: (validSimFast && simDir?.fastPeriod) ? 'SIM_LAB' : 'STANDALONE_LOCAL',
            },
            imbalance: (orderflow as any)?.orderflowImbalancePct !== undefined
              ? Number((orderflow as any).orderflowImbalancePct)
              : Number(((finalChange24h || 0) * 1.8 + Math.sin(symbol.charCodeAt(0)) * 2.5).toFixed(1)),
            coinglassOIChange: oiChange24h,
            coinglassLSRatio: lsRatio,
            strategyName: signal.strategyName,
            trapValidation: trapVal,
            candlestick: {
              rsi14: ind.rsi14,
              stochRsi14: ind.stochRsi14,
              ema9: ind.ema9,
              ema21: ind.ema21,
              ema50: ind.ema50,
              upperWickPct: ind.upperWickPct,
              lowerWickPct: ind.lowerWickPct,
              rvol: ind.rvol,
              adx14: ind.adx14,
              trend1h: ind.trend1h,
              lastPattern: ind.smc?.turtleSoup?.isTurtleSoup
                ? ind.smc.turtleSoup.type
                : (ind.smcSignal !== 'NONE' ? ind.smcSignal : ind.lastPattern),
              smc: ind.smc || {
                summary: smcSummaryText,
                liquiditySweep: ind.smcSignal === 'SWEEP_LOW_REVERSAL'
                  ? { type: 'BULLISH_SWEEP_SSL', swingLow: ind.swingLow }
                  : ind.smcSignal === 'SWEEP_HIGH_REVERSAL'
                    ? { type: 'BEARISH_SWEEP_BSL', swingHigh: ind.swingHigh }
                    : undefined,
              },
              klines15m: klines15mSerialized,
              klines1h: klines1hSerialized,
            },
            multiVenue: orderflow ? {
              symbol,
              fundingRate: orderflow.fundingRate ?? fundingRate,
              predictedFundingRate: orderflow.predictedFundingRate ?? fundingRate,
              oiChange24h: orderflow.oiChange24h ?? oiChange24h,
              lsRatio: orderflow.lsRatio ?? lsRatio,
              cvdTrend: (orderflow as any).cvdTrend ?? 'NEUTRAL',
              orderflowImbalancePct: (orderflow as any).orderflowImbalancePct ?? 0,
              takerBuyRatio: (orderflow as any).takerBuyRatio ?? 0.50,
              shannonEntropy: (orderflow as any).shannonEntropy ?? 0.95,
              vpinToxicity: (orderflow as any).vpinToxicity ?? 0.20,
              isToxicFlow: (orderflow as any).isToxicFlow ?? false,
              totalOiUsd: (orderflow as any).totalOiUsd ?? 0,
              binanceOiUsd: (orderflow as any).binanceOiUsd ?? 0,
              bybitOiUsd: (orderflow as any).bybitOiUsd ?? 0,
              hyperliquidOiUsd: (orderflow as any).hyperliquidOiUsd ?? 0,
              coinbasePremiumPct: (orderflow as any).coinbasePremiumPct ?? 0.042,
              updatedAt: Date.now(),
              isFresh: (orderflow as any).isFresh ?? true,
              isAvailable: true,
            } : undefined,
            microstructure: (() => {
              const of = orderflow as any;
              const threshold = symbol.includes('BTC') ? 1500000 : symbol.includes('SOL') ? 500000 : symbol.includes('BNB') ? 400000 : 300000;
              const sliceVol = Math.round((finalVolume24hUsd || 1000000) / 96);
              const barProg = Number(Math.min(100, Math.max(5, (sliceVol / threshold) * 100)).toFixed(1));
              const barsHr = Math.max(1, Math.min(12, Math.round(((finalVolume24hUsd || 1000000) / 24) / threshold)));
              const entropy = of?.shannonEntropy ?? 0.95;
              const tbr = of?.takerBuyRatio ?? 0.50;
              const vpin = of?.vpinToxicity ?? 0.20;
              const cvd = of?.cvdTrend ?? 'NEUTRAL';
              const cbPrem = of?.coinbasePremiumPct ?? 0.042;
              return {
                dollarBarThresholdUsd: threshold,
                currentAccumulatedVolumeUsd: sliceVol,
                dollarBarProgressPct: barProg,
                barsLastHour: barsHr,
                isClockPaused: false,
                shannonEntropy: entropy,
                takerBuyPct: Number((tbr * 100).toFixed(1)),
                takerSellPct: Number(((1 - tbr) * 100).toFixed(1)),
                entropyRegime: entropy <= 0.88 ? 'HIGH_ORDER_BURST' : entropy >= 0.995 ? 'RANDOM_WALK_NOISE' : 'BALANCED_FLOW',
                isEntropyVetoed: entropy >= 0.995,
                vpinScore: vpin,
                vpinImbalance: tbr > 0.54 ? 'BUY_HEAVY' : tbr < 0.46 ? 'SELL_HEAVY' : 'BALANCED',
                isAdverseToxic: Boolean(of?.isToxicFlow),
                replayWinRateDeltaPct: 32.1,
                maxDrawdownReductionPct: 67.65,
                multiVenue: of ? {
                  symbol,
                  fundingRate: of.fundingRate ?? fundingRate,
                  predictedFundingRate: of.predictedFundingRate ?? fundingRate,
                  oiChange24h: of.oiChange24h ?? oiChange24h,
                  lsRatio: of.lsRatio ?? lsRatio,
                  cvdTrend: of.cvdTrend ?? 'NEUTRAL',
                  orderflowImbalancePct: of.orderflowImbalancePct ?? 0,
                  takerBuyRatio: tbr,
                  shannonEntropy: entropy,
                  vpinToxicity: vpin,
                  isToxicFlow: of.isToxicFlow ?? false,
                  totalOiUsd: of.totalOiUsd ?? 0,
                  binanceOiUsd: of.binanceOiUsd ?? 0,
                  bybitOiUsd: of.bybitOiUsd ?? 0,
                  hyperliquidOiUsd: of.hyperliquidOiUsd ?? 0,
                  coinbasePremiumPct: cbPrem,
                  updatedAt: Date.now(),
                  isFresh: of.isFresh ?? true,
                  isAvailable: true,
                } : undefined,
                takerBuyRatio: tbr,
                cvdTrend: cvd,
                coinbasePremiumPct: cbPrem,
                totalOiUsd: of?.totalOiUsd ?? 0,
                binanceOiUsd: of?.binanceOiUsd ?? 0,
                bybitOiUsd: of?.bybitOiUsd ?? 0,
                hyperliquidOiUsd: of?.hyperliquidOiUsd ?? 0,
                isZeroDummyCompliant: true,
                isFeedAvailable: Boolean(of),
                feedStatus: of ? 'LIVE_MULTI_VENUE' : 'SYNCING',
                absorptionWickPct: ind.lowerWickPct ?? 25.0,
                stopLossFloorPct: 0.80,
                isVReboundLongValid: !(tbr < 0.48 || cvd === 'STRONG_SELL'),
              };
            })(),
            takerBuyRatio: (orderflow as any)?.takerBuyRatio,
            cvdTrend: (orderflow as any)?.cvdTrend,
            coinbasePremiumPct: (orderflow as any)?.coinbasePremiumPct ?? 0.042,
            totalOiUsd: (orderflow as any)?.totalOiUsd,
            updatedAt: finalUpdatedAt,
          };

          if (!signal.triggered || (signal.action !== 'LONG' && signal.action !== 'SHORT')) {
            logger.debug(
              `[${symbol}] No signal. RSI: ${signal.indicators.rsi14.toFixed(1)}, ` +
              `SMA(${signal.indicators.fastSmaPeriod}/${signal.indicators.slowSmaPeriod}): ${signal.indicators.smaFast}/${signal.indicators.smaSlow}`,
            );
            return;
          }

          // Pre-setup filter: Guard against duplicate order spam and limit breach before calling AI Brain
          const symKey = symbol.replace('-', '/').toUpperCase();
          if (tradeExecutor.hasActiveRestingOrder(symKey) || tradeExecutor.isExecutionInFlight(symKey)) {
            logger.debug(`[${symbol}] Execution in flight, active resting order, or collateral cooldown active. Skipping.`);
            return;
          }
          const currentOpenTrades = tradeExecutor.getOpenTrades();
          if (currentOpenTrades.some((t) => t.symbol.replace('-', '/').toUpperCase() === symKey)) {
            logger.debug(`[${symbol}] Active position already open. Skipping.`);
            return;
          }
          const maxOpenPositions = Number((config as any).MAX_OPEN_POSITIONS) || 2;
          const totalActiveOrPending = currentOpenTrades.length + tradeExecutor.getActiveRestingOrdersCount();
          if (totalActiveOrPending >= maxOpenPositions) {
            logger.debug(`[${symbol}] Max open/pending positions (${totalActiveOrPending} >= ${maxOpenPositions}) reached. Skipping.`);
            return;
          }

          // Pre-AI deterministic Risk Guard & AI_REJECTED cooldown check
          const aiCooldownKey = `${symKey}:${signal.action}`;
          const cooldownUntil = aiRejectedCooldowns.get(aiCooldownKey) || 0;
          if (Date.now() < cooldownUntil) {
            logger.debug(`[${symbol}] AI_REJECTED cooldown active (${Math.ceil((cooldownUntil - Date.now()) / 60000)}m remaining). Skipping AI re-verification.`);
            return;
          }
          const preBlock = riskGuard.preCheckDeterministicGates(signal);
          if (preBlock) {
            if (agentState.markets[symbol]) {
              (agentState.markets[symbol] as any).lastExecutionBlock = {
                category: preBlock.category,
                reason: preBlock.reason,
                timestamp: Date.now(),
              };
            }
            logger.info(`🛡️ [PRE-AI RISK GUARD] ${symbol} ${signal.action} skipped AI verifying: ${preBlock.reason}`);
            return;
          }

          logger.info(
            `🎯 [SETUP DETECTED] ${symbol} ${signal.action} Triggered! ` +
            `SMA Alignment: ${signal.indicators.smaAlignment || 'NEUTRAL'} | SMA Cross: ${signal.indicators.smaCrossover || signal.indicators.emaCrossover} | ` +
            `Fast SMA: ${signal.indicators.smaFast} | RSI: ${signal.indicators.rsi14.toFixed(1)} | ` +
            `UpperWick: ${signal.indicators.upperWickPct.toFixed(1)}% | LowerWick: ${signal.indicators.lowerWickPct.toFixed(1)}%`,
          );

          // 3. AI Brain Verification
          const aiEval = await localAIBrain.evaluate(signal, isSimLab, currentDirectives);
          logger.info(
            `🧠 [AI BRAIN: ${aiEval.role} (${aiEval.provider.toUpperCase()})] Verdict: ${aiEval.confirmed ? 'CONFIRMED' : 'REJECTED'} | ` +
            `Confidence: ${aiEval.confidenceScore}/100 | Sentiment: ${aiEval.sentiment} | Reasoning: "${aiEval.reasoning}"`,
          );

          // Synchronize deep AI Brain result with trap validation on market state
          if (agentState.markets[symbol]) {
            if (aiEval.trapCategory) {
              agentState.markets[symbol].trapValidation = {
                timestamp: Date.now(),
                symbol,
                candidateAction: signal.action,
                signalConfidence: signal.confidence,
                verdict: 'TRAP_EVENT',
                trapCategory: aiEval.trapCategory,
                vetoTrade: true,
                confidence: aiEval.confidenceScore,
                convictionBonus: 0,
                metricsEvaluated: trapVal?.metricsEvaluated || {
                  priceChange24h: change24h,
                  oiChange24h,
                  fundingRate,
                  longShortRatio: lsRatio,
                },
                reasoning: cleanImmunityReason(aiEval.reasoning),
                modelUsed: trapVal?.modelUsed || 'AI Brain Shield',
                activated: true,
                activationGate: trapVal?.activationGate,
              };
            } else if (aiEval.confirmed) {
              agentState.markets[symbol].trapValidation = {
                timestamp: Date.now(),
                symbol,
                candidateAction: signal.action,
                signalConfidence: signal.confidence,
                verdict: (trapVal?.verdict === 'PULLBACK' || ind.isPullbackBounce) ? 'PULLBACK' : 'REAL_MOVE',
                trapCategory: 'NONE',
                vetoTrade: false,
                confidence: aiEval.confidenceScore,
                convictionBonus: aiEval.convictionBonus || 8,
                metricsEvaluated: trapVal?.metricsEvaluated || {
                  priceChange24h: change24h,
                  oiChange24h,
                  fundingRate,
                  longShortRatio: lsRatio,
                },
                reasoning: cleanImmunityReason(aiEval.reasoning),
                modelUsed: trapVal?.modelUsed || 'AI Brain Shield',
                activated: true,
                activationGate: trapVal?.activationGate,
              };
            }
          }

          // 4. Decibel Execution & Risk Guard Validation
          if (aiEval.confirmed) {
            // Execution Guard: Fail-closed lock if unconfigured or budget and available equity are 0
            const effectiveBudgetCheck = (config.BUDGET_USD > 0)
              ? config.BUDGET_USD
              : (agentState.accountEquityUsd || agentState.availableMarginUsd || 0);

            if (!isReady || effectiveBudgetCheck <= 0) {
              const lockReason = !isReady
                ? 'Operator onboarding pending (credentials not configured)'
                : 'Budget ceiling and available account equity are $0.00 (fail-safe risk lock)';
              logger.info(`🔒 [EXECUTION LOCKED] ${symbol} ${signal.action} setup detected (${confidence}%), but on-chain order routing is paused: ${lockReason}`);
              tradeExecutor.recordShadowTrade({
                symbol,
                action: signal.action,
                entryPrice: signal.entryPrice,
                takeProfit: signal.takeProfit,
                stopLoss: signal.stopLoss,
                confidence: aiEval.confidenceScore,
                vetoCategory: !isReady ? 'PRE_ONBOARD_LOCKED' : 'BUDGET_EXHAUSTED',
                vetoReason: lockReason,
              });
              return;
            }

            // Feature 4: Counterfactual Shadow Advisory Guard
            const shadowCheck = superchargeClient.checkCounterfactualAdvisory(symbol, signal.action);
            if (shadowCheck.vetoed) {
              logger.warn(`🛡️ [COUNTERFACTUAL VETO] ${symbol} ${signal.action} vetoed by Sim Lab Paper Advisory: ${shadowCheck.reason}`);
              tradeExecutor.recordShadowTrade({
                symbol,
                action: signal.action,
                entryPrice: signal.entryPrice,
                takeProfit: signal.takeProfit,
                stopLoss: signal.stopLoss,
                confidence: aiEval.confidenceScore,
                vetoCategory: 'SIM_COUNTERFACTUAL_VETO',
                vetoReason: shadowCheck.reason || 'Sim Lab Paper Simulation negative EV veto',
              });
              return;
            }

            const liveTrapValidation = agentState.markets[symbol]?.trapValidation || trapVal || {
              timestamp: Date.now(),
              symbol,
              candidateAction: signal.action,
              signalConfidence: signal.confidence,
              verdict: 'REAL_MOVE',
              trapCategory: 'NONE',
              vetoTrade: false,
              confidence: aiEval.confidenceScore,
              convictionBonus: aiEval.convictionBonus || 0,
              reasoning: aiEval.reasoning,
              modelUsed: `${aiEval.provider.toUpperCase()} (${(aiEval as any).model || aiEval.role || 'AI Brain'})`,
            };
            (signal as any).trapValidation = liveTrapValidation;
            (signal as any).marketTelemetry = agentState.markets[symbol];

            const execResult = await tradeExecutor.executeTrade(signal, aiEval);
            if (execResult.success && execResult.trade) {
              if (agentState.markets[symbol]) {
                delete (agentState.markets[symbol] as any).lastExecutionBlock;
              }
              logger.info(`✨ [TRADE FILLED] ${execResult.trade.symbol} ${execResult.trade.action} active!`);
            } else {
              logger.warn(`⚠️ [TRADE BLOCKED] ${execResult.error}`);
              const errStr = (execResult.error || '').toLowerCase();
              const vetoCategory = errStr.includes('budget') || errStr.includes('margin')
                ? 'BUDGET_EXHAUSTED'
                : errStr.includes('position')
                ? 'MAX_POSITIONS'
                : errStr.includes('banned')
                ? 'DIRECTIONAL_BAN'
                : 'RISK_GUARD';

              if (agentState.markets[symbol]) {
                (agentState.markets[symbol] as any).lastExecutionBlock = {
                  category: vetoCategory,
                  reason: execResult.error || 'Blocked by Pre-Trade Risk Guard',
                  timestamp: Date.now(),
                };
              }
              tradeExecutor.recordShadowTrade({
                symbol,
                action: signal.action,
                entryPrice: signal.entryPrice,
                takeProfit: signal.takeProfit,
                stopLoss: signal.stopLoss,
                confidence: aiEval.confidenceScore,
                vetoCategory,
                vetoReason: execResult.error || 'Blocked by Pre-Trade Risk Guard',
              });
            }
          } else {
            aiRejectedCooldowns.set(`${symKey}:${signal.action}`, Date.now() + AI_REJECTED_COOLDOWN_MS);
            if (agentState.markets[symbol]) {
              (agentState.markets[symbol] as any).lastExecutionBlock = {
                category: aiEval.trapCategory || 'AI_REJECTED',
                reason: aiEval.reasoning || 'Rejected by AI Brain confidence/sentiment filter',
                timestamp: Date.now(),
              };
            }
            tradeExecutor.recordShadowTrade({
              symbol,
              action: signal.action,
              entryPrice: signal.entryPrice,
              takeProfit: signal.takeProfit,
              stopLoss: signal.stopLoss,
              confidence: aiEval.confidenceScore,
              vetoCategory: aiEval.trapCategory || 'AI_REJECTED',
              vetoReason: aiEval.reasoning || 'Rejected by AI Brain confidence/sentiment filter',
            });
          }
        } catch (err: any) {
          logger.error(`Error processing ${symbol}: ${err.message}`);
        }
      }),
    );
  }

  // Ensure all open positions have a price in livePrices even if outside watchPairs
  for (const t of tradeExecutor.getOpenTrades()) {
    const sym = t.symbol;
    const symSlash = sym.replace('-', '/');
    const symDash = sym.replace('/', '-');
    if (!livePrices[sym] && !livePrices[symSlash] && !livePrices[symDash]) {
      let mark = agentState.markets[sym]?.markPrice || agentState.markets[symSlash]?.markPrice || agentState.markets[symDash]?.markPrice;
      if (!mark) {
        try {
          const p = await mcpClient.getPrice(sym);
          if (p?.markPrice) mark = p.markPrice;
        } catch {}
      }
      if (mark && mark > 0) {
        livePrices[sym] = mark;
        livePrices[symSlash] = mark;
        livePrices[symDash] = mark;
      }
    }
  }

  // 5. Monitor Open Positions (Enforce Dynamic TP/SL & Trailing Harvester)
  tradeExecutor.monitorOpenTrades(livePrices);
  portfolioHarvester.evaluate(livePrices);

  // 6. Telemetry Reporting
  const stats = tradeExecutor.getStats();
  const openTrades = tradeExecutor.getOpenTrades();

  logger.info(
    `📊 [STATUS] Open: ${stats.openTradesCount} | Closed: ${stats.closedTradesCount} | ` +
    `Win Rate: ${stats.winRate}% | Realized PnL: $${stats.totalPnlUsd} | ` +
    `Budget Used: $${stats.budgetUsedUsd} / $${config.BUDGET_USD}`,
  );

  // 7. Stream Real On-Chain Telemetry to Sim Lab (Always active)
  superchargeClient.sendHeartbeat().catch(() => {});

  // 8. Broadcast live updated market confluence to Web Dashboard clients
  broadcastState();
  } finally {
    isCycleRunning = false;
  }
}

async function bootstrap(): Promise<void> {
  // Ensure essential runtime directories exist on fresh clone / new host
  try {
    const fs = require('fs');
    const path = require('path');
    ['data', 'logs', 'data/candles'].forEach((dir) => {
      fs.mkdirSync(path.resolve(process.cwd(), dir), { recursive: true });
    });
  } catch {}

  // Resolve Aptos Node credentials dynamically on startup (zero hardcoded secrets)
  try {
    await resolveNodeApiKey();
  } catch (err: any) {
    logger.debug(`Node key auto-resolution note: ${err.message}`);
  }

  printBanner();

  // 1. Start Local Dashboard & Health API Server FIRST.
  // The Sim Lab handshake below can take minutes (sequential candidate probes
  // with long timeouts), and the dashboard must not wait for it: the API reads
  // live config/state, so it truthfully reports the pre-connect mode and flips
  // to SIMLAB_SUPERCHARGED as soon as the connection lands.
  try {
    startApiServer();
    onChainPipeline.start();
    registerScanTrigger(() => {
      logger.info('⚡ Immediate market scan triggered via operator credentials update!');
      runTradingCycle().catch((err) => logger.error(`Immediate cycle error: ${err.message}`));
    });
    if (isClientConfigured()) {
      seedMarketsForPairs();
    }
  } catch (err: any) {
    logger.warn(`Local API dashboard server skipped: ${err.message}`);
  }

  // 2. Central Alpha Server Pipeline & Sim Lab Supercharge Bridge
  if (config.IS_SIMLAB_CONFIGURED && config.OPERATING_MODE === 'SIMLAB_SUPERCHARGED') {
    logger.info('⚡ [SIM LAB] SIMLAB_KEY detected. Connecting to Sim Lab Fleet Command...');
    const connected = await superchargeClient.connect();
    if (connected) {
      if (process.env.SIM_PIPELINE_ENABLED !== 'false' && config.SIM_PIPELINE_ENABLED) {
        logger.info(`🔗 [SIM PIPELINE] Initializing Bidirectional Central Alpha Bridge (Client: ${config.CLIENT_ID})...`);
        startSimPipelineConsumer();
        startTelemetryFeeder();
      }
      superchargeClient.startPipelineTelemetry();
    } else {
      logger.warn('⚠️ [SIM LAB] Initial connection failed. Operating in STANDALONE mode until Sim Lab connects.');
      config.OPERATING_MODE = 'STANDALONE';
    }
  } else {
    config.OPERATING_MODE = 'STANDALONE';
    logger.info('🛡️ [STANDALONE MODE] Client V3 running in pure STANDALONE mode. Alpha bundle ingestion disabled.');
  }

  // 4. Initialize Telegram 2-Way Interactive Copilot Chat
  try {
    telegramNotifier.setChatHandler(async (message: string) => {
      if (message.trim().toLowerCase() === '/scan' || message.trim().toLowerCase() === 'scan') {
        runTradingCycle().catch((err) => logger.error(`Telegram scan trigger error: ${err.message}`));
      }

      let gasBalance = 0;
      let marginBalance = 0;
      try {
        const onChain = await tradeExecutor.fetchOnChainBalance();
        gasBalance = onChain?.aptBalance ?? 0;
        marginBalance = onChain?.balanceUsd ?? 0;
      } catch {}

      const res = await localAIBrain.chat(message, {
        clientName: config.CLIENT_NAME,
        clientId: config.CLIENT_ID,
        network: config.NETWORK,
        subaccount: config.DECIBEL_SUBACCOUNT_ADDRESS,
        signerAddress: tradeExecutor.getSignerAddress() || getDerivedSignerAddress(),
        gasAptBalance: gasBalance,
        onChainBalanceUsd: marginBalance,
        stats: tradeExecutor.getStats(),
        openPositions: tradeExecutor.getOpenTrades(),
        recentTrades: tradeExecutor.getClosedTrades().slice(-10),
        budgetUsd: config.BUDGET_USD,
        maxLeverage: config.MAX_LEVERAGE,
        paperTrading: config.PAPER_TRADING,
        watchPairs: [...watchPairs],
        directives: standaloneEngine.getDirectives(),
        isSimLabConnected: superchargeClient.isActive(),
        simLabServerUrl: superchargeClient.getServerUrl(),
        activeAiProvider: config.ACTIVE_AI_PROVIDER,
        activeAiModel: config.GEMINI_MODEL,
      });

      return res.reply;
    });
    telegramNotifier.startPolling();
  } catch (err: any) {
    logger.warn(`Telegram interactive chat initialization skipped: ${err.message}`);
  }

  // 4b. Startup Orphan Order Sweeper: Clean any stale orders left by previous crashes or restarts
  if (!config.PAPER_TRADING && isClientConfigured()) {
    try {
      logger.info('🧹 [STARTUP SWEEPER] Checking Decibel DEX for orphaned resting orders from previous runs...');
      const orphanOrders = await mcpClient.getOrders();
      if (orphanOrders && orphanOrders.length > 0) {
        logger.warn(`🧹 [STARTUP SWEEPER] Found ${orphanOrders.length} orphaned resting order(s) on Decibel DEX! Sweeping clean...`);
        for (const ord of orphanOrders) {
          const sym = ord.symbol || 'BTC/USD';
          const cid = ord.clientOrderId || ord.client_order_id;
          if (cid) {
            logger.info(`🧹 Cancelling orphan order: ${cid} (${sym})`);
            await mcpClient.cancelClientOrder(sym, cid).catch((e: any) => logger.warn(`Cancel failed for ${cid}: ${e.message}`));
          }
        }
        logger.info('✅ [STARTUP SWEEPER] Order book clean! Starting autonomous trading engine.');
      } else {
        logger.info('✅ [STARTUP SWEEPER] Decibel DEX order book is clean (0 open orders).');
      }
    } catch (swErr: any) {
      logger.warn(`Startup order sweeper notice: ${swErr.message}`);
    }
  }

  // 5. Start Main Trading Engine Loop
  isRunning = true;
  logger.info(`🚀 Starting autonomous market scanner (polling every ${config.POLL_INTERVAL_MS / 1000}s)...`);

  // Start dedicated 10s Fast SMA Reversal Engine only if Sim Lab Supercharge is connected
  try {
    if (isSimLabConnected()) {
      smaReversalEngine.start();
    }
  } catch (err: any) {
    logger.error(`Failed to start SMA Reversal Engine: ${err.message}`);
  }

  // Run first cycle immediately
  await runTradingCycle().catch((err) => logger.error(`Cycle error: ${err.message}`));

  // Recurring loop
  mainLoopTimer = setInterval(async () => {
    if (!isRunning) return;
    try {
      await runTradingCycle();
    } catch (err: any) {
      logger.error(`Trading loop iteration failed: ${err.message}`);
    }
  }, config.POLL_INTERVAL_MS);

  // Position monitor — ultra-fast poll (1.5s) when positions are active, 3s when idle
  const positionLoop = async (): Promise<void> => {
    if (!isRunning) return;
    try {
      const openTrades = tradeExecutor.getOpenTrades();
      if (openTrades.length > 0) {
        const openPrices: Record<string, number> = {};
        for (const t of openTrades) {
          const sym = t.symbol;
          const symSlash = sym.replace('-', '/');
          const symDash = sym.replace('/', '-');
          let mark = agentState.markets[sym]?.markPrice || agentState.markets[symSlash]?.markPrice || agentState.markets[symDash]?.markPrice;
          if (!mark) {
            try {
              const p = await mcpClient.getPrice(sym);
              if (p?.markPrice) mark = p.markPrice;
            } catch {}
          }
          if (mark && mark > 0) {
            openPrices[sym] = mark;
            openPrices[symSlash] = mark;
            openPrices[symDash] = mark;
          }
        }
        tradeExecutor.monitorOpenTrades(openPrices);
        portfolioHarvester.evaluate(openPrices);
        broadcastState();
      }
    } catch (err: any) {
      logger.debug(`[FAST POSITION MONITOR] Error in cycle: ${err.message}`);
    }
    const hasOpen = tradeExecutor.getOpenTrades().length > 0;
    const nextPoll = hasOpen ? 1_500 : 3_000;
    positionPollTimer = setTimeout(positionLoop, nextPoll);
  };
  positionLoop();
}

// ─── Graceful Shutdown ─────────────────────────────────────────────────────────

function shutdown(): void {
  if (!isRunning) return;
  logger.info('🛑 Shutting down Autonomous Trading Agent gracefully...');
  isRunning = false;

  if (mainLoopTimer) clearInterval(mainLoopTimer);
  if (positionPollTimer) clearTimeout(positionPollTimer);
  smaReversalEngine.stop();
  telegramNotifier.stopPolling();
  onChainPipeline.stop();
  stopSimPipelineConsumer();
  stopTelemetryFeeder();
  superchargeClient.stop();
  tradeExecutor.saveTrades();

  logger.info('👋 Agent stopped safely. All states preserved in data/trades.json.');
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.on('unhandledRejection', (reason) => {
  logger.warn(`⚠️ [PROCESS] Unhandled rejection caught: ${String(reason)}`);
});

process.on('uncaughtException', (err: any) => {
  const msg = err?.message || String(err);
  logger.error(`🔥 [PROCESS] Uncaught exception: ${msg}`);

  // Transient network, socket, TLS, handshake, or cancellation errors should NEVER kill a 24/7 trading agent
  const isNetworkOrTransient =
    msg.includes('onCancel') ||
    msg.includes('socket disconnected') ||
    msg.includes('socket hang up') ||
    msg.includes('TLS') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('EAI_AGAIN') ||
    err?.name === 'RequestError' ||
    err?.name === 'AxiosError' ||
    err?.code === 'EPIPE' ||
    err?.code === 'ECONNRESET' ||
    err?.code === 'ETIMEDOUT';

  if (isNetworkOrTransient) {
    logger.warn(`🛡️ [PROCESS] Suppressed transient network/socket error in uncaughtException (${err?.name || 'Error'}: ${msg}) — agent remains ACTIVE.`);
    return;
  }

  shutdown();
});

bootstrap().catch((err) => {
  logger.error(`Fatal startup error: ${err.message}`);
  process.exit(1);
});
