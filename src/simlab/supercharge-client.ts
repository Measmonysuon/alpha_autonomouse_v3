/**
 * Sim Lab AI Cloud Supercharge Plugin
 * 
 * Optional plug-and-play connector to Sim Lab (cloud or localhost:4000).
 * Decodes base64url token `simlab_live_...`, pairs client with Sim Lab, syncs live macro
 * directives, and feeds 8-second telemetry back to Fleet Command.
 * 
 * Zero-Interruption Failover:
 * If Sim Lab disconnects or returns 403, the client NEVER halts—it immediately drops back
 * into Pure Standalone Mode seamlessly.
 */

import axios from 'axios';
import { updateJsonFileSync } from '../utils/atomic-write';
import { config, watchPairs, isClientConfigured, DEFAULT_SIMLAB_CANDIDATE_URLS, SETTINGS_FILE_PATH } from '../config';
import { logger } from '../utils/logger';
import { standaloneEngine, StrategyDirectives } from '../engine/standalone-engine';
import { tradeExecutor } from '../trades/executor';
import { portfolioHarvester, applySimHarvesterCalibration } from '../engine/harvester';
import {
  applySimStrategyDirectives,
  applySimPairDirectives,
  updateStrategySyncConfig,
  clearSimStrategyDirectives,
} from '../strategy/manager';
import { isSimConsumerRunning } from '../pipeline/sim-consumer';

export interface SimLabTokenPayload {
  v: number;        // version (e.g. 1)
  s: string;        // serverUrl (e.g. "https://simlab.example.com" or "http://127.0.0.1:4000")
  k: string;        // keyId
  sec: string;      // secret token
  cf?: string;      // Optional Cloudflare WAF bypass key for external tunnel endpoints
}

export interface SimLabFeatureFlags {
  syncMacroRegime: boolean;
  syncIndicators: boolean;
  syncDirectionalBans: boolean;
  syncCounterfactual: boolean;
  syncTelemetry: boolean;
  syncStrategyStudio: boolean;
}

export interface PairingResponse {
  success: boolean;
  message?: string;
  clientId?: string;
  directives?: {
    activeStrategy?: string;
    scoreFloor?: number;
    bullTrapUpperWickPct?: number;
    bannedSides?: ('LONG' | 'SHORT')[];
    regime?: string;
  };
}

export interface HeartbeatPayload {
  token: string;
  keyId?: string;
  clientName: string;
  subaccountAddress: string;
  operatingMode: 'STANDALONE' | 'SIMLAB_SUPERCHARGED';
  paperTrading: boolean;
  budgetUsd: number;
  totalTrades: number;
  winRate: number;
  totalPnlUsd: number;
  openPositionsCount: number;
  openPositions: any[];
  timestamp: number;
}

export class SimLabSuperchargeClient {
  private isEnabled = false;
  private isConnected = false;
  private serverUrl = '';
  private keyId = '';
  private secret = '';
  private cfBypassKey = config.CF_WAF_KEY || 'sk-decibel-e1ad623ef2b26d9cd07c7ecd478116b0';
  private rawToken = '';
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatInFlight: boolean = false;
  private consecutiveFailures = 0;
  private featureFlags: SimLabFeatureFlags = {
    syncMacroRegime: true,
    syncIndicators: true,
    syncDirectionalBans: true,
    syncCounterfactual: true,
    syncTelemetry: true,
    syncStrategyStudio: true,
  };
  private lastBundleLearning: any = null;
  private isKeyExpired: boolean = false;
  private keyExpiredMessage: string = '';

  constructor() {
    this.loadPersistentConfig();
    if (!this.rawToken) {
      this.rawToken = config.SIMLAB_KEY ? config.SIMLAB_KEY.trim() : '';
    }

    // Default to configured URL or local Sim Lab
    if (!this.serverUrl) {
      this.serverUrl = (config.SIMLAB_SERVER_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    }

    if (!this.rawToken) {
      logger.info(`🛡️ [STANDALONE MODE] No SIMLAB_KEY configured. Running in local standalone mode.`);
    } else if (this.rawToken.startsWith('simlab_live_')) {
      const decoded = this.decodeToken(this.rawToken);
      if (decoded) {
        if (!config.SIMLAB_SERVER_URL && decoded.s) {
          this.serverUrl = decoded.s.replace(/\/+$/, '');
        }
        this.keyId = decoded.k;
        this.secret = decoded.sec;
        if (decoded.cf) {
          this.cfBypassKey = decoded.cf;
        }
        this.isEnabled = true;
        logger.info(`⚡ [SIM LAB] Supercharge Key detected for ${this.serverUrl} (Key ID: ${this.keyId})`);
        this.startPipelineTelemetry();
      }
    }
  }

  private loadPersistentConfig(): void {
    try {
      const fs = require('fs');
      const path = require('path');
      const settingsPath = path.resolve(process.cwd(), 'data/settings.json');
      if (fs.existsSync(settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (parsed.simlab) {
          const candidateUrl = parsed.simlab.url ? String(parsed.simlab.url).trim().replace(/\/+$/, '') : '';
          if (config.SIMLAB_SERVER_URL) {
            this.serverUrl = config.SIMLAB_SERVER_URL.replace(/\/+$/, '');
          } else if (candidateUrl) {
            this.serverUrl = candidateUrl;
          }
          if (parsed.simlab.key) this.rawToken = parsed.simlab.key;
          if (parsed.simlab.features) {
            this.featureFlags = { ...this.featureFlags, ...parsed.simlab.features };
          }
        }
      }
    } catch {}

    if (!this.serverUrl) {
      this.serverUrl = (config.SIMLAB_SERVER_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    }
  }

  public getFeatureFlags(): SimLabFeatureFlags {
    return { ...this.featureFlags };
  }

  public updateFeatureFlags(flags: Partial<SimLabFeatureFlags>, customUrl?: string): void {
    this.featureFlags = { ...this.featureFlags, ...flags };
    if (customUrl) {
      this.serverUrl = customUrl.trim().replace(/\/+$/, '');
    }

    // ── Feature 6: Dynamic Strategy Adaptation Synchronizer ──
    if (typeof flags.syncStrategyStudio === 'boolean') {
      updateStrategySyncConfig({
        syncGlobalStrategy: flags.syncStrategyStudio,
        syncPairOverrides: flags.syncStrategyStudio,
      });
      if (!flags.syncStrategyStudio) {
        clearSimStrategyDirectives();
        logger.info('🔓 [DYNAMIC STRATEGY ADAPTATION] Disabled by user — 100% manual control active for global and pair strategies.');
      } else {
        logger.info('⚡ [DYNAMIC STRATEGY ADAPTATION] Enabled by user — Sim Lab will dynamically adapt global and pair strategies.');
      }
    }

    // ── Feature 3: Pair Directional Bans & Cooldowns Synchronizer ──
    if (flags.syncDirectionalBans === false) {
      standaloneEngine.updateDirectivesFromSimLab({ bannedSides: [] });
      logger.info('🔓 [DIRECTIONAL BANS] Directional bans disabled by user — all trading sides unblocked.');
    }

    // ── Feature 1: Macro Market Regime Sync Synchronizer ──
    if (flags.syncMacroRegime === false) {
      standaloneEngine.updateDirectivesFromSimLab({ regime: 'ACTIVE_STANDALONE', notes: 'Sim Lab Macro Market Regime Sync disabled' });
      logger.info('🔓 [MACRO REGIME] Macro Market Regime Sync disabled by user — standalone market regime active.');
    }

    // Persist to data/settings.json via the single-writer helper (fresh
    // read-modify-write on the canonical path — never a cwd-relative copy).
    try {
      updateJsonFileSync(SETTINGS_FILE_PATH, (current: any) => {
        current.simlab = {
          ...(current.simlab || {}),
          url: this.serverUrl,
          key: this.rawToken,
          features: this.featureFlags,
        };
      });
    } catch {}
  }

  public async pingTest(targetUrl?: string, apiKey?: string): Promise<{ success: boolean; url: string; status?: string; uptime?: number; regime?: string; message?: string }> {
    const cleanUrl = (targetUrl || this.serverUrl || config.SIMLAB_SERVER_URL || 'http://127.0.0.1:4000').trim().replace(/\/+$/, '');
    const key = (apiKey !== undefined ? apiKey : this.rawToken).trim();
    if (!key) {
      return {
        success: false,
        url: cleanUrl,
        message: 'Sim Lab API Key is required. Please provide an API key or pairing token before testing connection (required even for local testing).',
      };
    }
    try {
      // 1. Probe /api/pipeline/alpha-bundle with API key
      const bundle = await axios.get(`${cleanUrl}/api/pipeline/alpha-bundle`, {
        headers: {
          'Authorization': `Bearer ${key}`,
          'x-api-key': key,
          'x-client-id': config.CLIENT_ID || 'desk-04-macstudio',
        },
        timeout: 4000,
      }).catch((err) => err.response || null);

      if (bundle && bundle.status === 200 && bundle.data) {
        if (bundle.data.success === false) {
          return {
            success: false,
            url: cleanUrl,
            message: 'Authentication Failed: Sim Lab server rejected this API Key.',
          };
        }
        const regime = bundle.data?.macroIntelligence?.decouplingRegime || bundle.data?.macro?.regime || 'Active';
        return {
          success: true,
          url: cleanUrl,
          status: 'Authenticated & Online',
          regime,
        };
      }

      // 2. Probe /health
      const health = await axios.get(`${cleanUrl}/health`, { timeout: 4000 }).catch(() => null);
      if (health && health.status === 200) {
        return {
          success: true,
          url: cleanUrl,
          status: health.data?.status || 'OK',
          uptime: health.data?.uptime,
          regime: 'Connected (Host Reachable)',
        };
      }

      return {
        success: false,
        url: cleanUrl,
        message: 'Endpoint did not return HTTP 200',
      };
    } catch (err: any) {
      return {
        success: false,
        url: cleanUrl,
        message: err.message,
      };
    }
  }

  public async connectWithKey(token: string, customUrl?: string): Promise<{ success: boolean; message: string }> {
    const clean = (token || '').trim();
    if (!clean) {
      this.disconnect();
      return {
        success: false,
        message: 'Sim Lab API Key is required. Please provide a valid API key or pairing token before connecting (required even for local testing).',
      };
    }

    if (customUrl) {
      this.serverUrl = customUrl.trim().replace(/\/+$/, '');
    }
    if (!this.serverUrl) {
      this.serverUrl = (config.SIMLAB_SERVER_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    }

    if (clean.startsWith('simlab_live_')) {
      const decoded = this.decodeToken(clean);
      if (decoded) {
        this.rawToken = clean;
        this.keyId = decoded.k;
        this.secret = decoded.sec;
        if (!customUrl && decoded.s) {
          this.serverUrl = decoded.s.replace(/\/+$/, '');
        }
      } else {
        return {
          success: false,
          message: 'Malformed Sim Lab pairing token. Token must be valid base64url starting with simlab_live_',
        };
      }
    } else {
      this.rawToken = clean;
      this.secret = clean;
      this.keyId = clean;
    }

    this.resetKeyExpired();
    this.isEnabled = true;
    this.updateFeatureFlags({}, this.serverUrl);

    const connected = await this.connect();
    let message = connected
      ? `Successfully connected & authenticated with Sim Lab at ${this.serverUrl}`
      : `Authentication failed at ${this.serverUrl}. Please ensure your API key is valid and authorized by Sim Lab.`;
    if (!connected && this.isKeyExpired) {
      message = this.keyExpiredMessage || 'Authentication failed: Sim Lab API key has expired. Please renew your license.';
    }
    return {
      success: connected,
      message,
    };
  }

  public disconnect(): void {
    this.isEnabled = false;
    this.isConnected = false;
    this.rawToken = '';
    this.keyId = '';
    this.secret = '';
    this.lastBundleLearning = null;
    config.OPERATING_MODE = 'STANDALONE';
    try {
      const { stopSimPipelineConsumer } = require('../pipeline/sim-consumer');
      stopSimPipelineConsumer();
    } catch {}
    try {
      const { resetSimLabOverrides } = require('../strategy/manager');
      resetSimLabOverrides();
    } catch {}
    standaloneEngine.resetToStandaloneDirectives('User disconnected Sim Lab');
    this.updateFeatureFlags({}, this.serverUrl);
  }

  public markKeyExpired(reason?: string): void {
    const msg = reason || 'Sim Lab API key has expired. Please renew your license.';
    this.isKeyExpired = true;
    this.keyExpiredMessage = msg;
    this.isConnected = false;
    this.isEnabled = false;
    config.OPERATING_MODE = 'STANDALONE';
    logger.warn(`⛔ [SIM LAB] Key Expired: ${msg}. Disconnected from Supercharge mode and running in pure Standalone.`);
    try {
      const { stopSimPipelineConsumer } = require('../pipeline/sim-consumer');
      stopSimPipelineConsumer();
    } catch {}
    try {
      const { resetSimLabOverrides } = require('../strategy/manager');
      resetSimLabOverrides();
    } catch {}
    standaloneEngine.resetToStandaloneDirectives(msg);
    this.updateFeatureFlags({}, this.serverUrl);
  }

  public getKeyExpiredStatus(): { isExpired: boolean; message: string } {
    return {
      isExpired: this.isKeyExpired,
      message: this.keyExpiredMessage,
    };
  }

  public resetKeyExpired(): void {
    this.isKeyExpired = false;
    this.keyExpiredMessage = '';
  }

  public configureToken(token: string): boolean {
    const cleanToken = (token || '').trim();
    if (!cleanToken.startsWith('simlab_live_')) {
      return false;
    }
    const decoded = this.decodeToken(cleanToken);
    if (!decoded) return false;

    this.rawToken = cleanToken;
    this.serverUrl = (config.SIMLAB_SERVER_URL || decoded.s || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    this.keyId = decoded.k;
    this.secret = decoded.sec;
    this.isEnabled = true;
    return true;
  }

  public isActive(): boolean {
    if (this.isKeyExpired) return false;
    return this.isConnected && Boolean(this.rawToken && this.rawToken.trim());
  }

  public getRawToken(): string {
    return this.rawToken;
  }

  public getServerUrl(): string {
    return this.serverUrl || config.SIMLAB_SERVER_URL || 'http://127.0.0.1:4000';
  }

  /**
   * Decodes a base64url token payload
   */
  public decodeToken(token: string): SimLabTokenPayload | null {
    try {
      const stripped = token.replace(/^simlab_live_/, '');
      // Handle base64url padding
      let base64 = stripped.replace(/-/g, '+').replace(/_/g, '/');
      while (base64.length % 4 !== 0) {
        base64 += '=';
      }
      const jsonStr = Buffer.from(base64, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      if (parsed && parsed.s && parsed.k && parsed.sec) {
        if (!parsed.cf && String(parsed.s).includes('measmony.me')) {
          parsed.cf = config.CF_WAF_KEY || 'sk-decibel-e1ad623ef2b26d9cd07c7ecd478116b0';
        }
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Helper to retrieve candidate Sim Lab URLs in order of preference:
   * 1. Localhost/127.0.0.1 (local instance first)
   * 2. Configured custom serverUrl (if non-local)
   * 3. Cloud (https://simlab.measmony.me)
   * 4. LAN candidates
   */
  public getCandidateUrls(): string[] {
    const list = [
      'http://127.0.0.1:4000',
      'http://localhost:4000',
      this.serverUrl,
      config.SIMLAB_SERVER_URL,
      ...(DEFAULT_SIMLAB_CANDIDATE_URLS || []),
      'https://simlab.measmony.me',
    ];
    const unique = new Set<string>();
    for (const item of list) {
      if (item && typeof item === 'string') {
        const clean = item.trim().replace(/\/+$/, '');
        if (clean) unique.add(clean);
      }
    }
    return Array.from(unique);
  }

  /**
   * Connects to Sim Lab and establishes pairing & heartbeat.
   * STRICT REQUIREMENT: API Key is required for connection, even for local test instances.
   */
  public async connect(): Promise<boolean> {
    if (!this.isEnabled) {
      this.isConnected = false;
      return false;
    }

    if (!this.rawToken || !this.rawToken.trim()) {
      logger.warn('⚠️ [SIM LAB] Connection aborted: API key is required even for local testing.');
      this.isConnected = false;
      this.isEnabled = false;
      standaloneEngine.resetToStandaloneDirectives('Sim Lab API key required');
      return false;
    }

    const candidateUrls = this.getCandidateUrls();
    logger.info(`📡 [SIM LAB] Connecting to Sim Lab across candidate endpoints: [${candidateUrls.join(', ')}] with API key (${this.rawToken.slice(0, 10)}...)...`);

    // 1. Try token pairing if token is provided across candidates
    if (this.rawToken.startsWith('simlab_live_')) {
      const payload = {
        token: this.rawToken,
        keyId: this.keyId,
        clientId: config.CLIENT_ID || 'desk-04-macstudio',
        clientName: config.CLIENT_NAME,
        subaccountAddress: config.DECIBEL_SUBACCOUNT_ADDRESS,
        delegateAddress: config.DECIBEL_OWNER_ADDRESS || '0x_delegate',
        budgetUsd: config.BUDGET_USD,
        paperTrading: config.PAPER_TRADING,
        network: config.NETWORK,
        timestamp: Date.now(),
      };

      for (const candUrl of candidateUrls) {
        try {
          const reqHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.rawToken}`,
            'X-SimLab-Client-Auth': this.secret,
            'x-api-key': candUrl.includes('measmony.me') ? (this.cfBypassKey || this.rawToken) : this.rawToken,
            'x-client-id': config.CLIENT_ID || 'v3-client',
          };

          const res = await axios.post<PairingResponse>(
            `${candUrl}/api/clients/pair-by-token`,
            payload,
            {
              headers: reqHeaders,
              timeout: 30000,
            },
          );

          if (res.data && res.data.success) {
            this.serverUrl = candUrl;
            this.isConnected = true;
            config.OPERATING_MODE = 'SIMLAB_SUPERCHARGED';
            this.consecutiveFailures = 0;
            logger.info(`⚡ [SIM LAB SUPERCHARGED] Token paired with ${candUrl}! Strategy directives synchronized.`);
            const dirs = res.data.directives || (res.data as any).calibratedDirectives;
            if (dirs) {
              this.applyDirectives(dirs);
            }
            this.startHeartbeat();
            return true;
          } else {
            const isExp = Boolean((res.data as any)?.expired || res.data?.message?.toLowerCase().includes('expired'));
            if (isExp) {
              this.markKeyExpired(res.data?.message || 'Sim Lab API key has expired');
              return false;
            }
            logger.warn(`⚠️ [SIM LAB] Token rejected by ${candUrl}: ${res.data?.message || 'Unauthorized'}`);
          }
        } catch (err: any) {
          const errDetail = err.response?.data?.error || err.message;
          const isExp = Boolean(err.response?.data?.expired || errDetail?.toLowerCase().includes('expired'));
          if (isExp) {
            this.markKeyExpired(errDetail);
            return false;
          }
          logger.warn(`⚠️ [SIM LAB] Token pair failed at ${candUrl}: ${errDetail}`);
        }
      }
    }

    // 2. Direct pipeline connection or fallback probing with API Key authentication headers
    for (const candUrl of candidateUrls) {
      try {
        const probeHeaders: Record<string, string> = {
          'Authorization': `Bearer ${this.rawToken}`,
          'x-api-key': candUrl.includes('measmony.me') ? (this.cfBypassKey || this.rawToken) : this.rawToken,
          'x-client-id': config.CLIENT_ID || 'v3-client',
        };

        const bundleRes = await axios.get(`${candUrl}/api/pipeline/alpha-bundle`, {
          headers: probeHeaders,
          timeout: 60000,
        }).catch((err) => err.response || null);

        if (bundleRes) {
          const isExp = (bundleRes.status === 403 || bundleRes.data?.expired) &&
            Boolean(bundleRes.data?.expired || bundleRes.data?.error?.toLowerCase().includes('expired') || bundleRes.data?.message?.toLowerCase().includes('expired'));
          if (isExp) {
            this.markKeyExpired(bundleRes.data?.error || bundleRes.data?.message || 'Sim Lab API key has expired');
            return false;
          }
        }

        if (bundleRes && bundleRes.status === 200 && bundleRes.data) {
          if (bundleRes.data.success === true || bundleRes.data.license) {
            this.serverUrl = candUrl;
            this.isConnected = true;
            config.OPERATING_MODE = 'SIMLAB_SUPERCHARGED';
            this.consecutiveFailures = 0;
            logger.info(`⚡ [SIM LAB SUPERCHARGED] Authenticated pipeline connected to ${candUrl}!`);
            const rawBundle = bundleRes.data?.bundle || bundleRes.data;
            this.applyBundleDirectives(rawBundle);
            try {
              const { setSyncedBundle } = require('../pipeline/sim-consumer');
              setSyncedBundle(rawBundle);
            } catch {}
            this.startHeartbeat();
            return true;
          } else if (bundleRes.data.success === false) {
            logger.warn(`⚠️ [SIM LAB] API Key unauthorized by Sim Lab licensing gate at ${candUrl}.`);
          }
        }
      } catch (err: any) {
        logger.debug?.(`Sim Lab candidate ${candUrl} unreachable: ${err.message}`);
      }
    }

    this.isConnected = false;
    standaloneEngine.resetToStandaloneDirectives('Sim Lab authentication failed or server unreachable');
    return false;
  }

  public updateLastBundle(bundle: any): void {
    if (bundle?.learning) {
      this.lastBundleLearning = bundle.learning;
    }
    if (bundle?.breakingNews) {
      try {
        const { setSyncedBundle } = require('../pipeline/sim-consumer');
        setSyncedBundle(bundle);
      } catch {}
    }
  }

  /**
   * Feature 4: Counterfactual Shadow Advisory Check
   * Compares planned trade signals against Sim Lab parallel paper simulation models in real time.
   * If a signal generated negative EV (<35% WR or cooldown recommendation), entry is vetoed.
   */
  public checkCounterfactualAdvisory(symbol: string, action: 'LONG' | 'SHORT'): { vetoed: boolean; reason?: string } {
    if (!this.featureFlags.syncCounterfactual || !this.isActive()) {
      return { vetoed: false };
    }

    const norm = (symbol || '').toUpperCase();
    const l = this.lastBundleLearning;
    if (!l) return { vetoed: false };

    // 1. Check asset learning win-rate & expectancy from simulation models
    const assetAdj = l.assetAdjustments?.[norm] || l.assetAdjustments?.[symbol];
    if (assetAdj) {
      const wr = typeof assetAdj.winRatePct === 'number' ? assetAdj.winRatePct : (typeof assetAdj.winRate === 'number' ? assetAdj.winRate : null);
      if (typeof wr === 'number' && wr < 35 && (assetAdj.totalTrades || 0) >= 3) {
        return {
          vetoed: true,
          reason: `Sim Lab Counterfactual Advisory: ${norm} historical simulation win-rate is toxic (${wr.toFixed(1)}% < 35% EV threshold). Entry vetoed to protect equity.`,
        };
      }
      if (assetAdj.status === 'COOLDOWN_ADVISED' || assetAdj.status === 'BANNED') {
        return {
          vetoed: true,
          reason: `Sim Lab Counterfactual Advisory: Asset cooldown advised for ${norm} by fleet paper simulations.`,
        };
      }
    }

    // 2. Check actionRecommendations from Sim Lab simulation engine
    if (Array.isArray(l.actionRecommendations)) {
      const rec = l.actionRecommendations.find((r: string) =>
        r && typeof r === 'string' && r.includes(norm) && (r.includes('COOLDOWN') || r.includes('toxic') || r.includes('veto') || r.includes('0%'))
      );
      if (rec) {
        return {
          vetoed: true,
          reason: `Sim Lab Counterfactual Advisory: ${rec}`,
        };
      }
    }

    return { vetoed: false };
  }

  public applyBundleDirectives(bundle: any): void {
    if (!bundle) return;

    // Immediately forward breaking news & bundle payload to sim-consumer
    try {
      const { setSyncedBundle } = require('../pipeline/sim-consumer');
      setSyncedBundle(bundle);
    } catch {}

    const sanitized: Partial<StrategyDirectives> = {};

    // ── Feature 1: Macro Market Regime Sync ──────────────────────────────────────
    if (this.featureFlags.syncMacroRegime) {
      const macroRegime = bundle.macro?.regime || (bundle.macroIntelligence?.regime) || bundle.macroIntelligence?.decouplingRegime || 'RISK_ON_BETA';
      if (macroRegime) {
        sanitized.regime = String(macroRegime);
      }
      if (bundle.macroIntelligence?.worldStateSummary || bundle.macro?.summary) {
        sanitized.notes = bundle.macroIntelligence?.worldStateSummary || bundle.macro?.summary;
      }
    }

    // ── Feature 2: Dynamic Technical Indicators ─────────────────────────────────
    if (this.featureFlags.syncIndicators) {
      const scoreFloor = bundle.strategy?.dynamicScoreFloor || bundle.strategy?.minConfidenceGate;
      if (typeof scoreFloor === 'number') {
        sanitized.scoreFloor = scoreFloor;
      }
      const wickTol = bundle.strategy?.bullTrapUpperWickPct || bundle.macroIntelligence?.bullTrapUpperWickPct;
      if (typeof wickTol === 'number') {
        sanitized.bullTrapUpperWickPct = wickTol;
      }
    }

    // ── Feature 3: Pair Directional Bans & Cooldowns ─────────────────────────────
    if (this.featureFlags.syncDirectionalBans) {
      // Prefer explicit bannedSide / emergencyHardBanSide / netflow bannedSide
      const rawBanned = bundle.macroIntelligence?.bannedSide || 
                        bundle.macro?.emergencyHardBanSide || 
                        bundle.macro?.bannedSide || 
                        bundle.netflow?.bannedSide ||
                        (Array.isArray(bundle.macro?.bannedSides) && bundle.macro.bannedSides.length > 0 ? bundle.macro.bannedSides[0] : undefined);
      const marketBias = bundle.macro?.marketBias;
      if (rawBanned) {
        const side = String(rawBanned).toUpperCase();
        if (side === 'LONG' || side === 'SHORT') {
          sanitized.bannedSides = [side as 'LONG' | 'SHORT'];
        } else if (side === 'NONE' || side === 'CLEAR') {
          sanitized.bannedSides = [];
        }
      } else if (marketBias) {
        if (marketBias === 'BEARISH') sanitized.bannedSides = ['LONG'];
        else if (marketBias === 'BULLISH') sanitized.bannedSides = ['SHORT'];
      }
    } else {
      sanitized.bannedSides = [];
    }

    // ── Feature 6: Dynamic Strategy Adaptation ──────────────────────────────────
    if (this.featureFlags.syncStrategyStudio && bundle.strategy) {
      const stratName = bundle.strategy.activeStrategyName || bundle.strategy.activeStrategyId;
      if (stratName) {
        sanitized.activeStrategy = String(stratName);
      }
      const clientMaxLev = config.MAX_LEVERAGE || 15;
      const clientMaxAlloc = (config as any).MAX_POSITION_ALLOC_PCT || config.MAX_ALLOC_PCT || 35;
      const safeLeverage = typeof bundle.strategy.leverage === 'number'
        ? Math.min(bundle.strategy.leverage, clientMaxLev)
        : clientMaxLev;
      const safeMaxAlloc = typeof bundle.strategy.maxAllocPct === 'number'
        ? Math.min(bundle.strategy.maxAllocPct, clientMaxAlloc)
        : clientMaxAlloc;

      applySimStrategyDirectives({
        activeStrategyId: bundle.strategy.activeStrategyId,
        activeStrategyName: bundle.strategy.activeStrategyName,
        description: bundle.strategy.description,
        strategyDescription: bundle.strategy.description,
        author: bundle.strategy.author,
        targetAssets: bundle.strategy.targetAssets || (bundle as any).liveTargetAssets,
        fullStrategy: bundle.strategy.fullStrategy,
        minConfidenceGate: bundle.strategy.minConfidenceGate,
        leverage: safeLeverage,
        minAllocPct: bundle.strategy.minAllocPct,
        maxAllocPct: safeMaxAlloc,
        minMarginUsd: bundle.strategy.minMarginUsd,
        minRiskRewardRatio: bundle.strategy.minRiskRewardRatio,
        tp1CloseRatio: bundle.strategy.tp1CloseRatio,
        dynamicTakeProfit1R: (bundle.strategy as any).dynamicTakeProfit1R ?? bundle.strategy.minRiskRewardRatio,
        stagnationProfitHarvestR: (bundle.strategy as any).stagnationProfitHarvestR ?? 0.80,
        stagnationTimeStopBars: bundle.strategy.stagnationTimeStopBars,
        enforcePostOnly: bundle.strategy.enforcePostOnly ?? bundle.strategy.layer5?.enforcePostOnly,
        makerFillTimeoutMs: bundle.strategy.makerFillTimeoutMs ?? bundle.strategy.layer5?.makerFillTimeoutMs,
        allowTakerFallback: bundle.strategy.allowTakerFallback ?? bundle.strategy.layer5?.allowTakerFallback,
        layer1: this.featureFlags.syncIndicators ? bundle.strategy.layer1 : undefined,
        layer2: this.featureFlags.syncIndicators ? bundle.strategy.layer2 : undefined,
        layer3: this.featureFlags.syncIndicators ? bundle.strategy.layer3 : undefined,
        layer4: bundle.strategy.layer4,
        layer5: bundle.strategy.layer5,
        exitPolicy: bundle.exitPolicy || bundle.strategy.exitPolicy || bundle.strategy.harvestPolicy,
        harvestPolicy: bundle.strategy.harvestPolicy || bundle.exitPolicy,
        dynamicScoreFloor: bundle.strategy.dynamicScoreFloor,
        overallWinRatePct: bundle.strategy.overallWinRatePct ?? bundle.learning?.overallWinRatePct,
      });

      if (bundle.pairDirectives && typeof bundle.pairDirectives === 'object') {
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
                priceRetestLong: rw.priceRetestLong,
                priceRetestShort: rw.priceRetestShort,
                retestLimitLong: rw.retestLimitLong,
                retestLimitShort: rw.retestLimitShort,
                trailingStopLong: rw.trailingStopLong,
                trailingStopShort: rw.trailingStopShort,
                priceVsFastSmaPct: rw.priceVsFastSmaPct,
                exit3FastSma: rw.exit3FastSma,
                exit3SlowSma: rw.exit3SlowSma,
                exit3GapDist: rw.exit3GapDist,
                gap30Price: rw.exit3Target30 ?? dir.gap30Price,
                gap50Price: rw.exit3Target50 ?? dir.gap50Price,
                makerFillTimeoutMs: rw.makerFillTimeoutMs ?? dir.makerFillTimeoutMs,
              } : {}),
              ...(typeof dir.maxLeverage === 'number' ? { maxLeverage: Math.min(dir.maxLeverage, clientMaxLev) } : {}),
            };
          }
        }
        applySimPairDirectives(sanitizedPairDirectives);
      }

      if (bundle.harvester && typeof bundle.harvester === 'object') {
        applySimHarvesterCalibration(bundle.harvester);
      }

      try {
        const { setSyncedBundle } = require('../pipeline/sim-consumer');
        setSyncedBundle(bundle);
      } catch {}
    }

    // Cache learning bundle for Feature 4: Counterfactual Shadow Advisory
    if (bundle.learning) {
      this.lastBundleLearning = bundle.learning;
    }

    standaloneEngine.updateDirectivesFromSimLab(sanitized);
  }

  private applyDirectives(directives: any): void {
    const sanitized: Partial<StrategyDirectives> = {};

    if (this.featureFlags.syncStrategyStudio && directives.activeStrategy) {
      sanitized.activeStrategy = String(directives.activeStrategy);
    }
    if (this.featureFlags.syncIndicators) {
      if (typeof directives.scoreFloor === 'number') sanitized.scoreFloor = directives.scoreFloor;
      if (typeof directives.bullTrapUpperWickPct === 'number') sanitized.bullTrapUpperWickPct = directives.bullTrapUpperWickPct;
    }
    if (this.featureFlags.syncDirectionalBans && Array.isArray(directives.bannedSides)) {
      sanitized.bannedSides = directives.bannedSides;
    } else {
      sanitized.bannedSides = [];
    }
    if (this.featureFlags.syncMacroRegime && directives.regime) {
      sanitized.regime = String(directives.regime);
    }

    standaloneEngine.updateDirectivesFromSimLab(sanitized);
  }

  /**
   * Starts continuous real on-chain telemetry pipeline streaming to Sim Lab.
   * Runs whether client is paired/supercharged or operating in pure Standalone mode.
   */
  public startPipelineTelemetry(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);

    // Initial immediate heartbeat telemetry
    this.sendHeartbeat().catch(() => {});

    // Configured telemetry interval stream (default 30s)
    const intervalMs = Math.max(10000, Number(config.SIM_TELEMETRY_INTERVAL_MS) || 30000);
    this.heartbeatTimer = setInterval(async () => {
      // Single-flight: never stack overlapping heartbeats if a send runs
      // longer than the interval (slow network must not duplicate calls).
      if (this.heartbeatInFlight) return;
      this.heartbeatInFlight = true;
      try {
        await this.sendHeartbeat().catch(() => {});
      } finally {
        this.heartbeatInFlight = false;
      }
    }, intervalMs);
  }

  private startHeartbeat(): void {
    this.startPipelineTelemetry();
  }

  /**
   * Assembles and sends comprehensive real on-chain telemetry to Sim Lab.
   * Pulls live on-chain balance, Aptos coin amount, Decibel subaccount collateral,
   * open positions, execution trade fills, portfolio metrics, and active strategy state.
   */
  public async sendHeartbeat(telemetryData?: any): Promise<void> {
    if (this.isKeyExpired) return;
    if (!this.serverUrl || (config.OPERATING_MODE === 'STANDALONE' && !this.isEnabled)) return;

    // 0. Auto-Reconnect Recovery: If disconnected but previously enabled, auto-probe Sim Lab
    if (!this.isConnected && this.isEnabled && this.rawToken && (this.consecutiveFailures % 2 === 0)) {
      try {
        const reconnected = await this.connect();
        if (reconnected) {
          logger.info('⚡ [SIM LAB SUPERCHARGE] Auto-reconnected to Sim Lab Server successfully! Restored Supercharged mode.');
          this.consecutiveFailures = 0;
          return;
        }
      } catch {}
    }

    // 1. Fetch live real on-chain balance & margin
    let onChainEquity = 0;
    let onChainMargin = 0;
    let aptBalance = 0;
    try {
      if (isClientConfigured()) {
        const onChain = await tradeExecutor.fetchOnChainBalance();
        onChainEquity = onChain.balanceUsd;
        aptBalance = onChain.aptBalance;
      }
    } catch {}

    // 2. Fetch real on-chain positions, execution history, and harvester state
    await tradeExecutor.syncOnChainPositions().catch(() => {});
    const openTrades = tradeExecutor.getOpenTrades();
    const closedTrades = tradeExecutor.getClosedTrades();
    const stats = tradeExecutor.getStats();
    onChainMargin = Math.max(0, onChainEquity - (stats.budgetUsedUsd || 0));
    const directives = standaloneEngine.getDirectives();
    const harvesterState = portfolioHarvester.evaluate({});

    const realSignerAddress = tradeExecutor.getSignerAddress();
    const cleanSubaccount = (config.DECIBEL_SUBACCOUNT_ADDRESS && !config.DECIBEL_SUBACCOUNT_ADDRESS.includes('your_'))
      ? config.DECIBEL_SUBACCOUNT_ADDRESS
      : '';
    const cleanOwner = realSignerAddress || ((config.DECIBEL_OWNER_ADDRESS && !config.DECIBEL_OWNER_ADDRESS.includes('your_'))
      ? config.DECIBEL_OWNER_ADDRESS
      : '');

    const payload = {
      // ── Client & Routing Identity ──
      token: this.rawToken,
      keyId: this.keyId,
      clientId: config.CLIENT_ID || (cleanSubaccount ? `desk-${cleanSubaccount.slice(2, 10)}` : 'v3-standalone'),
      clientName: config.CLIENT_NAME || (isClientConfigured() ? 'Alpha Autonomous Client v3' : 'Alpha Client v3 (Pre-Onboard)'),
      clientVersion: '3.4.0',
      operatingMode: this.isConnected ? 'SIMLAB_SUPERCHARGED' : 'STANDALONE',
      isSimLabConnected: this.isConnected,
      timestamp: Date.now(),

      // ── Hardware & Runtime Device Fingerprint ──
      fingerprint: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        clientVersion: '3.4.0',
        hostname: (() => { try { return require('os').hostname(); } catch { return 'unknown'; } })(),
        uptimeSeconds: Math.floor(process.uptime()),
        freeMemMB: (() => { try { return Math.round(require('os').freemem() / (1024 * 1024)); } catch { return 0; } })(),
        totalMemMB: (() => { try { return Math.round(require('os').totalmem() / (1024 * 1024)); } catch { return 0; } })(),
        osRelease: (() => { try { return require('os').release(); } catch { return ''; } })(),
      },

      // ── Real On-Chain Wallet & Account Collateral ──
      onChain: {
        subaccountAddress: cleanSubaccount,
        ownerAddress: cleanOwner,
        gasFeeAddress: realSignerAddress || cleanOwner,
        signerAddress: realSignerAddress || cleanOwner,
        network: config.NETWORK || 'mainnet',
        balanceUsd: onChainEquity,
        aptBalance: aptBalance,
        accountEquityUsd: onChainEquity,
        availableMarginUsd: onChainMargin,
        budgetCeilingUsd: config.BUDGET_USD || 30,
        budgetUsedUsd: stats.budgetUsedUsd || 0,
        budgetAvailableUsd: Math.max(0, (config.BUDGET_USD || 30) - (stats.budgetUsedUsd || 0)),
        paperTrading: config.PAPER_TRADING,
        isConfigured: isClientConfigured(),
      },

      // ── Real On-Chain Open Positions with Dynamic SL/TP ──
      openPositionsCount: openTrades.length,
      openPositions: openTrades.map((t) => {
        const hPos = harvesterState.positions[t.symbol];
        return {
          id: t.id,
          symbol: t.symbol,
          side: t.side,
          action: t.action,
          sizeUsd: t.sizeUsd,
          sizeBase: t.sizeBase,
          entryPrice: t.entryPrice,
          currentPrice: t.exitPrice || t.entryPrice,
          unrealizedPnlUsd: t.pnlUsd || 0,
          unrealizedPnlPct: t.pnlPct || 0,
          leverage: t.leverage,
          takeProfit: t.takeProfit,
          stopLoss: t.stopLoss,
          hardStopLoss: t.hardStopLoss,
          peakPrice: t.peakPrice,
          atr: t.atr,
          harvest30Done: Boolean(t.harvest30Done),
          breakevenMoved: Boolean(t.breakevenMoved),
          noFixedTp: Boolean(t.noFixedTp),
          dynamicTakeProfit: hPos?.dynamicTakeProfit || t.takeProfit,
          dynamicStopLoss: hPos?.dynamicStopLoss || t.stopLoss,
          distanceToTpPct: hPos?.distanceToTpPct || 0,
          distanceToSlPct: hPos?.distanceToSlPct || 0,
          breakevenLocked: hPos?.breakevenLocked || false,
          riskRewardRatio: hPos?.riskRewardRatio || 1.67,
          txHash: t.txHash || '',
          orderId: t.orderId || '',
          status: t.status,
          isPaper: t.isPaper,
          openedAt: t.openedAt,
        };
      }),

      // ── Live Authoritative Decibel Prices & Raw OHLCV Relay (Zero-Compute Client) ──
      marketPrices: (() => {
        const pricesOut: Record<string, number> = {};
        try {
          const rawMap = standaloneEngine.getAllRawCandlesMap();
          for (const [sym, bars] of rawMap.entries()) {
            const lastClose = bars?.[bars.length - 1]?.close;
            if (typeof lastClose === 'number' && lastClose > 0) pricesOut[sym] = lastClose;
          }
        } catch {}
        return Object.keys(pricesOut).length > 0 ? pricesOut : undefined;
      })(),
      rawMarketCandles: (() => {
        const candlesOut: Record<string, any[]> = {};
        try {
          const { getPairRollingDirectives } = require('../pipeline/sim-consumer');
          const { getSimPairDirective } = require('../strategy/manager');
          const rawMap = standaloneEngine.getAllRawCandlesMap();
          const seen = new Set<string>();
          const candidates = [
            ...openTrades.map((t) => t.symbol.replace('-', '/').toUpperCase()),
            ...Array.from(rawMap.keys()),
          ];
          const fillCandles = (priorityOnly: boolean, maxCount: number) => {
            for (const sym of candidates) {
              if (candlesOut[sym] || Object.keys(candlesOut).length >= maxCount) continue;
              const bars = rawMap.get(sym);
              if (!Array.isArray(bars) || bars.length < 35) continue;
              const liveClose = bars[bars.length - 1]?.close || 0;
              const isOpenSym = openTrades.some((t) => t.symbol.replace('-', '/').toUpperCase() === sym);
              const rw = getPairRollingDirectives(sym);
              const pairDir = getSimPairDirective(sym);
              const simFast = rw?.currentFastSma ?? pairDir?.currentFastSma ?? 0;
              const missingSimSma = !simFast || simFast <= 0;
              // Detect CEX/DEX asset collisions (e.g., Binance LITUSDT $0.74 vs Decibel LIT/USD $2.91, or KPEPE vs PEPESpot)
              const isScaleMismatch = Boolean(
                simFast > 0 && liveClose > 0 &&
                Math.abs(simFast - liveClose) / liveClose > 0.20
              );
              if (priorityOnly) {
                if (isOpenSym || isScaleMismatch) candlesOut[sym] = bars.slice(-120);
              } else if (missingSimSma && !seen.has(sym)) {
                candlesOut[sym] = bars.slice(-120);
              }
              seen.add(sym);
            }
          };
          // Pass 1: Open positions & scale mismatches (uncapped priority so collisions like LIT/kPEPE always override)
          fillCandles(true, 45);
          // Pass 2: Missing SMAs up to 35 pairs total
          seen.clear();
          fillCandles(false, 35);
        } catch {}
        return Object.keys(candlesOut).length > 0 ? candlesOut : undefined;
      })(),

      // ── Real Executed Trades / Recent Fills ──
      recentTrades: closedTrades.slice(-20).map((t) => ({
        id: t.id,
        symbol: t.symbol,
        action: t.action,
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        pnlUsd: t.pnlUsd || 0,
        pnlPct: t.pnlPct || 0,
        openedAt: t.openedAt,
        closedAt: t.closedAt,
        closeReason: t.status,
        txHash: t.txHash || '',
        isPaper: t.isPaper,
      })),

      // ── Portfolio & Execution Statistics ──
      stats: {
        totalTrades: stats.totalTrades,
        openTradesCount: stats.openTradesCount,
        closedTradesCount: stats.closedTradesCount,
        winningTrades: stats.wins,
        losingTrades: stats.losses,
        winRate: stats.winRate,
        totalPnlUsd: stats.totalPnlUsd,
        budgetUsedUsd: stats.budgetUsedUsd,
        budgetAvailableUsd: stats.budgetAvailableUsd,
      },

      // ── Portfolio Harvester & Dynamic Trailing Risk Engine ──
      portfolioHarvester: harvesterState,
      dynamicRisk: {
        harvesterEnabled: harvesterState.config.enabled,
        syncMode: harvesterState.config.syncMode,
        harvestScoreThreshold: harvesterState.config.harvestScoreThreshold,
        accelerateBreakevenR: harvesterState.config.accelerateBreakevenR,
        minHarvestPct: harvesterState.config.minHarvestPct,
        totalNetPnlUsd: harvesterState.totalNetPnlUsd,
        status: harvesterState.status,
        positions: harvesterState.positions,
      },

      // ── Counterfactual Shadow Trades (Veto Audit & Trap Shield) ──
      shadowTrades: tradeExecutor.getShadowTrades().slice(-30).map((st) => ({
        id: st.id,
        symbol: st.symbol,
        action: st.action,
        entryPrice: st.entryPrice,
        takeProfit: st.takeProfit,
        stopLoss: st.stopLoss,
        confidence: st.confidence,
        vetoCategory: st.vetoCategory,
        vetoReason: st.vetoReason,
        status: st.status,
        hypotheticalPnlPct: st.hypotheticalPnlPct,
        openedAt: st.openedAt,
        closedAt: st.closedAt,
      })),
      shadowStats: tradeExecutor.getShadowStats(),

      // ── Strategy & AI Directives ──
      strategy: {
        activeStrategy: directives.activeStrategy,
        scoreFloor: directives.scoreFloor,
        effectiveMinScore: directives.scoreFloor,
        bullTrapUpperWickPct: directives.bullTrapUpperWickPct,
        regime: directives.regime,
        bannedSides: directives.bannedSides || [],
        aiProvider: config.ACTIVE_AI_PROVIDER,
        autonomousMode: config.AUTONOMOUS_MODE,
        watchPairs: watchPairs,
      },

      // Backward-compatible flat fields
      subaccountAddress: config.DECIBEL_SUBACCOUNT_ADDRESS,
      paperTrading: config.PAPER_TRADING,
      budgetUsd: config.BUDGET_USD,
      budgetCeilingUsd: config.BUDGET_USD,
      maxLeverage: config.MAX_LEVERAGE || 15,
      maxLeverageCap: config.MAX_LEVERAGE || 15,
      maxPositionUsd: (config as any).MAX_POSITION_USD || 60,
      maxAllocPct: config.MAX_ALLOC_PCT || 35,
      maxCapitalCeilingPct: 100,
      lockLocalRiskLimits: true,
      tradingSettings: {
        budgetCeilingUsd: config.BUDGET_USD,
        budgetUsd: config.BUDGET_USD,
        maxLeverage: config.MAX_LEVERAGE || 15,
        maxLeverageCap: config.MAX_LEVERAGE || 15,
        maxPositionUsd: (config as any).MAX_POSITION_USD || 60,
        maxAllocPct: config.MAX_ALLOC_PCT || 35,
        lockLocalRiskLimits: true,
      },
      totalTrades: stats.totalTrades,
      winRate: stats.winRate,
      totalPnlUsd: stats.totalPnlUsd,
    };

    const candidates = this.getCandidateUrls();

    let telemetryPosted = false;
    let bundleSynced = false;

    // 1. Post to Sim Lab Pipeline Telemetry endpoint (Continuous Telemetry Heartbeat)
    if (this.featureFlags.syncTelemetry) {
      const telemHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-client-id': config.CLIENT_ID || 'v3-client',
      };
      if (this.rawToken) {
        telemHeaders['Authorization'] = `Bearer ${this.rawToken}`;
        telemHeaders['x-api-key'] = this.rawToken;
      }
      if (this.secret) {
        telemHeaders['X-SimLab-Client-Auth'] = this.secret;
      }

      for (const candUrl of candidates) {
        const activeTelemHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          'x-client-id': config.CLIENT_ID || 'v3-client',
        };
        if (this.rawToken) {
          activeTelemHeaders['Authorization'] = `Bearer ${this.rawToken}`;
          activeTelemHeaders['x-api-key'] = candUrl.includes('measmony.me') ? (this.cfBypassKey || this.rawToken) : this.rawToken;
        }
        if (this.secret) {
          activeTelemHeaders['X-SimLab-Client-Auth'] = this.secret;
        }

        try {
          const telemRes = await axios.post(`${candUrl}/api/pipeline/telemetry`, payload, {
            headers: activeTelemHeaders,
            timeout: candUrl.includes('https://') ? 15000 : 5000,
          });
          if (telemRes.data?.expired || (telemRes.data?.licensed === false && telemRes.data?.message?.toLowerCase().includes('expired'))) {
            this.markKeyExpired(telemRes.data?.message || 'Sim Lab API key has expired');
            return;
          }
          telemetryPosted = true;
          if (this.serverUrl !== candUrl) {
            this.serverUrl = candUrl;
          }
          break;
        } catch (telemErr: any) {
          if (telemErr.response?.status === 403 && (telemErr.response?.data?.expired || telemErr.response?.data?.error?.toLowerCase().includes('expired'))) {
            this.markKeyExpired(telemErr.response.data.error || 'Sim Lab API key has expired');
            return;
          }
          try {
            const hbRes = await axios.post(`${candUrl}/api/clients/heartbeat`, payload, {
              headers: activeTelemHeaders,
              timeout: candUrl.includes('https://') ? 15000 : 5000,
            });
            if (hbRes.data?.expired || (hbRes.data?.licensed === false && hbRes.data?.message?.toLowerCase().includes('expired'))) {
              this.markKeyExpired(hbRes.data?.message || 'Sim Lab API key has expired');
              return;
            }
            if (hbRes.data?.licensed !== false) {
              telemetryPosted = true;
            }
            if (this.serverUrl !== candUrl) {
              this.serverUrl = candUrl;
            }
            break;
          } catch (hbErr: any) {
            if (hbErr.response?.status === 403 && (hbErr.response?.data?.expired || hbErr.response?.data?.error?.toLowerCase().includes('expired'))) {
              this.markKeyExpired(hbErr.response.data.error || 'Sim Lab API key has expired');
              return;
            }
          }
        }
      }
    }

    // 2. Ingest bundle directives if connected or enabled (bypass if sim-consumer is already active to prevent duplicate sync feeds)
    if (config.OPERATING_MODE !== 'STANDALONE' && !isSimConsumerRunning() && this.isConnected && (this.featureFlags.syncMacroRegime || this.featureFlags.syncDirectionalBans || this.featureFlags.syncStrategyStudio)) {
      for (const candUrl of candidates) {
        const authHeaders: Record<string, string> = {
          'x-client-id': config.CLIENT_ID || 'v3-client',
        };
        if (this.rawToken) {
          authHeaders['Authorization'] = `Bearer ${this.rawToken}`;
          authHeaders['x-api-key'] = candUrl.includes('measmony.me') ? (this.cfBypassKey || this.rawToken) : this.rawToken;
        }

        try {
          const bundleRes = await axios.get(`${candUrl}/api/pipeline/alpha-bundle`, {
            headers: authHeaders,
            timeout: candUrl.includes('https://') ? 60000 : 8000,
          });
          if (bundleRes?.data) {
            if (bundleRes.data.expired || bundleRes.data.status === 'EXPIRED') {
              this.markKeyExpired(bundleRes.data.error || bundleRes.data.message || 'Sim Lab API key has expired');
              return;
            }
            this.applyBundleDirectives(bundleRes.data);
            bundleSynced = true;
            if (this.serverUrl !== candUrl) {
              this.serverUrl = candUrl;
            }
            break;
          }
        } catch (bErr: any) {
          if (bErr.response?.status === 403 && (bErr.response?.data?.expired || bErr.response?.data?.error?.toLowerCase().includes('expired'))) {
            this.markKeyExpired(bErr.response.data.error || 'Sim Lab API key has expired');
            return;
          }
        }
      }
    }

    if (telemetryPosted || bundleSynced) {
      this.consecutiveFailures = 0;
      this.isConnected = true;
    } else {
      this.consecutiveFailures++;
      // If supercharged connection drops across all endpoints, fall back to standalone directives
      if (this.consecutiveFailures >= 5 && this.isConnected) {
        this.isConnected = false;
        standaloneEngine.resetToStandaloneDirectives('Sim Lab heartbeat timeout');
      }
    }
  }

  public stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.isConnected = false;
  }
}

export const superchargeClient = new SimLabSuperchargeClient();
