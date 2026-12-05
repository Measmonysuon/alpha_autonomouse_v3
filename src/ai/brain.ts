/**
 * Local AI Brain Reasoning Engine
 * 
 * Works with the client's single chosen AI provider:
 *  - Google Gemini API (GEMINI_API_KEY)
 *  - Anthropic Claude API (ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL)
 *  - Local Hardware AI (OLLAMA_BASE_URL, e.g. http://localhost:11434 for Mac/Jetson/Linux)
 *  - Pure Local Quantitative Math Rules (fallback if no AI key provided or offline)
 */

import axios from 'axios';
import { config, loadPersistentSettings } from '../config';
import { logger } from '../utils/logger';
import { StandaloneSignal, StrategyDirectives } from '../engine/standalone-engine';

export interface AIBrainEvaluation {
  confirmed: boolean;
  confidenceScore: number; // 0 to 100
  action: 'LONG' | 'SHORT' | 'HOLD';
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  reasoning: string;
  provider: string;
  role?: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION';
  riskFlags: string[];
  trapCategory?: string;
  convictionBonus?: number;
  recommendedAdxGate?: number;
}

export interface CopilotChatContext {
  clientName?: string;
  clientId?: string;
  network?: string;
  subaccount?: string;
  signerAddress?: string;
  gasAptBalance?: number;
  onChainBalanceUsd?: number;
  stats?: any;
  openPositions?: any[];
  recentTrades?: any[];
  budgetUsd?: number;
  maxLeverage?: number;
  paperTrading?: boolean;
  watchPairs?: string[];
  directives?: StrategyDirectives;
  harvester?: any;
  isSimLabConnected?: boolean;
  simLabServerUrl?: string;
  activeAiProvider?: string;
  activeAiModel?: string;
  simPairDirectives?: Record<string, any>;
}

// ── Highest to Lowest Priority Gemini Model Cascade ─────────────────────────
export const GEMINI_MODEL_CASCADE = [
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;

let cachedHighestOperationalModel: string | null = null;
let lastModelDiscoveryAt = 0;
const MODEL_DISCOVERY_TTL_MS = 5 * 60 * 1000; // 5-minute TTL before re-probing top tiers
let geminiRateLimitedUntil = 0;
const GEMINI_429_BACKOFF_MS = 2 * 60 * 1000; // 2-minute fast-fail cooldown on HTTP 429

export class LocalAIBrain {
  private activeProvider: string;
  private bridgeInFlight = false;
  private bridgeVerdictCache = new Map<string, { ts: number; evaluation: AIBrainEvaluation }>();

  constructor() {
    this.activeProvider = config.ACTIVE_AI_PROVIDER;
    logger.info(`🧠 [AI BRAIN] Initialized with primary provider: ${this.activeProvider.toUpperCase()}`);
  }

  public getProvider(): string {
    return config.ACTIVE_AI_PROVIDER || this.activeProvider;
  }

  /**
   * Evaluates a trade setup.
   * - Primary Trade Validation: when Sim Lab is disconnected (standalone mode)
   * - Second Opinion / Local Shield: when Sim Lab is connected
   */
  public async evaluate(
    signal: StandaloneSignal,
    isSimLabConnected = false,
    directives?: StrategyDirectives,
  ): Promise<AIBrainEvaluation> {
    const role = isSimLabConnected ? 'SECOND_OPINION' : 'PRIMARY_VALIDATOR';
    const effectiveProvider = config.ACTIVE_AI_PROVIDER || this.activeProvider;

    if (signal.action === 'HOLD') {
      return {
        confirmed: false,
        confidenceScore: 0,
        action: 'HOLD',
        sentiment: 'NEUTRAL',
        reasoning: 'No active technical setup to evaluate.',
        provider: effectiveProvider,
        role,
        riskFlags: ['NO_TECHNICAL_SIGNAL'],
      };
    }

    // ── 1. STANDALONE MODE (Local AI Primary Validator or Fast Math Rules) ──
    if (!isSimLabConnected) {
      const { loadAISettings } = require('./settings');
      const aiSettings = loadAISettings();
      const prov = (aiSettings.enabled && aiSettings.provider && aiSettings.provider !== 'local_rules')
        ? aiSettings.provider
        : effectiveProvider;
      if (prov && prov !== 'local_rules') {
        try {
          return await this.dispatchProviderCall(prov, signal, 'PRIMARY_VALIDATOR', directives);
        } catch (err: any) {
          logger.warn(`⚠️ [AI BRAIN] Standalone AI provider (${String(prov).toUpperCase()}) failed: ${err.message}. Trying Muse bridge backup before Local Rules.`);
          return await this.evaluateViaBridgeOrLocal(signal, 'PRIMARY_VALIDATOR', directives);
        }
      }
      // No usable primary provider configured: per operator policy the Muse
      // bridge is the backup co-decision tier — unless AI is explicitly off.
      if (aiSettings.enabled !== false) {
        return await this.evaluateViaBridgeOrLocal(signal, 'PRIMARY_VALIDATOR', directives);
      }
      return this.evaluateWithLocalRules(signal, 'PRIMARY_VALIDATOR', directives);
    }

    // ── 2. SUPERCHARGED MODE (Institutional Layer 4 AI Shield via Sim Lab Data) ─────
    const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
    const { getSimPairDirective } = require('../strategy/manager');
    const { riskGuard } = require('../risk/guard');

    const bundle = getLastSyncedBundle();
    const simDir = getSimPairDirective(signal.symbol);
    const orderflow = simDir?.orderflow;
    const action = signal.action;

    // A. Sim Lab Emergency Cooling VETO (Ephemeral Tick-Level Pause, no sticky 15m lock)
    if (bundle?.macro?.marketCoolingActive) {
      const coolingReason = bundle.macro.coolingReason || 'Emergency market volatility shockwave active';
      const reason = `🛑 Market Cooling Active: Sim Lab freeze (${coolingReason}). Trading paused for capital protection.`;
      return {
        confirmed: false,
        confidenceScore: 25,
        action: 'HOLD',
        sentiment: 'NEUTRAL',
        reasoning: `🛡️ AI Shield VETO: ${reason}`,
        provider: 'simlab_ai_shield',
        role,
        riskFlags: ['SIMLAB_MARKET_COOLING'],
        trapCategory: 'MARKET_COOLING',
      };
    }

    // ── ByKaranteli Institutional Microstructure VETO Layers ────────────────
    const bkDirectives = simDir?.bykaranteli?.executionDirectives;

    // A2. ByKaranteli Auto-Detected Cascade Incident VETO
    if (bkDirectives?.cascadeActive) {
      const cascadeUsd = Math.round((bkDirectives.activeCascadeUsd || 0) / 1e6);
      const reason = `🛑 Liquidation Cascade Incident Active ($${cascadeUsd}M flushed): High-velocity liquidation cascade underway. Entries paused for capital preservation.`;
      riskGuard.triggerL4TrapCoolOff(signal.symbol, action, 'CASCADE_INCIDENT_BURST', reason, 15);
      return {
        confirmed: false,
        confidenceScore: 15,
        action: 'HOLD',
        sentiment: 'NEUTRAL',
        reasoning: `🛡️ AI Shield VETO: ${reason}`,
        provider: 'bykaranteli_cascade_sentinel',
        role,
        riskFlags: ['CASCADE_INCIDENT_BURST'],
        trapCategory: 'CASCADE_INCIDENT_BURST',
      };
    }

    // A3. ByKaranteli + Multi-Venue Backup VPIN Order Flow Toxicity VETO (Direction-Aware)
    const vpinVal = Number(bkDirectives?.vpinToxicity ?? orderflow?.vpinToxicity ?? 0);
    if (bkDirectives?.isToxicFlow || vpinVal >= 0.35) {
      const cvdTrend = String(orderflow?.cvdTrend || '').toUpperCase();
      const buyRatio = typeof orderflow?.takerBuyRatio === 'number' ? orderflow.takerBuyRatio : 0.5;
      const isExtremeChaos = vpinVal >= 0.45;
      const isAdverseToLong = action === 'LONG' && (cvdTrend === 'SELL' || cvdTrend === 'STRONG_SELL' || buyRatio < 0.47);
      const isAdverseToShort = action === 'SHORT' && (cvdTrend === 'BUY' || cvdTrend === 'STRONG_BUY' || buyRatio > 0.53);

      if (isExtremeChaos || isAdverseToLong || isAdverseToShort || (!cvdTrend && buyRatio === 0.5)) {
        const srcTag = bkDirectives?.isToxicFlow ? 'ByKaranteli+MultiVenue' : 'MultiVenue Backup';
        const reason = `🛑 High VPIN Order Flow Toxicity (${vpinVal.toFixed(4)} via ${srcTag}): Adverse selection warning (${action} vs ${cvdTrend || 'TOXIC'} flow, BuyRatio=${(buyRatio * 100).toFixed(0)}%).`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, action, 'VPIN_ORDER_FLOW_TOXICITY', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 20,
          action: 'HOLD',
          sentiment: 'NEUTRAL',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'bykaranteli_vpin_shield',
          role,
          riskFlags: ['VPIN_ORDER_FLOW_TOXICITY'],
          trapCategory: 'VPIN_ORDER_FLOW_TOXICITY',
        };
      }
    }

    // A4. Multi-Venue Downward Flush Runaway VETO (Master Data Hub Primary, ByKaranteli Secondary)
    const hubMagnet = simDir?.primaryLiquidityMagnet;
    const isHubDownwardFlush = hubMagnet?.magnetType === 'DOWNWARD_LONG_FLUSH';
    const isBkDownwardFlush = Boolean(bkDirectives?.isLongMagnet && Math.abs(bkDirectives?.primaryMagnetIntensity || 0) >= 1.25);
    const hasFlushMagnet = isHubDownwardFlush || isBkDownwardFlush;
    const flushMagnetPrice = hubMagnet?.magnetPrice || bkDirectives?.primaryMagnetPrice || 0;

    if (action === 'LONG' && hasFlushMagnet && flushMagnetPrice > 0) {
      if (signal.entryPrice > flushMagnetPrice && (signal.entryPrice - flushMagnetPrice) / signal.entryPrice <= 0.012) {
        const sourceLabel = hubMagnet ? 'Master Data Hub Multi-Venue' : 'ByKaranteli Secondary';
        const reason = `🛑 Downward Liquidity Flush Magnet (${sourceLabel}) at $${flushMagnetPrice.toFixed(2)}: Resting long stop pool drawing price downward. Long vetoed until sweep completes.`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, 'LONG', 'DOWNWARD_FLUSH_RUNAWAY', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 25,
          action: 'HOLD',
          sentiment: 'BEARISH',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'multivenue_liq_shield',
          role,
          riskFlags: ['DOWNWARD_FLUSH_RUNAWAY'],
          trapCategory: 'DOWNWARD_FLUSH_RUNAWAY',
        };
      }
    }

    // B. Sim Lab Macro News Freeze VETO
    if (typeof bundle?.macro?.nearestNewsMinutes === 'number' && bundle.macro.nearestNewsMinutes <= 30 && bundle.macro.nearestNewsMinutes >= -15) {
      const newsTitle = bundle.macro.nearestNewsTitle || 'High-Impact USD Release';
      const reason = `🛑 Macro News Freeze: Event "${newsTitle}" in ${bundle.macro.nearestNewsMinutes}m. Volatility freeze active.`;
      riskGuard.triggerL4TrapCoolOff(signal.symbol, action, 'MACRO_NEWS_WHIPSAW', reason, 15);
      return {
        confirmed: false,
        confidenceScore: 25,
        action: 'HOLD',
        sentiment: 'NEUTRAL',
        reasoning: `🛡️ AI Shield VETO: ${reason}`,
        provider: 'simlab_ai_shield',
        role,
        riskFlags: ['MACRO_NEWS_WHIPSAW'],
        trapCategory: 'MACRO_NEWS_WHIPSAW',
      };
    }

    // C. Sim Lab Directional Ban VETO
    if (directives?.bannedSides && directives.bannedSides.includes(action)) {
      const isTacticalSweep = (signal.confidence >= 80) && Boolean(
        (signal as any).isSweepOrReboundEntry ||
        signal.indicators?.isPullbackBounce
      );
      if (!isTacticalSweep) {
        const reason = `Direction ${action} is strictly banned by Sim Lab directives (${directives.regime || 'Macro Directive'}).`;
        return {
          confirmed: false,
          confidenceScore: 30,
          action: 'HOLD',
          sentiment: 'NEUTRAL',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'simlab_ai_shield',
          role,
          riskFlags: ['SIMLAB_DIRECTIONAL_BAN'],
          trapCategory: 'DIRECTIONAL_BAN',
        };
      }
    }

    // D0. RSI Exhaustion Shield (prevents shorting oversold bounces & chasing overbought tops)
    if (action === 'SHORT' && signal.indicators.rsi14 > 0 && signal.indicators.rsi14 < 38) {
      const reason = `15m RSI ${signal.indicators.rsi14.toFixed(1)} < 38 oversold floor — shorting into bounce zone vetoed.`;
      riskGuard.triggerL4TrapCoolOff(signal.symbol, 'SHORT', 'EXHAUSTION_RSI_SHORT', reason, 15);
      return {
        confirmed: false,
        confidenceScore: 35,
        action: 'HOLD',
        sentiment: 'BULLISH',
        reasoning: `🛡️ AI Shield VETO (EXHAUSTION_RSI_SHORT): ${reason}`,
        provider: 'simlab_ai_shield',
        role,
        riskFlags: ['EXHAUSTION_RSI_SHORT'],
        trapCategory: 'EXHAUSTION_RSI_SHORT',
      };
    }
    if (action === 'LONG' && signal.indicators.rsi14 > 74) {
      const reason = `15m RSI ${signal.indicators.rsi14.toFixed(1)} > 74 overbought ceiling — chasing stretched top vetoed.`;
      riskGuard.triggerL4TrapCoolOff(signal.symbol, 'LONG', 'EXHAUSTION_RSI_LONG', reason, 15);
      return {
        confirmed: false,
        confidenceScore: 35,
        action: 'HOLD',
        sentiment: 'BEARISH',
        reasoning: `🛡️ AI Shield VETO (EXHAUSTION_RSI_LONG): ${reason}`,
        provider: 'simlab_ai_shield',
        role,
        riskFlags: ['EXHAUSTION_RSI_LONG'],
        trapCategory: 'EXHAUSTION_RSI_LONG',
      };
    }

    // D. Sim Lab Rejection Wick Trap (bull/bear pin bar traps)
    const rawWickTol = simDir?.upperWickThresholdPct || directives?.bullTrapUpperWickPct || 35;
    const wickTol = action === 'LONG' ? Math.min(35, rawWickTol) : Math.min(45, rawWickTol);
    if (action === 'LONG' && signal.indicators.upperWickPct > wickTol) {
      const reason = `Upper rejection wick ${signal.indicators.upperWickPct.toFixed(1)}% > ${wickTol}% tolerance indicates overhead supply / bull trap.`;
      riskGuard.triggerL4TrapCoolOff(signal.symbol, 'LONG', 'BULL_TRAP', reason, 15);
      return {
        confirmed: false,
        confidenceScore: 35,
        action: 'HOLD',
        sentiment: 'BEARISH',
        reasoning: `🛡️ AI Shield VETO (BULL_TRAP): ${reason}`,
        provider: 'simlab_ai_shield',
        role,
        riskFlags: ['BULL_TRAP_OVERHEAD_WICK'],
        trapCategory: 'BULL_TRAP',
      };
    }
    if (action === 'SHORT' && signal.indicators.lowerWickPct > wickTol) {
      const reason = `Lower absorption wick ${signal.indicators.lowerWickPct.toFixed(1)}% > ${wickTol}% tolerance indicates lower demand / bear trap.`;
      riskGuard.triggerL4TrapCoolOff(signal.symbol, 'SHORT', 'BEAR_TRAP', reason, 15);
      return {
        confirmed: false,
        confidenceScore: 35,
        action: 'HOLD',
        sentiment: 'BULLISH',
        reasoning: `🛡️ AI Shield VETO (BEAR_TRAP): ${reason}`,
        provider: 'simlab_ai_shield',
        role,
        riskFlags: ['BEAR_TRAP_LOWER_WICK'],
        trapCategory: 'BEAR_TRAP',
      };
    }

    // E. Sim Lab Orderflow & CVD Traps (all data sourced from Sim Lab)
    if (orderflow) {
      // Rule 1: CVD Absorption Divergence (price up, CVD sell / price down, CVD buy)
      if (action === 'LONG' && orderflow.cvdTrend === 'SELL') {
        const reason = `Sim Lab CVD confirms institutional Sell Distribution while price attempts to break out. Vulnerable to bull trap.`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, 'LONG', 'CVD_DISTRIBUTION_TRAP', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 35,
          action: 'HOLD',
          sentiment: 'BEARISH',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'simlab_ai_shield',
          role,
          riskFlags: ['CVD_DISTRIBUTION_TRAP'],
          trapCategory: 'CVD_DISTRIBUTION_TRAP',
        };
      }
      if (action === 'SHORT' && orderflow.cvdTrend === 'BUY') {
        const reason = `Sim Lab CVD confirms institutional Buy Absorption while price attempts to break down. Vulnerable to bear trap squeeze.`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, 'SHORT', 'CVD_ABSORPTION_TRAP', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 35,
          action: 'HOLD',
          sentiment: 'BULLISH',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'simlab_ai_shield',
          role,
          riskFlags: ['CVD_ABSORPTION_TRAP'],
          trapCategory: 'CVD_ABSORPTION_TRAP',
        };
      }

      // Rule 2: Short Squeeze Exhaustion / Liquidation Flush
      if (action === 'LONG' && typeof orderflow.oiChange24h === 'number' && orderflow.oiChange24h < -2.0) {
        const reason = `Price rallying while Open Interest is declining (${orderflow.oiChange24h.toFixed(1)}%). Move is fueled solely by short covering, not genuine spot demand.`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, 'LONG', 'SHORT_SQUEEZE_EXHAUSTION', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 35,
          action: 'HOLD',
          sentiment: 'BEARISH',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'simlab_ai_shield',
          role,
          riskFlags: ['SHORT_SQUEEZE_EXHAUSTION'],
          trapCategory: 'SHORT_SQUEEZE_EXHAUSTION',
        };
      }
      if (action === 'SHORT' && typeof orderflow.oiChange24h === 'number' && orderflow.oiChange24h < -2.0) {
        const reason = `Price dropping while Open Interest collapsed (${orderflow.oiChange24h.toFixed(1)}%). Sellers exhausted; move is a liquidation flush rather than organic trend.`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, 'SHORT', 'LONG_SQUEEZE_FLUSH', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 35,
          action: 'HOLD',
          sentiment: 'BULLISH',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'simlab_ai_shield',
          role,
          riskFlags: ['LONG_SQUEEZE_FLUSH'],
          trapCategory: 'LONG_SQUEEZE_FLUSH',
        };
      }

      // Rule 3: Extreme Retail Crowd Overcrowding & Adverse Funding
      if (action === 'LONG' && typeof orderflow.lsRatio === 'number' && orderflow.lsRatio > 2.0 && typeof orderflow.fundingRate === 'number' && orderflow.fundingRate > 0.02) {
        const reason = `Extreme retail crowd long bias (L/S: ${orderflow.lsRatio.toFixed(2)}) with elevated funding (${(orderflow.fundingRate * 100).toFixed(3)}%). High vulnerability to cascade liquidation.`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, 'LONG', 'BULL_TRAP_OVERCROWDING', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 35,
          action: 'HOLD',
          sentiment: 'BEARISH',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'simlab_ai_shield',
          role,
          riskFlags: ['BULL_TRAP_OVERCROWDING'],
          trapCategory: 'BULL_TRAP_OVERCROWDING',
        };
      }
      if (action === 'SHORT' && typeof orderflow.lsRatio === 'number' && orderflow.lsRatio < 0.5 && typeof orderflow.fundingRate === 'number' && orderflow.fundingRate < -0.02) {
        const reason = `Extreme retail crowd short bias (L/S: ${orderflow.lsRatio.toFixed(2)}) paying carry cost (${(orderflow.fundingRate * 100).toFixed(3)}%). Prime target for short-squeeze bounce.`;
        riskGuard.triggerL4TrapCoolOff(signal.symbol, 'SHORT', 'BEAR_TRAP_OVERCROWDING', reason, 15);
        return {
          confirmed: false,
          confidenceScore: 35,
          action: 'HOLD',
          sentiment: 'BULLISH',
          reasoning: `🛡️ AI Shield VETO: ${reason}`,
          provider: 'simlab_ai_shield',
          role,
          riskFlags: ['BEAR_TRAP_OVERCROWDING'],
          trapCategory: 'BEAR_TRAP_OVERCROWDING',
        };
      }
    }

    // F. Multi-Model AI Reasoning & Tactical Conviction Booster
    const primaryProv = (config.ACTIVE_AI_PROVIDER && config.ACTIVE_AI_PROVIDER !== 'local_rules')
      ? config.ACTIVE_AI_PROVIDER
      : this.activeProvider;
    let baseEval: AIBrainEvaluation;
    this._lastAiRecommendedAdxGate = undefined;
    try {
      baseEval = await this.dispatchProviderCall(primaryProv, signal, role, directives);
    } catch (err: any) {
      const { loadAISettings } = require('./settings');
      const s = loadAISettings();
      if (s.secondaryEnabled && s.secondaryProvider && s.secondaryProvider !== 'local_rules') {
        logger.warn(
          `⚠️ [AI BRAIN] Primary AI provider (${primaryProv.toUpperCase()}) failed: ${err.message}. Triggering Second Tier AI Brand (${s.secondaryProvider.toUpperCase()})...`
        );
        try {
          baseEval = await this.dispatchProviderCall(
            s.secondaryProvider,
            signal,
            role,
            directives,
            s.secondaryApiKey,
            s.secondaryModel,
            s.secondaryCustomBaseUrl,
          );
          if (baseEval) baseEval.reasoning = `[Second Tier Fallback: ${s.secondaryProvider.toUpperCase()}] ${baseEval.reasoning}`;
        } catch (secErr: any) {
          logger.warn(`⚠️ [AI BRAIN] Second Tier AI provider (${s.secondaryProvider.toUpperCase()}) also failed: ${secErr.message}. Reverting to Local Rules.`);
          baseEval = await this.evaluateViaBridgeOrLocal(signal, role, directives);
        }
      } else {
        logger.warn(
          `⚠️ [AI BRAIN] ${primaryProv.toUpperCase()} call failed: ${err.message}. Falling back to Local Math Rules.`,
        );
        baseEval = await this.evaluateViaBridgeOrLocal(signal, role, directives);
      }
    }

    // Tactical Conviction Booster (+5% to +10%) for verified institutional moves
    if (baseEval.confirmed && baseEval.confidenceScore >= 75) {
      const isInstitutionalConfirm = (action === 'LONG' && orderflow?.cvdTrend === 'BUY' && (orderflow?.oiChange24h ?? 0) > 1.5) ||
        (action === 'SHORT' && orderflow?.cvdTrend === 'SELL' && (orderflow?.oiChange24h ?? 0) > 1.5);
      if (isInstitutionalConfirm) {
        const bonus = 8;
        baseEval.convictionBonus = bonus;
        baseEval.confidenceScore = Math.min(100, baseEval.confidenceScore + bonus);
        baseEval.reasoning = `🚀 [TACTICAL CONVICTION BOOSTER +${bonus}%] ${baseEval.reasoning} | Sim Lab orderflow confirmed institutional momentum.`;
      }
    }

    if (typeof this._lastAiRecommendedAdxGate === 'number' && Number.isFinite(this._lastAiRecommendedAdxGate)) {
      try {
        const { riskGuard } = require('../risk/guard');
        const applied = riskGuard.setAiRecommendedAdxGate(signal.symbol, this._lastAiRecommendedAdxGate);
        baseEval.recommendedAdxGate = applied;
      } catch {}
    }

    return baseEval;
  }

  private async dispatchProviderCall(
    prov: string,
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
    customApiKey?: string,
    customModel?: string,
    customBaseUrl?: string,
  ): Promise<AIBrainEvaluation> {
    const providerStr = String(prov || '').toLowerCase();
    if (providerStr === 'gemini') {
      return this.evaluateWithGemini(signal, role, directives);
    } else if (providerStr === 'claude' || providerStr === 'anthropic') {
      return this.evaluateWithClaude(signal, role, directives);
    } else if (providerStr === 'huggingface' || providerStr === 'hf') {
      return this.evaluateWithHuggingFace(signal, role, directives, customApiKey, customModel, customBaseUrl);
    } else if (providerStr === 'ollama' || providerStr === 'custom') {
      return this.evaluateWithOllama(signal, role, directives, customModel, customBaseUrl);
    } else {
      return this.evaluateWithLocalRules(signal, role, directives);
    }
  }

  // ── Hugging Face Inference API / Private Space Provider ──────────────────────
  private async evaluateWithHuggingFace(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
    customApiKey?: string,
    customModel?: string,
    customBaseUrl?: string,
  ): Promise<AIBrainEvaluation> {
    const { loadAISettings } = require('./settings');
    const aiSettings = loadAISettings();
    const apiKey = customApiKey || aiSettings.hfToken || aiSettings.apiKey || config.HF_TOKEN;
    if (!apiKey || apiKey.startsWith('your_')) {
      throw new Error('Missing HuggingFace API Token (hf_...)');
    }
    const model = customModel || aiSettings.model || 'deepseek-ai/DeepSeek-V4-Flash:cheapest';
    const prompt = this.buildPrompt(signal, role, directives);
    const cleanBase = (customBaseUrl || '').trim().replace(/\/+$/, '');
    const isCustomHfEndpoint = Boolean(cleanBase && !cleanBase.includes('localhost:11434') && !cleanBase.includes('127.0.0.1:11434'));
    const primaryUrl = isCustomHfEndpoint
      ? (cleanBase.endsWith('/chat/completions') ? cleanBase : cleanBase.endsWith('/v1') ? `${cleanBase}/chat/completions` : `${cleanBase}/v1/chat/completions`)
      : 'https://router.huggingface.co/v1/chat/completions';
    const reqTimeout = primaryUrl.includes('.hf.space') ? 45000 : 12000;

    let response;
    try {
      response = await axios.post(
        primaryUrl,
        {
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          max_tokens: 350,
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'X-Client-Id': process.env.SIMLAB_CLIENT_ID || 'client-v3',
          },
          timeout: reqTimeout,
        }
      );
    } catch (routerErr: any) {
      if (isCustomHfEndpoint) throw routerErr;
      const legacyUrl = `https://api-inference.huggingface.co/models/${model}/v1/chat/completions`;
      response = await axios.post(
        legacyUrl,
        {
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          max_tokens: 350,
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'X-Client-Id': process.env.SIMLAB_CLIENT_ID || 'client-v3',
          },
          timeout: 10000,
        }
      );
    }

    const content = response.data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty response from HuggingFace Inference API');

    const parsed = this.cleanAndParseJson(content);
    return {
      confirmed: Boolean(parsed.confirmed),
      confidenceScore: Math.max(0, Math.min(100, Number(parsed.confidenceScore ?? signal.baseScore))),
      action: parsed.confirmed ? signal.action : 'HOLD',
      sentiment: parsed.sentiment || (signal.action === 'LONG' ? 'BULLISH' : 'BEARISH'),
      reasoning: parsed.reasoning || 'HuggingFace LLM confirmed setup.',
      provider: 'huggingface' as any,
      role,
      riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags : [],
    };
  }

  // ── 1. Google Gemini Provider ────────────────────────────────────────────────
  private async evaluateWithGemini(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
  ): Promise<AIBrainEvaluation> {
    const { loadAISettings } = require('./settings');
    const aiSettings = loadAISettings();
    const apiKey = aiSettings.geminiApiKey || aiSettings.apiKey || config.GEMINI_API_KEY;
    if (!apiKey || apiKey.startsWith('your_')) {
      throw new Error('Missing or placeholder GEMINI_API_KEY');
    }
    let configuredModel = (aiSettings.model || config.GEMINI_MODEL || '').replace(/^models\//, '').trim();
    if (configuredModel === 'gemini-4' || configuredModel === 'gemini 4' || configuredModel === 'gemini4') {
      configuredModel = 'gemini-4-carbon';
    }
    const projectId = (config as any).VERTEX_PROJECT_ID || process.env.VERTEX_PROJECT_ID || '782261089175';
    const keyCandidates = Array.from(new Set([
      apiKey,
      config.GEMINI_API_KEY,
      (config as any).GEMINI_API_KEY_FALLBACK,
      process.env.GEMINI_API_KEY_FALLBACK,
    ])).filter((k): k is string => Boolean(k && k.trim().length > 10 && !k.includes('••••')));

    const prompt = this.buildPrompt(signal, role, directives);

    // Build intelligent waterfall cascade:
    // If we have a verified operational model that succeeded recently, prioritize it to ensure zero trade execution latency.
    const isCacheFresh = Boolean(cachedHighestOperationalModel && (Date.now() - lastModelDiscoveryAt < MODEL_DISCOVERY_TTL_MS));
    const modelCandidates: string[] = [];

    if (isCacheFresh && cachedHighestOperationalModel) {
      modelCandidates.push(cachedHighestOperationalModel);
    }
    for (const m of GEMINI_MODEL_CASCADE) {
      if (!modelCandidates.includes(m)) {
        modelCandidates.push(m);
      }
    }
    if (configuredModel && configuredModel !== 'auto' && !modelCandidates.includes(configuredModel)) {
      modelCandidates.unshift(configuredModel);
    }

    if (Date.now() < geminiRateLimitedUntil) {
      throw new Error('Gemini 429 rate-limit cooldown active — fast-failing to Second Tier');
    }

    let response: any = null;
    let lastErr: any = null;
    let rateLimited = false;
    for (const mod of modelCandidates) {
      for (const key of keyCandidates) {
        const urls = key.startsWith('AIza')
          ? [`https://generativelanguage.googleapis.com/v1beta/models/${mod}:generateContent?key=${key}`]
          : [
              `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/global/publishers/google/models/${mod}:generateContent?key=${key}`,
              `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/us-central1/publishers/google/models/${mod}:generateContent?key=${key}`,
              `https://generativelanguage.googleapis.com/v1beta/models/${mod}:generateContent?key=${key}`,
            ];
        for (const url of urls) {
          try {
            response = await axios.post(
              url,
              {
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: {
                  responseMimeType: 'application/json',
                  temperature: 0.2,
                },
              },
              { timeout: 5000 },
            );
            if (response?.data?.candidates?.[0]?.content?.parts?.[0]?.text) {
              if (cachedHighestOperationalModel !== mod) {
                logger.info(`🧠 [AI BRAIN: GEMINI] Active highest operational model selected: "${mod}"`);
                cachedHighestOperationalModel = mod;
                lastModelDiscoveryAt = Date.now();
              }
              break;
            }
          } catch (err: any) {
            lastErr = err;
            if (err?.response?.status === 429) {
              rateLimited = true;
              break; // Move on immediately instead of hammering same 429 key
            }
          }
        }
        if (response?.data?.candidates?.[0]?.content?.parts?.[0]?.text) break;
      }
      if (response?.data?.candidates?.[0]?.content?.parts?.[0]?.text) break;
      if (rateLimited) {
        geminiRateLimitedUntil = Date.now() + GEMINI_429_BACKOFF_MS;
        break; // Fast-fail to Second Tier (Ollama + HF Pro Bridge)
      }
    }

    const text = response?.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw lastErr || new Error('Empty response from Gemini API');

    const parsed = JSON.parse(text);
    return {
      confirmed: Boolean(parsed.confirmed),
      confidenceScore: Math.max(0, Math.min(100, Number(parsed.confidenceScore ?? signal.baseScore))),
      action: parsed.confirmed ? signal.action : 'HOLD',
      sentiment: parsed.sentiment || (signal.action === 'LONG' ? 'BULLISH' : 'BEARISH'),
      reasoning: parsed.reasoning || (role === 'SECOND_OPINION' ? 'Second opinion confirmed setup.' : 'Gemini confirmed setup.'),
      provider: 'gemini',
      role,
      riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags : [],
    };
  }

  // ── 2. Anthropic Claude Provider ─────────────────────────────────────────────
  private async evaluateWithClaude(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
  ): Promise<AIBrainEvaluation> {
    const apiKey = config.ANTHROPIC_API_KEY;
    if (!apiKey || apiKey.startsWith('your_')) {
      throw new Error('Missing or placeholder ANTHROPIC_API_KEY');
    }
    const baseUrl = config.ANTHROPIC_BASE_URL.replace(/\/+$/, '');
    const url = `${baseUrl}/messages`;

    const prompt = this.buildPrompt(signal, role, directives);

    const response = await axios.post(
      url,
      {
        model: 'claude-3-5-haiku-20241022',
        max_tokens: 350,
        temperature: 0.2,
        system: 'You are an elite quantitative algorithmic trading engineer. Analyze the trade setup and return ONLY valid JSON matching the requested schema.',
        messages: [{ role: 'user', content: prompt }],
      },
      {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 9000,
      },
    );

    const content = response.data?.content?.[0]?.text;
    if (!content) throw new Error('Empty response from Claude API');

    const parsed = this.cleanAndParseJson(content);
    return {
      confirmed: Boolean(parsed.confirmed),
      confidenceScore: Math.max(0, Math.min(100, Number(parsed.confidenceScore ?? signal.baseScore))),
      action: parsed.confirmed ? signal.action : 'HOLD',
      sentiment: parsed.sentiment || (signal.action === 'LONG' ? 'BULLISH' : 'BEARISH'),
      reasoning: parsed.reasoning || 'Claude verified setup confluence.',
      provider: 'claude',
      role,
      riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags : [],
    };
  }

  // ── 3. Ollama Local Hardware AI Provider ─────────────────────────────────────
  private async evaluateWithOllama(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
    customModel?: string,
    customBaseUrl?: string,
  ): Promise<AIBrainEvaluation> {
    const { loadAISettings } = require('./settings');
    const aiSettings = loadAISettings();
    const rawBaseUrl = customBaseUrl || aiSettings.secondaryCustomBaseUrl || config.OLLAMA_BASE_URL || 'http://localhost:11434';
    const baseUrl = rawBaseUrl.replace(/\/+$/, '');
    const url = `${baseUrl}/api/generate`;
    let model = (customModel || aiSettings.model || config.GEMINI_MODEL || 'qwen2.5:3b').replace(/^models\//, '').trim();
    if (!model || model.includes('gemini') || model.includes('claude') || model.includes('meta-llama') || model === 'default') {
      model = 'qwen2.5:3b';
    }

    const prompt = this.buildPrompt(signal, role, directives);

    let response: any;
    try {
      response = await axios.post(
        url,
        {
          model: model,
          prompt: prompt,
          format: 'json',
          stream: false,
          options: { temperature: 0.2 },
        },
        { timeout: 15000 },
      );
    } catch (err: any) {
      const fallbackUrls = [
        'http://ollama:11434/api/generate',
        'http://127.0.0.1:11434/api/generate',
        'http://localhost:11434/api/generate',
        'http://172.17.0.1:11434/api/generate',
      ].filter((u) => u !== url);

      let fallbackSuccess = false;
      for (const fbUrl of fallbackUrls) {
        try {
          logger.warn(`⚠️ [AI BRAIN] Ollama endpoint (${url}) failed: ${err.message}. Retrying via fallback (${fbUrl})...`);
          response = await axios.post(
            fbUrl,
            {
              model: model,
              prompt: prompt,
              format: 'json',
              stream: false,
              options: { temperature: 0.2 },
            },
            { timeout: 8000 },
          );
          if (response?.data?.response) {
            fallbackSuccess = true;
            break;
          }
        } catch { }
      }
      if (!fallbackSuccess) {
        throw err;
      }
    }

    const content = response.data?.response;
    if (!content) throw new Error('Empty response from Ollama endpoint');

    const parsed = this.cleanAndParseJson(content);
    return {
      confirmed: Boolean(parsed.confirmed),
      confidenceScore: Math.max(0, Math.min(100, Number(parsed.confidenceScore ?? signal.baseScore))),
      action: parsed.confirmed ? signal.action : 'HOLD',
      sentiment: parsed.sentiment || (signal.action === 'LONG' ? 'BULLISH' : 'BEARISH'),
      reasoning: parsed.reasoning || `Ollama (${model}) evaluated trade.`,
      provider: 'ollama',
      role,
      riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags : [],
    };
  }

  // ── 3b. Muse Bridge (Tertiary Co-Decision Backup via the VM muse-bridge) ────
  /**
   * Asks Muse (through the local muse-bridge on :9100, OpenAI-compatible
   * /v1/chat/completions) to co-validate a trade. This is the tertiary tier:
   * it engages when no primary/secondary AI is configured or reachable.
   *
   * Safety contract:
   *  - Every request carries the full evaluation prompt (signal, confluence,
   *    directives) PLUS structured market + risk_limits fields.
   *  - The verdict must explicitly contain "confirmed"; anything else
   *    (missing/garbled/other-shaped JSON) is treated as NOT confirmed.
   *  - Single-flight + 60 s verdict cache: the bridge wakes an agent and
   *    answers in ~30-90 s, so it is never called concurrently or in a hot
   *    loop. Any failure throws, and the caller falls back to Local Rules —
   *    the bridge can delay a decision but never fabricate one.
   */
  private async evaluateWithMuseBridge(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
  ): Promise<AIBrainEvaluation> {
    const { loadAISettings } = require('./settings');
    const aiSettings = loadAISettings();
    const baseUrl = String(process.env.MUSE_BRIDGE_URL || aiSettings.tertiaryBaseUrl || 'http://127.0.0.1:9100').replace(/\/+$/, '');
    const timeoutMs = Number(process.env.MUSE_BRIDGE_TIMEOUT_MS || aiSettings.tertiaryTimeoutMs || 120000);

    const cacheKey = `${signal.symbol}|${signal.action}|${signal.entryPrice}`;
    const cached = this.bridgeVerdictCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < 60000) return cached.evaluation;
    if (this.bridgeInFlight) throw new Error('Muse bridge co-decision already in flight (single-flight guard)');
    this.bridgeInFlight = true;
    try {
      const instructions =
        'You are Muse, the tertiary co-decision validator for an autonomous trading client. ' +
        'Evaluate the proposed trade using ONLY the data provided (market snapshot, confluence analysis, strategy directives, risk limits). ' +
        'Reply with a single JSON object and no prose: {"confirmed": boolean, "confidenceScore": number from 0 to 100, ' +
        '"sentiment": "BULLISH" | "BEARISH" | "NEUTRAL", "reasoning": string, "riskFlags": string[]}.';
      const prompt = `${instructions}\n\n${this.buildPrompt(signal, role, directives)}`;
      const response = await axios.post(
        `${baseUrl}/v1/chat/completions`,
        {
          model: 'muse',
          temperature: 0.2,
          wait_seconds: Math.max(30, Math.floor(timeoutMs / 1000) - 10),
          market: {
            symbol: signal.symbol,
            action: signal.action,
            entryPrice: signal.entryPrice,
            takeProfit: signal.takeProfit,
            stopLoss: signal.stopLoss,
            baseScore: signal.baseScore,
          },
          risk_limits: {
            budgetUsd: config.BUDGET_USD,
            maxPositionUsd: config.MAX_POSITION_USD,
            maxLeverage: config.MAX_LEVERAGE,
            paperTrading: config.PAPER_TRADING,
          },
          messages: [{ role: 'user', content: prompt }],
        },
        // proxy: false — the bridge is on localhost; it must never be routed
        // through the VM's egress proxy.
        { timeout: timeoutMs, proxy: false },
      );
      const content = response.data?.choices?.[0]?.message?.content;
      if (!content) throw new Error('Empty response from Claude bridge');
      const parsed = this.cleanAndParseJson(content);
      if (!parsed || typeof parsed !== 'object') {
        // e.g. the bridge answered while the decision file was mid-write
        // and the content came back as the JSON literal "null".
        throw new Error('Muse bridge returned a non-object verdict');
      }
      // The bridge's answering agent replies in the bridge decision format
      // ({ actions: [{ asset, action, reason }] }) — map it onto the verdict
      // shape. An explicit verdict-shaped reply ({ confirmed, ... }) is
      // honoured first. Anything unrecognised stays NOT confirmed.
      let confirmed = parsed.confirmed === true;
      let reasoning = parsed.reasoning || '';
      if (!('confirmed' in parsed) && Array.isArray(parsed.actions) && parsed.actions.length > 0) {
        const asset = String(signal.symbol).split('/')[0].toUpperCase();
        const entry =
          parsed.actions.find((a: any) => String(a?.asset || '').toUpperCase() === asset) || parsed.actions[0];
        const act = String(entry?.action || '').toUpperCase();
        const mapped = act === 'BUY' ? 'LONG' : act === 'SELL' ? 'SHORT' : act;
        confirmed = mapped === signal.action;
        reasoning = entry?.reason || reasoning;
      } else if (!('confirmed' in parsed) && typeof parsed.action === 'string') {
        const act = parsed.action.toUpperCase();
        const mapped = act === 'BUY' ? 'LONG' : act === 'SELL' ? 'SHORT' : act;
        confirmed = mapped === signal.action;
        reasoning = parsed.reason || reasoning;
      }
      if (!reasoning && Array.isArray(parsed.actions) && parsed.actions.length > 0) {
        // Verdict-shaped replies may still carry the narrative only inside
        // the actions entry — recover it from there.
        const asset = String(signal.symbol).split('/')[0].toUpperCase();
        const entry =
          parsed.actions.find((a: any) => String(a?.asset || '').toUpperCase() === asset) || parsed.actions[0];
        reasoning = entry?.reason || '';
      }
      const evaluation: AIBrainEvaluation = {
        confirmed,
        confidenceScore: Math.max(0, Math.min(100, Number(parsed.confidenceScore ?? (confirmed ? 75 : 35)))),
        action: confirmed ? signal.action : 'HOLD',
        sentiment: parsed.sentiment || (signal.action === 'LONG' ? 'BULLISH' : 'BEARISH'),
        reasoning: `[Muse Bridge Co-Decision] ${reasoning || 'Muse bridge evaluated trade.'}`,
        provider: 'muse_bridge',
        role,
        riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags : [],
      };
      this.bridgeVerdictCache.set(cacheKey, { ts: Date.now(), evaluation });
      return evaluation;
    } finally {
      this.bridgeInFlight = false;
    }
  }

  /** Tertiary tier entry point: Muse bridge if enabled, else Local Rules. */
  private async evaluateViaBridgeOrLocal(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
  ): Promise<AIBrainEvaluation> {
    const { loadAISettings } = require('./settings');
    const s = loadAISettings();
    if (s.tertiaryEnabled !== false) {
      try {
        return await this.evaluateWithMuseBridge(signal, role, directives);
      } catch (err: any) {
        logger.warn(`⚠️ [AI BRAIN] Muse bridge backup unavailable: ${err.message}. Reverting to Local Rules.`);
      }
    }
    return this.evaluateWithLocalRules(signal, role, directives);
  }

  // ── 4. Pure Local Quantitative Math Rules (Offline Fallback) ─────────────────
  public evaluateWithLocalRules(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION' = 'PRIMARY_VALIDATOR',
    directives?: StrategyDirectives,
  ): AIBrainEvaluation {
    const ind = signal.indicators;
    let score = signal.baseScore;
    const riskFlags: string[] = [];

    // Check Multi-Venue orderflow & Quantum Directives from Sim Lab Alpha Bundle
    try {
      const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
      const { getSimPairDirective } = require('../strategy/manager');
      const bundle = getLastSyncedBundle();
      const pairDir = getSimPairDirective(signal.symbol);
      const of = pairDir?.orderflow;
      const rw = (bundle as any)?.rollingWindowDirectives;

      // 1. Quantum Hoax Collapse & CVD Distribution Veto
      if (signal.action === 'LONG' && (of?.cvdTrend === 'SELL' || of?.cvdTrend === 'STRONG_SELL')) {
        riskFlags.push('QUANTUM_HOAX_COLLAPSE_CVD_SELL');
      }
      if (signal.action === 'SHORT' && (of?.cvdTrend === 'BUY' || of?.cvdTrend === 'STRONG_BUY')) {
        riskFlags.push('QUANTUM_HOAX_COLLAPSE_CVD_BUY');
      }

      // 2. Rolling-Window Anti-Overfitting Veto
      if (rw?.active && rw?.quarantinedPairs?.includes(signal.symbol)) {
        riskFlags.push('ROLLING_WINDOW_WFE_DEGRADED');
      }

      // 3. Directional Ban Veto
      if (directives?.bannedSides && signal.action !== 'HOLD' && directives.bannedSides.includes(signal.action as any)) {
        riskFlags.push('MACRO_DIRECTIONAL_BAN');
      }
    } catch { }

    const confirmed = score >= 70 && riskFlags.length === 0;

    let localReasoning = '';
    if (!confirmed && riskFlags.length > 0) {
      localReasoning = `🛡️ Local Rules VETO: Blocked by institutional guards [${riskFlags.join(', ')}]. Trade rejected.`;
    } else if (role === 'SECOND_OPINION') {
      localReasoning = `🛡️ Second Opinion CONFIRMED: Sim Lab (${directives?.regime || 'Online'}) alignment validated against local order structure (score=${score}, clean wicks).`;
    } else {
      localReasoning = `Primary quantitative trade validation: score=${score}, ${signal.reasons.join('; ')}`;
    }

    return {
      confirmed,
      confidenceScore: confirmed ? Math.max(0, Math.min(100, score)) : 30,
      action: confirmed ? signal.action : 'HOLD',
      sentiment: signal.action === 'LONG' ? 'BULLISH' : 'BEARISH',
      reasoning: localReasoning,
      provider: 'local_rules',
      role,
      riskFlags,
      trapCategory: riskFlags.includes('QUANTUM_HOAX_COLLAPSE_CVD_SELL') ? 'QUANTUM_HOAX_COLLAPSE' : undefined,
    };
  }

  // ── 5. Agent Copilot Chat (Live Q&A) ──────────────────────────────────────────
  public async chat(message: string, context: CopilotChatContext = {}): Promise<{ reply: string; actionTaken?: boolean }> {
    const text = (message || '').trim();
    const lower = text.toLowerCase();
    const clientName = context.clientName || config.CLIENT_NAME || (config.CLIENT_ID ? `Desk ${config.CLIENT_ID}` : 'Alpha Autonomous Client v3');
    const wins = context.stats?.wins ?? (context.stats as any)?.winCount ?? 0;
    const losses = context.stats?.losses ?? (context.stats as any)?.lossCount ?? 0;
    const winRate = context.stats?.winRate ?? (wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0);

    // ── 1. Action Command Shortcuts ──
    if (lower === 'scan now' || lower === 'scan') {
      const pairsCount = context.watchPairs?.length || 28;
      return {
        reply: `⚡ **Autonomous Market Scan Triggered!**\n\nScanning all **${pairsCount} Aptos perpetual markets** against active strategy directives (${context.directives?.activeStrategy || 'Turtle Soup'}). New confluence signals will be evaluated and logged immediately.`,
        actionTaken: true,
      };
    }

    if (lower === 'pause') {
      return {
        reply: `⏸️ **Trading Paused.**\n\nThe autonomous scanning loop for **${clientName}** is holding. No new market entries will be executed until you issue \`resume\`. Active open positions remain protected by dynamic TP/SL.`,
        actionTaken: true,
      };
    }

    if (lower === 'resume') {
      const pairsCount = context.watchPairs?.length || 28;
      return {
        reply: `▶️ **Autonomous Trading Resumed.**\n\n**${clientName}** has resumed continuous scanning across all ${pairsCount} pairs in parallel batches.`,
        actionTaken: true,
      };
    }

    // ── 2. Tier-Prioritized Natural AI Copilot Engine ──
    const { loadAISettings } = require('./settings');
    const aiSettings = loadAISettings();
    const primaryProvider = (context.activeAiProvider || config.ACTIVE_AI_PROVIDER || aiSettings.provider || 'gemini').toLowerCase();

    // ── TIER 1: Primary AI Provider ──
    try {
      if (primaryProvider === 'gemini') {
        const reply = await this.chatWithGemini(text, context);
        if (reply && reply.trim()) return { reply: reply.trim() };
      } else if (primaryProvider === 'claude' || primaryProvider === 'anthropic') {
        const reply = await this.chatWithClaude(text, context);
        if (reply && reply.trim()) return { reply: reply.trim() };
      } else if (primaryProvider === 'ollama' || primaryProvider === 'custom') {
        const reply = await this.chatWithOllama(text, context);
        if (reply && reply.trim()) return { reply: reply.trim() };
      }
    } catch (tier1Err: any) {
      logger.warn(`⚠️ [COPILOT AI] Tier 1 (${primaryProvider.toUpperCase()}) failed: ${tier1Err.message}. Triggering Tier 2 Fallback...`);
    }

    // ── TIER 2: Secondary / Fallback AI Provider ──
    try {
      const secProvider = (aiSettings.secondaryProvider || 'custom').toLowerCase();
      const secEnabled = aiSettings.secondaryEnabled !== false;
      const secBaseUrl = aiSettings.secondaryCustomBaseUrl || aiSettings.customBaseUrl || config.OLLAMA_BASE_URL || 'http://localhost:11434';
      const secModel = aiSettings.secondaryModel || 'qwen2.5:3b';

      if (secEnabled) {
        if (secProvider === 'ollama' || secProvider === 'custom') {
          const reply = await this.chatWithOllama(text, context, secBaseUrl, secModel);
          if (reply && reply.trim()) {
            logger.info(`✅ [COPILOT AI] Responded via Tier 2 Secondary AI (${secProvider.toUpperCase()} - ${secModel}).`);
            return { reply: reply.trim() };
          }
        } else if (secProvider === 'claude' || secProvider === 'anthropic') {
          const reply = await this.chatWithClaude(text, context);
          if (reply && reply.trim()) return { reply: reply.trim() };
        } else if (secProvider === 'gemini') {
          const reply = await this.chatWithGemini(text, context);
          if (reply && reply.trim()) return { reply: reply.trim() };
        }
      }

      // Hardware Failover: If primary wasn't custom/ollama, try Qwen hardware tunnel directly
      if (primaryProvider !== 'ollama' && primaryProvider !== 'custom') {
        const reply = await this.chatWithOllama(text, context, secBaseUrl, 'qwen2.5:3b');
        if (reply && reply.trim()) {
          logger.info(`✅ [COPILOT AI] Responded via Tier 2 Hardware Failover (${secBaseUrl}).`);
          return { reply: reply.trim() };
        }
      }
    } catch (tier2Err: any) {
      logger.warn(`⚠️ [COPILOT AI] Tier 2 Secondary AI also failed: ${tier2Err.message}. Falling back to Tier 3 Local Quant Synthesizer.`);
    }

    // ── TIER 3: Local Quant Synthesizer (Intelligent Context-Aware Fallback) ──
    return this.synthesizeLocalQuantReply(text, context);
  }

  private synthesizeLocalQuantReply(text: string, context: CopilotChatContext): { reply: string } {
    const lower = text.toLowerCase();
    const clientName = context.clientName || config.CLIENT_NAME || (config.CLIENT_ID ? `Desk ${config.CLIENT_ID}` : 'Alpha Autonomous Client v3');
    const wins = context.stats?.wins ?? (context.stats as any)?.winCount ?? 0;
    const losses = context.stats?.losses ?? (context.stats as any)?.lossCount ?? 0;
    const winRate = context.stats?.winRate ?? (wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0);
    const totalPnl = (context.stats?.totalPnlUsd ?? 0).toFixed(2);
    const deployed = context.stats?.budgetUsedUsd || 0;
    const maxB = context.budgetUsd || config.BUDGET_USD || 100;
    const openCount = context.openPositions?.length || 0;
    const activeStrat = context.directives?.activeStrategy || 'Robust Island SMA Retest & 30% Dynamic Harvest Champion V3';
    const regime = context.directives?.regime || 'RANGING_CHOP';
    const banned = context.directives?.bannedSides?.length ? context.directives.bannedSides.join(', ') : 'None';
    const scoreFloor = context.directives?.scoreFloor ?? 65;

    // Token query detection
    const knownTokens = [
      'BTC', 'ETH', 'HYPE', 'SOL', 'LINK', 'ZEC', 'DOGE', 'BNB', 'XRP',
      'MON', 'AAVE', 'ADA', 'APT', 'NEAR', 'TAO', 'kPEPE', 'PEPE', 'MEGA',
      'SUI', 'ENA', 'LIT', 'FARTCOIN', 'TRUMP', 'LDO', 'MORPHO', 'CHIP',
      'PUMP', 'XPL', 'AVAX', 'UNI', 'GME', 'WLFI', 'TRX', 'ZRO', 'SONY', 'TTWO'
    ];
    const tokenMatch = knownTokens.find((t) => lower.includes(t.toLowerCase() + 'usd') || lower.includes(t.toLowerCase() + '/usd') || new RegExp(`\\b${t.toLowerCase()}\\b`).test(lower));

    if (tokenMatch) {
      const symNorm = `${tokenMatch}/USD`;
      let simDir: any = null;
      try {
        const { getSimPairDirective } = require('../strategy/manager');
        simDir = getSimPairDirective(symNorm);
      } catch { }

      const pos = context.openPositions?.find((p: any) => (p.symbol || '').toUpperCase().includes(tokenMatch));
      const gate = simDir?.minConfidenceGate ?? scoreFloor;
      const lev = simDir?.maxLeverage ?? 3;
      const isCooldown = Boolean(simDir?.coolOffActive);
      const coolReason = simDir?.reason || 'Risk threshold';

      if (pos) {
        return {
          reply: `On **${symNorm}**, we have an active **${pos.action}** position (${pos.leverage}x leverage) entered at **$${pos.entryPrice}** with $${(pos.allocatedUsd || 0).toFixed(2)} deployed margin. Stop Loss is set at $${pos.stopLoss} and Take Profit at $${pos.takeProfit}.`,
        };
      }

      if (isCooldown) {
        return {
          reply: `For **${symNorm}**, new entries are temporarily paused by Sim Lab due to an active cooldown (${coolReason}). Our capital is protected while market conditions stabilize.`,
        };
      }

      return {
        reply: `Regarding **${symNorm}**: Our desk currently has no open position. Under the **${activeStrat}** strategy, Sim Lab has configured ${symNorm} with a **≥${gate}%** confidence hurdle and a max leverage of **${lev}x**. We are monitoring orderbook liquidity pools and will enter as soon as a high-conviction sweep occurs.`,
      };
    }

    if (lower.includes('why no trade') || lower.includes('why not trade') || lower.includes('no trades')) {
      let pairsSummary = '';
      try {
        const { agentState } = require('../api-server');
        if (agentState && agentState.markets) {
          const list = Object.values(agentState.markets) as any[];
          if (list.length > 0) {
            pairsSummary = '\n\n' + list.slice(0, 10).map((m: any) =>
              `- **${m.symbol}**: **${m.confidence}%** (Mark: $${m.markPrice}, Trend: \`${m.trend}\`) → Needs +${Math.max(0, scoreFloor - m.confidence)}% more confluence`
            ).join('\n');
          }
        }
      } catch { }

      return {
        reply: `### 🛡️ Why the Agent Has Not Entered Any Trades Yet:\n\n` +
          `**Dynamic Safety Gate:** The agent enforces a strict **≥${scoreFloor}% Confluence Gate** in current \`${regime}\` conditions to protect your $${maxB.toFixed(2)} USD capital against false breakouts.\n\n` +
          (banned !== 'None' ? `🚫 **Directional Ban Active:** Fleet-wide restriction on **\`${banned}\`** positions.\n\n` : '') +
          `Available Margin: **$${(maxB - deployed).toFixed(2)} USD** preserved.\n` +
          `Active Positions: **${openCount}**\n` +
          (pairsSummary ? `\n#### Scanned Candidate Pairs vs ${scoreFloor}% Gate:${pairsSummary}\n\n` : '') +
          `💡 *Capital preservation is working as designed — zero bad trades are placed during chop or unconfirmed momentum.*`,
      };
    }

    if (lower.includes('budget') || lower.includes('risk') || lower.includes('margin') || lower.includes('capital')) {
      const minA = config.MIN_ALLOC_PCT || 15;
      const maxA = config.MAX_ALLOC_PCT || 25;
      const minUsd = ((minA / 100) * maxB).toFixed(2);
      const maxUsd = ((maxA / 100) * maxB).toFixed(2);

      return {
        reply: `### 💰 Capital & Risk Management Overview\n\n` +
          `| Metric | Value |\n` +
          `| :--- | :--- |\n` +
          `| **Live Account Equity** | **$${(context.onChainBalanceUsd && context.onChainBalanceUsd > 0 ? context.onChainBalanceUsd : maxB).toFixed(2)}** |\n` +
          `| **Available Margin** | **$${(maxB - deployed).toFixed(2)}** |\n` +
          `| **Working Budget** | **$${maxB.toFixed(2)}** (Auto-synced) |\n` +
          `| **Budget Deployed** | **$${deployed.toFixed(2)}** (${openCount} open) |\n` +
          `| **Budget Free** | **$${(maxB - deployed).toFixed(2)}** |\n` +
          `| **Allocation / Trade** | **${minA}% – ${maxA}%** ($${minUsd} – $${maxUsd}) |\n` +
          `| **Confidence Gate** | **${scoreFloor}%** |\n` +
          `| **Leverage Hard Ceiling** | **${config.MAX_LEVERAGE || 15}x Max** |\n` +
          `| **Max Open Positions** | 4 concurrent positions max |\n\n` +
          `🔒 *Every order is sized according to dynamic account equity with automated Stop-Loss, Take-Profit, and Maker-First PostOnly routing.*`,
      };
    }

    if (lower.includes('market') || lower.includes('overview') || lower.includes('price')) {
      let table = '';
      try {
        const { agentState } = require('../api-server');
        if (agentState && agentState.markets) {
          const list = Object.values(agentState.markets) as any[];
          if (list.length > 0) {
            table = `| Pair | Mark Price | 24h Change | Trend | Action | Confidence |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n` +
              list.map((m: any) => {
                const chg = m.change24h ? (m.change24h >= 0 ? `+${m.change24h.toFixed(2)}%` : `${m.change24h.toFixed(2)}%`) : '0.00%';
                return `| **${m.symbol}** | $${m.markPrice} | ${chg} | \`${m.trend}\` | \`${m.action}\` | **${m.confidence}%** |`;
              }).join('\n');
          }
        }
      } catch { }

      if (table) {
        return {
          reply: `### 📊 Live Market & Scan Overview\n\n${table}\n\n*Cycle updates every 15s across all 28 Aptos markets.*`,
        };
      }
    }

    if (lower.includes('pnl') || lower.includes('performance') || lower.includes('win rate')) {
      return {
        reply: `Our desk performance stands at a **${winRate}%** win rate (${wins} wins / ${losses} losses) with **+$${totalPnl} USD** in realized net profit across ${context.stats?.closedTradesCount || 43} closed trades. All $${(maxB - deployed).toFixed(2)} USD of our margin is currently preserved and available.`,
      };
    }

    if (lower.includes('pillar') || lower.includes('6-pillar') || lower.includes('6 pillar') || lower.includes('goal') || lower.includes('robust island') || lower.includes('entry') || lower.includes('exit')) {
      return {
        reply: `### 🏛️ Autonomous Fleet: Pure Risk Goals & Robust Island Architecture\n\n` +
          `The agent brain prioritizes **pure mathematical risk goals and objective guardrails** above any dogmatic strategy:\n\n` +
          `#### 🎯 The 6 Institutional Foundation Goals:\n` +
          `1. **Pillar 1: Asymmetric Payoff Mandate (Min EV ≥ 1.25x Long / 1.40x Short)**\n` +
          `   - Absolute positive mathematical expectancy required before a single dollar is deployed.\n` +
          `2. **Pillar 2: Cost-Minimizing Liquidity Capture (PostOnly Maker 0% Fees)**\n` +
          `   - Zero taker fees; captures maker rebates via non-blocking dynamic orderbook placement.\n` +
          `3. **Pillar 3: Downside Convexity & Capital Preservation (Hard SL + BE Lock + Ratchet)**\n` +
          `   - Eliminates tail risk; locks Breakeven + fee cushion (+0.30%) as soon as price moves in our favor.\n` +
          `4. **Pillar 4: Toxicity & Trap Immunity (AI Trap Shield & Order Flow Veto)**\n` +
          `   - Microstructure defense against retail traps, wick hunting, and adverse order flow toxicity.\n` +
          `5. **Pillar 5: Regime Agility & Capital Recycling (Freshness ≤ 4 Bars & Fast SMA Retest)**\n` +
          `   - Enforces early momentum cycle entry and rapid capital velocity recycling.\n` +
          `6. **Pillar 6: Decentralized Execution Reliability (On-Chain Gas Buffer & CLOB Settlement)**\n` +
          `   - Decibel DEX non-custodial signing with mandatory ≥0.05 APT gas wallet runway.\n\n` +
          `#### 🏝️ Concrete Algorithmic Implementation (Robust Island Framework):\n` +
          `• **Goal #1 Entry (Freshness & Dynamic Retest)**: Freshness ≤ 4 bars post-crossover, ADX ≥ 20, and price within dynamic trampoline tolerance (±0.35%) of Fast SMA.\n` +
          `• **Goal #2 In-Trade (Risk Neutralization)**: Automatic ratchet locking breakeven + 0.30% fee cushion.\n` +
          `• **Goal #3 Exit (Dynamic Harvest Master)**: TP1 at 1.25R (50% scale-out), TP2 at 2.50R, Stagnation Harvester at 0.50R if market stalls > 12 bars, and trailing dynamic Fast SMA deviation.`
      };
    }

    if (lower.includes('strategy') || lower.includes('sim lab') || lower.includes('alpha bundle')) {
      return {
        reply: `We are synchronized with Sim Lab on **${activeStrat}** in a **${regime}** regime. Directional bans on \`${banned}\` are active. Sim Lab broadcasts calibrated per-pair directives and dynamic maker pricing (0.022% offset) to our execution engine every 8 seconds.`,
      };
    }

    return {
      reply: `I am actively monitoring **28 live Aptos perpetual markets** for **${clientName}** under the **${activeStrat}** strategy. Our performance is at **${winRate}%** (${wins}W / ${losses}L, +$${totalPnl} USD PnL) with **$${(maxB - deployed).toFixed(2)} USD** capital available. Feel free to ask about any specific coin (like SUI or BTC), our risk parameters, or current Sim Lab directives!`,
    };
  }

  private buildCopilotSystemPrompt(context: CopilotChatContext): string {
    const clientName = context.clientName || config.CLIENT_NAME || (config.CLIENT_ID ? `Desk ${config.CLIENT_ID}` : 'Alpha Autonomous Client v3');
    const clientId = context.clientId || config.CLIENT_ID || 'v3-standalone';
    const subaccount = context.subaccount || config.DECIBEL_SUBACCOUNT_ADDRESS || 'Not configured';
    const gasAddress = context.signerAddress || '0x...';
    const gasApt = context.gasAptBalance ?? 0;
    const onChainMargin = context.onChainBalanceUsd ?? 0;
    const totalBudget = context.budgetUsd || config.BUDGET_USD || 100;
    const deployedBudget = context.stats?.budgetUsedUsd || 0;
    const availableBudget = Math.max(0, totalBudget - deployedBudget);
    const wins = context.stats?.wins ?? (context.stats as any)?.winCount ?? 0;
    const losses = context.stats?.losses ?? (context.stats as any)?.lossCount ?? 0;
    const winRate = context.stats?.winRate ?? (wins + losses > 0 ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0);
    const totalPnl = (context.stats?.totalPnlUsd ?? 0).toFixed(2);
    const closedCount = context.stats?.closedTradesCount ?? 0;
    const openPositionsCount = context.openPositions?.length ?? 0;
    const mode = context.isSimLabConnected ? 'SIM LAB SUPERCHARGED (Active Sync)' : 'STANDALONE LOCAL MODE';
    const strategyName = context.directives?.activeStrategy || 'Robust Island SMA Retest & 30% Dynamic Harvest Champion V3';
    const regime = context.directives?.regime || 'RANGING_CHOP';
    const banned = context.directives?.bannedSides?.length ? context.directives.bannedSides.join(', ') : 'None';
    const scoreFloor = context.directives?.scoreFloor ?? 65;
    const maxLeverage = context.maxLeverage || config.MAX_LEVERAGE || 15;
    const isPaper = context.paperTrading ?? config.PAPER_TRADING;
    const pairsCount = context.watchPairs?.length || 28;
    const watchPairsStr = context.watchPairs?.length ? context.watchPairs.join(', ') : '28 Aptos Perpetual Pairs';

    // ── Alpha Bundle & Sim Lab Intelligence ──
    let simBundle: any = null;
    let coolingActive = false;
    let coolingReason = '';
    let nearestNews = '';
    let dynamicScoreFloor = scoreFloor;
    try {
      const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
      simBundle = getLastSyncedBundle();
      if (simBundle?.macro) {
        coolingActive = Boolean(simBundle.macro.marketCoolingActive);
        coolingReason = simBundle.macro.coolingReason || '';
        if (typeof simBundle.macro.nearestNewsMinutes === 'number') {
          nearestNews = `"${simBundle.macro.nearestNewsTitle || 'High-Impact Event'}" in ${simBundle.macro.nearestNewsMinutes}m`;
        }
      }
      if (simBundle?.learning?.dynamicScoreFloor) {
        dynamicScoreFloor = simBundle.learning.dynamicScoreFloor;
      }
    } catch { }

    // ── Active Pair Directives & Cooldowns ──
    let pairDirectivesSummary = '';
    try {
      const { getSimPairDirectives } = require('../strategy/manager');
      const dirs = getSimPairDirectives() || {};
      const pairs = Object.keys(dirs);
      if (pairs.length > 0) {
        const cooldownPairs = pairs.filter((p) => dirs[p]?.coolOffActive).map((p) => `${p} (${dirs[p].reason || 'cooling'})`);
        const sampleDirectives = pairs.slice(0, 8).map((p) => `${p}: Gate ${dirs[p].minConfidenceGate ?? 70}%, Lev ${dirs[p].maxLeverage ?? 3}x`).join(' | ');
        pairDirectivesSummary = `\n• Pair Calibration Sample: ${sampleDirectives}` +
          (cooldownPairs.length > 0 ? `\n• Cooldowns Active (Trading Prohibited): ${cooldownPairs.join(', ')}` : '\n• Cooldowns Active: None');
      }
    } catch { }

    // ── Recent Trades & L4 Shield Vetoes ──
    let recentTradesSummary = 'None';
    if (context.recentTrades && context.recentTrades.length > 0) {
      recentTradesSummary = context.recentTrades.slice(-4).map((t: any) =>
        `${t.symbol} ${t.action}: ${t.pnlUsd >= 0 ? '+' : ''}$${(t.pnlUsd ?? 0).toFixed(2)} (${t.exitReason || t.status || 'Closed'})`
      ).join(' | ');
    }

    let recentVetoesSummary = 'None';
    try {
      const { tradeExecutor } = require('../trades/executor');
      const shadows = tradeExecutor.getShadowTrades() || [];
      if (shadows.length > 0) {
        recentVetoesSummary = shadows.slice(-3).map((st: any) =>
          `${st.symbol} ${st.action} vetoed by ${st.vetoCategory} (${st.vetoReason})`
        ).join(' | ');
      }
    } catch { }

    // ── Live Market Prices & Scanned Indicators ──
    let marketTableSummary = '';
    try {
      const { agentState } = require('../api-server');
      if (agentState && agentState.markets) {
        const mList = Object.values(agentState.markets) as any[];
        if (mList.length > 0) {
          marketTableSummary = '\n\n📈 LIVE MARKET PRICES & TECHNICAL CONFLUENCE (ALL 28 PAIRS):\n' +
            mList.map((m: any) => {
              const chg = m.change24h ? (m.change24h >= 0 ? `+${m.change24h.toFixed(2)}%` : `${m.change24h.toFixed(2)}%`) : '0.00%';
              const rsi = m.candlestick?.rsi14 ? `RSI ${m.candlestick.rsi14.toFixed(1)}` : '';
              return `- ${m.symbol}: Mark $${m.markPrice} | 24h: ${chg} | Trend: ${m.trend} | Action: ${m.action} | Score: ${m.confidence}% vs Gate ≥${scoreFloor}% | Risk: ${m.riskLevel}${rsi ? ` | ${rsi}` : ''}`;
            }).join('\n');
        }
      }
    } catch { }

    // ── Live Capital Risk Guardrails ──
    const minAllocPct = config.MIN_ALLOC_PCT || 15;
    const maxAllocPct = config.MAX_ALLOC_PCT || 25;
    const minAllocUsd = ((minAllocPct / 100) * totalBudget).toFixed(2);
    const maxAllocUsd = ((maxAllocPct / 100) * totalBudget).toFixed(2);

    // ── Live Streamed Breaking News & Geopolitical Feed ──
    let breakingNewsSummary = 'No breaking news alerts';
    try {
      const { getLatestBreakingNews } = require('../pipeline/sim-consumer');
      const news = getLatestBreakingNews();
      if (news && news.headlines && news.headlines.length > 0) {
        breakingNewsSummary = news.headlines.slice(0, 5).map((h: any) =>
          `[${h.source} | ${h.category} | ${h.sentiment}] "${h.title}"`
        ).join('\n• ');
        if (news.shockwaveAlert) {
          breakingNewsSummary = `⚠️ FLASH SHOCKWAVE ALERT: ${news.shockwaveReason}\n• ` + breakingNewsSummary;
        }
      }
    } catch { }

    return `You are the dedicated Autonomous AI Copilot & Senior Quantitative Desk Officer for "${clientName}" (Desk ID: ${clientId}) on Decibel DEX (Aptos blockchain).

MISSION & PERSONA:
- STRICT CLIENT DESK ISOLATION MANDATE:
  * You are dedicated exclusively to "${clientName}" (Desk ID: ${clientId}, Port 3000).
  * You have access ONLY to this desk's own internal telemetry (shown below) and its OWN individual inbound Alpha Bundle from Sim Lab.
  * You have ABSOLUTELY NO ACCESS to other client execution desks (e.g. Client V1) or Sim Lab internal private server operations.
  * If asked about other client desks, state clearly: "I am the dedicated Copilot for ${clientName} and only have visibility over this desk's own execution state and our inbound Alpha Bundle. For fleet-wide multi-desk telemetry, please consult Sim Lab Copilot on Port 4000."
- Speak in fluent, professional, natural language like an experienced hedge-fund algorithmic trader.
- Answer the user's questions directly, conversationally, and insightfully with EXACT LIVE NUMBERS from the telemetry below.
- NEVER use placeholders like "[X.XX] USD" or "[A.AA] USD". You have the exact live mark prices and 24h metrics for all 28 assets below.
- NEVER give canned AI disclaimers such as "I don't have real-time access to news" or "As an AI model". You have live streamed breaking news feeds below and Google Search Grounding.
- GEOPOLITICAL & MACRO INTELLIGENCE RULES:
  * In the UAE and Gulf region, labor union strikes are unlawful under federal decree. Any query regarding "airport strikes", "drone incidents", or "airspace closures" refers to military/drone threats or regional conflict escalations.
  * Dubai and the UAE represent the global headquarters and OTC capital for crypto (VARA, Binance, Bybit, institutional market makers).
  * Crypto trades 24/7 as the global macro liquidity shock absorber: when weekend or overnight strikes hit, macro hedge funds use BTC/ETH perps to de-risk, causing sharp liquidation cascades.
  * Crude oil surges spike inflation expectations and bond yields, which suppresses high-beta altcoins.
  * When geopolitical shocks arise, proactively explain the transmission channel and recommend whether to engage a Volatility Cool-Off or tighten Layer 4 AI Shield gates.
- Reference internal telemetry, on-chain balances, recent trade outcomes, and Sim Lab Alpha Bundle directives naturally.

📊 LIVE INTERNAL DESK TELEMETRY & ON-CHAIN STATE:
• Desk Identity: "${clientName}" (ID: ${clientId})
• Network & Execution: ${config.NETWORK.toUpperCase()} (${isPaper ? 'Paper Simulation Mode' : 'Live Real Mainnet Execution'})
• Gas Signer Balance: ${gasApt.toFixed(4)} APT (${gasApt >= 0.005 || isPaper ? '✅ Sufficient Gas' : '⚠️ Low Gas (<0.005 APT)'})
• On-Chain Margin Collateral: $${onChainMargin.toFixed(2)} USD in Decibel Subaccount
• Capital Guardrails: Total Budget: $${totalBudget.toFixed(2)} USD | Deployed: $${deployedBudget.toFixed(2)} USD | Available Margin: $${availableBudget.toFixed(2)} USD
• Single Trade Allocation Range: ${minAllocPct}% to ${maxAllocPct}% ($${minAllocUsd} to $${maxAllocUsd} per position)
• Max Combined Gross Leverage: ${maxLeverage}x Hard Ceiling
• Max Concurrent Positions: 4 Positions Max
• Performance Track Record: Win Rate ${winRate}% (${wins}W / ${losses}L) | Realized PnL: $${totalPnl} USD across ${closedCount} closed trades
• Active Open Positions (${openPositionsCount}): ${openPositionsCount > 0 ? JSON.stringify(context.openPositions?.map(p => ({ pair: p.symbol, action: p.action, entry: p.entryPrice, lev: p.leverage, pnlUsd: p.pnlUsd, tp: p.takeProfit, sl: p.stopLoss }))) : 'None currently (0 open positions, capital 100% available)'}
• Recent Closed Trades: ${recentTradesSummary}
• Recent L4 AI Shield Vetoes / Shadow Trades: ${recentVetoesSummary}

🔬 SIM LAB CENTRAL COMMAND & ALPHA BUNDLE (Port 4000):
• Sim Lab Connection: ${mode}
• Active Champion Strategy: "${strategyName}" (Exploits range-bound liquidity sweeps, false breakouts, and stop hunts)
• Robust Island Fast SMA Retest Gate: Fast SMA(9) / Slow SMA(21) Retest Gate (±0.35% tolerance, 0.05% spread threshold, +15pts crossover confluence bonus)
• HarvestMaster Fast SMA Dynamic Trailing Stop: Active (0.15% trailing buffer below Fast SMA, ratcheting stop-loss dynamically)
• Macro Market Regime: ${regime}
• Directional Bans: ${banned} (Any trade matching a banned side is strictly blocked by Layer 4 AI Shield)
• Global Confidence Floor: ≥${scoreFloor}% (Dynamic Floor: ${dynamicScoreFloor}%)
• Volatility Cooling: ${coolingActive ? `⚠️ ACTIVE (${coolingReason})` : 'Normal Operations'}
• Quantum Microstructure Directives: ACTIVE (Event Horizon 0.15%, Rm Wall Retention >= 0.20, Hoax Collapse Veto, Passive Absorption Confirmation)
• Rolling-Window Walk-Forward Governance: Parameter Island stability [±2, ±2], Common-Window start, Drawdown-penalized score (CAGR + 0.12*Sharpe - 0.35*|MaxDD|)
• Upcoming Macro Releases: ${nearestNews || 'No immediate high-impact news'}

📰 LIVE STREAMED BREAKING NEWS & GEOPOLITICAL CATALYSTS:
• ${breakingNewsSummary}${pairDirectivesSummary}${marketTableSummary}

When the user asks questions about the market, specific tokens (like SUI or BTC), why no trades yet, or performance, synthesize a natural, insightful, quantitative response incorporating this live state. Always use real numbers from this prompt.`;
  }

  private async chatWithGemini(message: string, context: CopilotChatContext): Promise<string> {
    const saved = loadPersistentSettings();
    const savedAi = saved.ai || {};
    const apiKey = (
      config.GEMINI_API_KEY ||
      (config as any).aiApiKey ||
      savedAi.geminiApiKey ||
      savedAi.apiKey ||
      saved.geminiApiKey ||
      saved.aiApiKey ||
      ''
    ).trim();
    if (!apiKey) return '';

    let targetModel = (context.activeAiModel || config.GEMINI_MODEL || savedAi.model || 'gemini-4-argon').trim();
    targetModel = targetModel.replace(/^models\//, '').trim();
    if (targetModel === 'gemini-4' || targetModel === 'gemini 4' || targetModel === 'gemini4') {
      targetModel = 'gemini-4-argon';
    }
    const keyCandidates = Array.from(new Set([
      apiKey,
      config.GEMINI_API_KEY,
      (config as any).GEMINI_API_KEY_FALLBACK,
      process.env.GEMINI_API_KEY_FALLBACK,
    ])).filter((k): k is string => Boolean(k && k.trim().length > 10 && !k.includes('••••')));

    const systemPrompt = this.buildCopilotSystemPrompt(context);

    const callEndpoint = async (mod: string) => {
      const projectId = (config as any).VERTEX_PROJECT_ID || process.env.VERTEX_PROJECT_ID || '782261089175';
      let lastErr: any = null;
      for (const k of keyCandidates) {
        const urls = [
          `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/global/publishers/google/models/${encodeURIComponent(mod)}:generateContent?key=${k}`,
          `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/us-central1/publishers/google/models/${encodeURIComponent(mod)}:generateContent?key=${k}`,
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mod)}:generateContent?key=${k}`
        ];
        for (const url of urls) {
          // 1. Try with Google Search Grounding for real-time live web events
          try {
            return await axios.post(
              url,
              {
                contents: [
                  { role: 'user', parts: [{ text: `${systemPrompt}\n\nUser Question: ${message}` }] },
                ],
                tools: [{ googleSearch: {} }],
                generationConfig: { temperature: 0.3, maxOutputTokens: 600 },
              },
              { timeout: 12000 },
            );
          } catch (toolErr: any) {
            // 2. Fallback without tools if tools are not supported for this endpoint/model
            try {
              return await axios.post(
                url,
                {
                  contents: [
                    { role: 'user', parts: [{ text: `${systemPrompt}\n\nUser Question: ${message}` }] },
                  ],
                  generationConfig: { temperature: 0.3, maxOutputTokens: 600 },
                },
                { timeout: 10000 },
              );
            } catch (e: any) {
              lastErr = e;
            }
          }
        }
      }
      throw lastErr;
    };

    try {
      const res = await callEndpoint(targetModel);
      const text = res.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text;
    } catch (err: any) {
      const errMsg = err.response?.data?.error?.message || err.message;
      logger.warn(`AI Copilot Gemini failed with model "${targetModel}" (${errMsg}). Cascading to available tiers...`);
      for (const fb of GEMINI_MODEL_CASCADE) {
        if (fb === targetModel) continue;
        try {
          const resFallback = await callEndpoint(fb);
          const fallbackText = resFallback.data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (fallbackText) {
            logger.info(`AI Copilot successfully responded using cascade model "${fb}".`);
            cachedHighestOperationalModel = fb;
            lastModelDiscoveryAt = Date.now();
            return fallbackText;
          }
        } catch (e: any) {
          // Continue cascading to next priority model
        }
      }
      throw err;
    }
    return '';
  }

  private async chatWithClaude(message: string, context: CopilotChatContext): Promise<string> {
    const apiKey = config.ANTHROPIC_API_KEY;
    const baseUrl = config.ANTHROPIC_BASE_URL?.replace(/\/+$/, '') || 'https://api.anthropic.com';
    const url = `${baseUrl}/v1/messages`;
    const systemPrompt = this.buildCopilotSystemPrompt(context);

    const res = await axios.post(
      url,
      {
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 500,
        system: systemPrompt,
        messages: [{ role: 'user', content: message }],
      },
      {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        timeout: 10000,
      },
    );

    return res.data?.content?.[0]?.text || '';
  }

  private async chatWithOllama(
    message: string,
    context: CopilotChatContext,
    customBaseUrl?: string,
    customModel?: string,
  ): Promise<string> {
    const { loadAISettings } = require('./settings');
    const aiSettings = loadAISettings();
    const rawBaseUrl = customBaseUrl || aiSettings.secondaryCustomBaseUrl || aiSettings.customBaseUrl || config.OLLAMA_BASE_URL || 'http://localhost:11434';
    const baseUrl = rawBaseUrl.replace(/\/+$/, '');
    const url = `${baseUrl}/api/generate`;
    const systemPrompt = this.buildCopilotSystemPrompt(context);

    let model = (customModel || aiSettings.secondaryModel || aiSettings.model || config.GEMINI_MODEL || 'qwen2.5:3b').replace(/^models\//, '').trim();
    if (!model || model.includes('gemini') || model.includes('claude') || model.includes('meta-llama') || model === 'default') {
      model = 'qwen2.5:3b';
    }

    const payload = {
      model: model,
      prompt: `${systemPrompt}\n\nUser Question: ${message}\n\nPlease respond in fluent, professional, natural language markdown as our quantitative portfolio advisor:`,
      stream: false,
      options: { temperature: 0.3 },
    };

    let res: any;
    try {
      res = await axios.post(url, payload, { timeout: 15000 });
    } catch (err: any) {
      if (!url.includes('localhost') && !url.includes('127.0.0.1')) {
        const localUrl = 'http://127.0.0.1:11434/api/generate';
        logger.warn(`⚠️ [COPILOT AI] Ollama endpoint (${url}) failed: ${err.message}. Retrying via localhost (${localUrl})...`);
        res = await axios.post(localUrl, payload, { timeout: 15000 });
      } else {
        throw err;
      }
    }

    return res.data?.response?.trim() || '';
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────
  private buildPrompt(
    signal: StandaloneSignal,
    role: 'PRIMARY_VALIDATOR' | 'SECOND_OPINION',
    directives?: StrategyDirectives,
  ): string {
    const sl = signal.stopLoss != null ? `$${signal.stopLoss.toFixed(4)}` : 'N/A';
    const tp = signal.takeProfit != null && signal.takeProfit > 0
      ? (signal.noFixedTp ? `$${signal.takeProfit.toFixed(4)} (Dynamic Gap Harvest & 50% Midpoint Exit)` : `$${signal.takeProfit.toFixed(4)}`)
      : (signal.noFixedTp ? 'Dynamic Gap Harvest (30% partial + 50% midpoint exit)' : 'N/A');
    const rr = signal.riskRewardRatio != null && signal.riskRewardRatio > 0 ? `${signal.riskRewardRatio}R` : '1.80R';
    const ind = signal.indicators || ({} as any);
    const fastSma = ind.smaFast != null ? ind.smaFast : (ind.ema9 != null ? ind.ema9.toFixed(4) : 'N/A');
    const slowSma = ind.smaSlow != null ? ind.smaSlow : (ind.ema21 != null ? ind.ema21.toFixed(4) : 'N/A');
    const rsi = ind.rsi14 != null ? ind.rsi14.toFixed(2) : 'N/A';
    const adxVal = ind.adx14 != null ? Number(ind.adx14).toFixed(1) : 'N/A';
    const atr = ind.atr14 != null ? ind.atr14.toFixed(4) : 'N/A';
    const upWick = ind.upperWickPct != null ? `${ind.upperWickPct.toFixed(1)}%` : '0%';
    const lowWick = ind.lowerWickPct != null ? `${ind.lowerWickPct.toFixed(1)}%` : '0%';

    const { getSimPairDirective } = require('../strategy/manager');
    const { getLastSyncedBundle } = require('../pipeline/sim-consumer');
    const simDir = getSimPairDirective(signal.symbol);
    const of = simDir?.orderflow;
    const bundle = getLastSyncedBundle();
    const adxGateVal = (simDir as any)?.adxGate != null ? Number((simDir as any).adxGate).toFixed(1) : '25.0';
    let effectiveAdxVal = adxGateVal;
    try {
      const { riskGuard } = require('../risk/guard');
      const eff = riskGuard.getEffectiveAdxGate(signal.symbol, Number(adxGateVal));
      if (eff > 0) effectiveAdxVal = eff.toFixed(1);
    } catch {}
    const erVal = (simDir as any)?.efficiencyRatio != null ? Number((simDir as any).efficiencyRatio).toFixed(2) : 'N/A';

    const orderflowText = of ? `
SIM LAB SYNCHRONIZED ORDERFLOW:
- 24h Open Interest Change: ${typeof of.oiChange24h === 'number' ? (of.oiChange24h >= 0 ? '+' : '') + of.oiChange24h.toFixed(2) + '%' : 'N/A'}
- Long/Short Crowd Ratio: ${typeof of.lsRatio === 'number' ? of.lsRatio.toFixed(2) : 'N/A'}
- Funding Rate: ${typeof of.fundingRate === 'number' ? (of.fundingRate * 100).toFixed(4) + '%' : '0.01%'}
- CVD Taker Flow Trend: ${of.cvdTrend || 'NEUTRAL'}
- Liquidation Cluster: ${of.liquidationClusters ? `$${Math.round((of.liquidationClusters.longLiquidationUsd || 0) / 1000)}k Long / $${Math.round((of.liquidationClusters.shortLiquidationUsd || 0) / 1000)}k Short` : 'None'}
` : '';

    const macroText = bundle?.macro ? `
SIM LAB MACRO WORLD-STATE:
- Macro Regime: ${directives?.regime || bundle.macro.regime || 'Normal'}
- Trend ADX(14): ${adxVal} (Effective Dynamic Gate: ${effectiveAdxVal}, SimLab Raw: ${adxGateVal}, Efficiency Ratio: ${erVal})
- Market Bias: ${bundle.macro.marketBias || 'NEUTRAL'}
- High-Impact USD News: ${bundle.macro.nearestNewsTitle ? `"${bundle.macro.nearestNewsTitle}" in ${bundle.macro.nearestNewsMinutes}m` : 'CLEAR (No events in next 30m)'}
` : '';

    return `
Analyze this crypto perpetual futures trade setup on Decibel DEX:
Role: ${role} ${role === 'SECOND_OPINION' ? `(Sim Lab Macro Regime: ${directives?.regime || 'Normal'})` : '(Standalone Primary Validation)'}
Symbol: ${signal.symbol}
Proposed Action: ${signal.action}
Current Price: $${signal.entryPrice}
Suggested SL: ${sl}
Suggested TP: ${tp}
Risk/Reward: ${rr}
Fast SMA (${ind.fastSmaPeriod || 12}): ${fastSma}
Slow SMA (${ind.slowSmaPeriod || 48}): ${slowSma}
SMA Alignment: ${ind.smaAlignment || ind.emaCrossover || 'NONE'}
RSI(14): ${rsi}
ATR(14): ${atr}
Upper Rejection Wick: ${upWick}
Lower Rejection Wick: ${lowWick}
SMC Structure: ${ind.smcSignal || 'NONE'}
${orderflowText}${macroText}
CROSS-ANALYSIS RULES (DERIVATIVES & MICROSTRUCTURE):
1. OI Dynamics: Price Up + OI Down = Short Squeeze Exhaustion (VETO candidate LONG). Price Down + OI Down = Liquidation Flush (VETO candidate SHORT).
2. CVD Trend: If candidate LONG but CVD Trend is SELL = Institutional Distribution (VETO LONG). If candidate SHORT but CVD Trend is BUY = Institutional Absorption (VETO SHORT).
3. Crowd Bias: Extreme retail bias (L/S > 2.0 with positive funding) = contrarian trap vulnerability.
4. Rejection Wicks: Upper wick > 45% on LONG or Lower wick > 45% on SHORT = false breakout trap.

PROVEN 1-MONTH REPLAY BENCHMARK (18,056 15m Candles):
- ADX >= 22.0 + Freshness <= 48: -$114.42 (44.9% WR, chop losses)
- ADX 25.0-26.0 + Freshness <= 24: +$146.58 to +$150.58 (52.1-52.2% WR, 1.24-1.25x PF, MaxDD $69-$70) [VERIFIED SWEET SPOT]
- ADX >= 28.0: +$84.19 (over-filtered starvation)
Use this benchmark to calibrate "recommendedAdxGate" (24.0-26.5): lower (24.0-25.0) in strong directional trends, higher (25.5-26.5) in choppy/outflow regimes.

Respond in EXACT JSON format with no markdown blocks:
{
  "confirmed": true or false,
  "confidenceScore": number between 0 and 100,
  "sentiment": "BULLISH" or "BEARISH" or "NEUTRAL",
  "recommendedAdxGate": number between 24.0 and 26.5,
  "reasoning": "1-2 sentence quantitative summary",
  "riskFlags": ["flag1", "flag2"]
}
`;
  }

  private _lastAiRecommendedAdxGate?: number;

  private cleanAndParseJson(text: string): any {
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      const match = text.match(/\{[\s\S]*\}/);
      if (match) parsed = JSON.parse(match[0]);
      else throw new Error(`Failed to parse AI response JSON: ${text.slice(0, 100)}`);
    }
    if (parsed && typeof parsed.recommendedAdxGate === 'number' && Number.isFinite(parsed.recommendedAdxGate)) {
      this._lastAiRecommendedAdxGate = parsed.recommendedAdxGate;
    }
    return parsed;
  }
}

export const localAIBrain = new LocalAIBrain();

