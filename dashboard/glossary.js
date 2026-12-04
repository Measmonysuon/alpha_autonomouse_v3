(function () {
  if (window.__ALPHA_GLOSSARY_LOADED__) return;
  window.__ALPHA_GLOSSARY_LOADED__ = true;

  const TERMS = [
    // Order Book, LOB & Quantum Microstructure
    { cat: 'Order Book & LOB', term: 'LOB (Limit Order Book)', plain: 'The live list of waiting buy orders (bids) and sell orders (asks) at every price level.', why: 'Shows where real buyers and sellers are stacked so you do not trade blindly into a wall.' },
    { cat: 'Order Book & LOB', term: 'Quantum Microstructure', plain: 'High-speed check of whether resting bids/asks in the order book are real or disappearing right before price hits them.', why: 'Detects fake liquidity ("Hoax Collapse") and cancels entries before a sudden flash drop.' },
    { cat: 'Order Book & LOB', term: 'Hoax Collapse', plain: 'When big resting buy or sell walls suddenly vanish as price approaches, exposing a fake support/resistance level.', why: 'Stops the bot from buying a fake wall right before sellers dump through it.' },
    { cat: 'Order Book & LOB', term: 'VPIN (Order Flow Toxicity)', plain: 'Shark / whale detector measuring whether informed traders are aggressively sweeping one side of the book.', why: 'High VPIN (>= 0.35) warns of an imminent institutional dump or squeeze, blocking unsafe entries.' },
    { cat: 'Order Book & LOB', term: "Kyle's \u03bb (Lambda)", plain: 'Measures how much price moves for each dollar traded — "High Elasticity" means the book is thin.', why: 'Warns when thin liquidity can cause sharp wicks and heavy slippage.' },
    { cat: 'Order Book & LOB', term: 'Shannon Entropy', plain: 'Chaos vs. clean-signal meter measuring how random recent price moves are.', why: 'High entropy means noisy coin-flip chop; lower entropy means cleaner structure.' },
    { cat: 'Order Book & LOB', term: 'Spoof Walls & L2 Imbalance', plain: 'Compares resting buy depth vs. sell depth; spoof walls are fake oversized orders placed to trick retail.', why: 'Prevents chasing false breakouts caused by fake order-book walls.' },
    { cat: 'Order Book & LOB', term: 'CVD (Cumulative Volume Delta)', plain: 'Running total of aggressive market buys minus aggressive market sells.', why: 'Reveals hidden buying/selling — e.g. price falling while CVD rises signals whale absorption.' },
    { cat: 'Order Book & LOB', term: 'Taker Buy Ratio', plain: 'Percentage of aggressive market orders hitting the ask (buyers) vs. hitting the bid (sellers).', why: 'Confirms whether real buyers or sellers are actually stepping up.' },
    { cat: 'Order Book & LOB', term: 'Absorption / Distribution', plain: 'Absorption = whales quietly buying panic sells; Distribution = whales quietly selling into retail hype.', why: 'Blocks shorting into whale buying (Bear Trap) and longing into whale selling (Bull Trap).' },

    // Time vs Volume & Volume Profile
    { cat: 'Time & Volume', term: 'Dollar / Vol Slices (Time vs. Volume)', plain: 'Checks that enough real dollar volume actually traded in recent time windows before trusting a candle.', why: 'Filters out dead, illiquid hours where tiny trades can fake a chart pattern.' },
    { cat: 'Time & Volume', term: 'Volume Profile', plain: 'Map of how much volume traded at each price level instead of over time.', why: 'Finds true high-traffic battlegrounds that act like magnets and walls.' },
    { cat: 'Time & Volume', term: 'POC & d-POC (Point of Control)', plain: 'The single price with the highest traded volume (d-POC = developing POC for the current session).', why: 'Price often gravitates back to POC or bounces strongly off it.' },
    { cat: 'Time & Volume', term: 'vPOC (Virgin Point of Control)', plain: 'An older high-volume price level that price has not revisited yet.', why: 'Acts as a strong magnet / take-profit target.' },
    { cat: 'Time & Volume', term: 'VAH / VAL (Value Area High & Low)', plain: 'Top and bottom of the zone where ~70% of recent volume traded.', why: 'Shows whether price is cheap (near VAL), fair, or stretched (above VAH).' },
    { cat: 'Time & Volume', term: 'LVN (Low Volume Node)', plain: 'A thin-volume price pocket where price previously zipped through fast.', why: 'Price tends to move rapidly through LVNs with very little friction.' },
    { cat: 'Time & Volume', term: 'RVOL (Relative Volume)', plain: 'Current volume compared to normal average (e.g. 3.3x = 3.3x busier than usual).', why: 'Separates real institutional breakouts from sleepy low-volume fakeouts.' },

    // SMC & Price Action
    { cat: 'SMC & Patterns', term: 'Turtle Soup', plain: 'Classic fakeout reversal where price pokes past a recent high/low to hunt stops, then snaps back.', why: 'Catches trapped breakout traders instead of becoming one.' },
    { cat: 'SMC & Patterns', term: 'Liquidity Sweep (BSL / SSL)', plain: 'BSL = Buy-Side Liquidity above highs; SSL = Sell-Side Liquidity below lows.', why: 'Explains why price spikes just enough to trigger retail stops before reversing.' },
    { cat: 'SMC & Patterns', term: 'EQH / EQL (Equal Highs / Lows)', plain: 'Double tops or double bottoms where retail stop-losses pile up.', why: 'Marks obvious stop-hunt targets before a real move.' },
    { cat: 'SMC & Patterns', term: 'FVG (Fair Value Gap)', plain: 'A 3-candle price imbalance zone left behind by a fast impulsive move.', why: 'Price frequently pulls back to retest an FVG before continuing.' },
    { cat: 'SMC & Patterns', term: 'BOS / CHoCH', plain: 'BOS = Break of Structure (trend continuing); CHoCH = Change of Character (first sign of reversal).', why: 'Confirms whether trend momentum is continuing or shifting.' },
    { cat: 'SMC & Patterns', term: 'NR7 / Inside Bar / Consolidation Box', plain: 'Tightest price range of the last 7 bars / coiling sideways box.', why: 'Tight compression often precedes an explosive volatility expansion.' },

    // Whale, Macro & Derivatives
    { cat: 'Whale & Macro', term: 'ELR (Estimated Leverage Ratio)', plain: 'Open Interest divided by exchange coin reserves — measures how heavily leveraged the crowd is.', why: 'High ELR warns of sudden liquidation flush risk.' },
    { cat: 'Whale & Macro', term: 'Coinbase Premium', plain: 'Price gap between Coinbase (US institutions) and offshore exchanges. Negative = institutional selling.', why: 'Helps avoid buying into sustained US spot distribution.' },
    { cat: 'Whale & Macro', term: 'Whale Custody Drain', plain: 'Net coins flowing out of or into major custody/exchange wallets.', why: 'Heavy sudden outflow or simultaneous panic triggers fleet-wide capital protection.' },
    { cat: 'Whale & Macro', term: 'OI (Open Interest)', plain: 'Total active open futures contracts.', why: 'Rising OI + rising price confirms fresh money entering; falling OI means positions closing.' },
    { cat: 'Whale & Macro', term: 'Funding Rate & L/S Ratio', plain: 'Periodic fee between longs/shorts and ratio of retail accounts long vs. short.', why: 'Extreme crowded positioning warns of a short squeeze or long squeeze.' },
    { cat: 'Whale & Macro', term: 'Lead-Lag Alpha', plain: 'Tracks whether BTC is leading a sharp move that altcoins have not priced in yet.', why: 'Prevents trading altcoins against an active BTC impulse.' },

    // Quant Governance, AI & Execution
    { cat: 'Quant, AI & Execution', term: 'WFE (Walk-Forward Efficiency)', plain: 'Compares how a strategy performs on new unseen live data vs. past training data (< 0.50 = failing).', why: 'Automatically quarantines overfitting pairs (RISK BLOCKED (WFE)) before they lose money.' },
    { cat: 'Quant, AI & Execution', term: 'Robust Island', plain: 'Parameter zone where a strategy works across neighboring settings, not just one lucky backtest number.', why: 'Reduces curve-fitting and fragile setups.' },
    { cat: 'Quant, AI & Execution', term: 'Entry #1 / Retest #4-#8 / Exit #3', plain: 'Entry #1 = trend SMA; Retest = pullback limit entry scaled by ATR (#8_ATR_0.45x); Exit #3 = slower exit SMA.', why: 'Avoids chasing candles and avoids getting shaken out by small wicks.' },
    { cat: 'Quant, AI & Execution', term: 'ADX & Efficiency Ratio (ER)', plain: 'ADX = trend strength (not direction); ER = straightness of the move vs. zig-zag noise.', why: 'Suppresses SMA trend-chasing during sideways chop (ADX < dynamic gate).' },
    { cat: 'Quant, AI & Execution', term: 'L0 Kronos & 15-Bar Cone', plain: 'Forecasting model projecting likely 15-bar price range (upper/lower probability cone) and knife risk.', why: 'Flags asymmetric downside or melt-up risk before entry.' },
    { cat: 'Quant, AI & Execution', term: 'Dual Arbiter & Net EV', plain: 'Checks Expected Value (>= 1.40x) after fees/slippage before approving a setup.', why: 'Skips low-reward trades where fees eat the edge.' },
    { cat: 'Quant, AI & Execution', term: 'Amber Band & Harvester', plain: 'Dynamic profit-locking engine (Partial-First scaling + trailing stop-loss).', why: 'Banks partial gains into strength and protects open runners.' },
    { cat: 'Quant, AI & Execution', term: 'Shadow Audit & Counterfactual', plain: 'Simulated tracking of every blocked/rejected trade to verify whether the AI/Risk veto saved money.', why: 'Continuously proves and improves the risk firewall without risking live capital.' },
    { cat: 'Quant, AI & Execution', term: 'Post-Only Maker vs. IOC', plain: 'Post-Only Maker = resting limit order (0% / rebate fee); IOC = immediate market order for fast impulses.', why: 'Minimizes fees and slippage on standard pullback entries.' }
  ];

  window.__ALPHA_GLOSSARY_TERMS__ = TERMS;

  function initDrawer() {
    if (document.getElementById('alpha-glossary-fab')) return;

    const style = document.createElement('style');
    style.textContent = `
      #alpha-glossary-fab {
        position: fixed; right: 24px; bottom: 24px; z-index: 9998;
        background: linear-gradient(135deg, #0f172a, #1e293b);
        color: #38bdf8; border: 1px solid rgba(56,189,248,0.45);
        border-radius: 999px; padding: 9px 15px; font-size: 12px; font-weight: 800;
        cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,0.45);
        display: flex; align-items: center; gap: 6px; font-family: inherit;
      }
      #alpha-glossary-fab:hover { background: #1e293b; border-color: #38bdf8; }
      #alpha-glossary-overlay {
        position: fixed; inset: 0; z-index: 9999; background: rgba(2,6,23,0.72);
        backdrop-filter: blur(4px); display: none; justify-content: flex-end;
      }
      #alpha-glossary-overlay.open { display: flex; }
      #alpha-glossary-drawer {
        width: min(500px, 96vw); height: 100%; background: #0b1220;
        border-left: 1px solid rgba(148,163,184,0.2); display: flex; flex-direction: column;
        color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
      }
      .ag-head { padding: 16px 18px; border-bottom: 1px solid rgba(148,163,184,0.16); display: flex; justify-content: space-between; align-items: center; }
      .ag-controls { padding: 12px 18px; border-bottom: 1px solid rgba(148,163,184,0.12); display: flex; flex-direction: column; gap: 10px; }
      .ag-search { width: 100%; padding: 9px 12px; border-radius: 8px; background: #060a12; border: 1px solid rgba(148,163,184,0.25); color: #fff; font-size: 13px; outline: none; }
      .ag-search:focus { border-color: #38bdf8; }
      .ag-cats { display: flex; gap: 6px; flex-wrap: wrap; }
      .ag-cat { padding: 4px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; border: 1px solid rgba(148,163,184,0.2); background: transparent; color: #94a3b8; cursor: pointer; }
      .ag-cat.active { background: rgba(56,189,248,0.16); color: #38bdf8; border-color: rgba(56,189,248,0.5); }
      .ag-list { flex: 1; overflow-y: auto; padding: 14px 18px; display: flex; flex-direction: column; gap: 10px; }
      .ag-item { background: #10192b; border: 1px solid rgba(148,163,184,0.15); border-radius: 10px; padding: 12px 14px; }
      .ag-term { font-weight: 800; font-size: 13.5px; color: #fff; display: flex; justify-content: space-between; gap: 8px; align-items: center; }
      .ag-tag { font-size: 10px; font-weight: 700; color: #38bdf8; background: rgba(56,189,248,0.12); padding: 2px 7px; border-radius: 999px; white-space: nowrap; }
      .ag-plain { font-size: 12.5px; color: #cbd5e1; margin-top: 5px; line-height: 1.45; }
      .ag-why { font-size: 11.5px; color: #34d399; margin-top: 6px; line-height: 1.4; }
    `;
    document.head.appendChild(style);

    const fab = document.createElement('button');
    fab.id = 'alpha-glossary-fab';
    if (document.querySelector('.copilot-fab')) {
      fab.style.right = '190px';
    }
    fab.innerHTML = '<span>📖</span><span>Glossary</span>';
    fab.title = 'Open Plain-English Trading Glossary';

    const overlay = document.createElement('div');
    overlay.id = 'alpha-glossary-overlay';
    overlay.innerHTML = `
      <div id="alpha-glossary-drawer" onclick="event.stopPropagation()">
        <div class="ag-head">
          <div>
            <div style="font-weight:800;font-size:15px;color:#fff;">📖 Trader's Glossary</div>
            <div style="font-size:11px;color:#94a3b8;">Plain-English guide to every Sim Lab &amp; Client V3 term</div>
          </div>
          <button id="ag-close" style="background:transparent;border:1px solid rgba(148,163,184,0.3);color:#cbd5e1;border-radius:7px;padding:4px 10px;cursor:pointer;font-weight:700;">✕</button>
        </div>
        <div class="ag-controls">
          <input id="ag-search" class="ag-search" type="text" placeholder="Search VPIN, Entropy, LOB, WFE, Kyle's, Turtle Soup..." />
          <div id="ag-cats" class="ag-cats"></div>
        </div>
        <div id="ag-list" class="ag-list"></div>
      </div>
    `;

    document.body.appendChild(fab);
    document.body.appendChild(overlay);

    let activeCat = 'All';
    const cats = ['All', ...Array.from(new Set(TERMS.map(t => t.cat)))];
    const catsEl = document.getElementById('ag-cats');
    const listEl = document.getElementById('ag-list');
    const searchEl = document.getElementById('ag-search');

    function renderCats() {
      catsEl.innerHTML = cats.map(c =>
        `<button class="ag-cat ${c === activeCat ? 'active' : ''}" data-cat="${c}">${c}</button>`
      ).join('');
      catsEl.querySelectorAll('.ag-cat').forEach(btn => {
        btn.onclick = () => { activeCat = btn.getAttribute('data-cat'); renderCats(); renderList(); };
      });
    }

    function renderList() {
      const q = (searchEl.value || '').trim().toLowerCase();
      const filtered = TERMS.filter(t => {
        if (activeCat !== 'All' && t.cat !== activeCat) return false;
        if (!q) return true;
        return (t.term + ' ' + t.plain + ' ' + t.why + ' ' + t.cat).toLowerCase().includes(q);
      });
      listEl.innerHTML = filtered.length ? filtered.map(t => `
        <div class="ag-item">
          <div class="ag-term"><span>${t.term}</span><span class="ag-tag">${t.cat}</span></div>
          <div class="ag-plain">${t.plain}</div>
          <div class="ag-why">🛡️ ${t.why}</div>
        </div>
      `).join('') : '<div style="color:#94a3b8;font-size:13px;padding:20px;text-align:center;">No matching terms found.</div>';
    }

    fab.onclick = () => { overlay.classList.add('open'); searchEl.focus(); };
    overlay.onclick = () => overlay.classList.remove('open');
    document.getElementById('ag-close').onclick = () => overlay.classList.remove('open');
    searchEl.oninput = renderList;

    renderCats();
    renderList();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDrawer);
  } else {
    initDrawer();
  }
})();
