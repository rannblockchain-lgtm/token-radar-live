// Token Radar, live edition. The page fetches DefiLlama's public protocol
// index (https://api.llama.fi/protocols — the only endpoint it contacts),
// filters to pre-token protocols above a $50M TVL floor, scores them in
// the browser, and renders the ranked board, a filterable table, and a
// per-protocol detail drawer with the model's own inputs and a farm plan.
// No wallet, no transactions, no tracking: every number is computed here
// from the fetched figures.
// The value model, stated in the page: implied = TVL x 0.30 x size x growth
// x maturity x breadth, where size is (TVL / $1B) ^ (0.80 - 1), so TVL is
// sublinear and a small fast grower can outrank a large stagnant protocol;
// growth clamps change_7d to [-50, +100] and falls count 1.2x against rises
// at 0.9x, with a 1.15x bonus at +20% and a 0.85x penalty at -20%; maturity
// is 0.40 + 0.65 x (1 - exp(-age/240)); breadth is 1 + 0.05 x min(chains - 1, 8).
// No protocol name is special-cased.
(function () {
  'use strict';

  var API_URL = 'https://api.llama.fi/protocols';
  var FLOOR_USD = 50000000;
  var MODEL = {
    base_multiple: 0.3, size_exponent: 0.8,
    growth_weight_up: 0.9, growth_weight_down: 1.2,
    growth_floor: -50, growth_cap: 100,
    growth_breakout_pct: 20, growth_breakout_mult: 1.15,
    growth_outflow_pct: -20, growth_outflow_mult: 0.85,
    maturity_floor: 0.4, maturity_range: 0.65, maturity_tau_days: 240,
    unknown_age_days: 180,
    breadth_per_chain: 0.05, breadth_max_extra_chains: 8
  };
  // Wrapped/staked/bridged/exchange products: not launches.
  var EXCLUDED_CATEGORIES = {
    'Bridge': true, 'Canonical Bridge': true, 'Liquid Staking': true,
    'Liquid Restaking': true, 'Restaked BTC': true, 'CEX': true
  };
  var VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
  var WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
  var EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;
  var DAY_MS = 86400000;

  var app = document.getElementById('board');
  var DATA = null;
  var state = { q: '', category: 'all', chain: 'all', tab: 'pre-token', sort: 'implied', dir: -1, selected: null };

  var usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function finite(v, fb) { return typeof v === 'number' && isFinite(v) ? v : fb; }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  // --- Live data: normalize, filter, score (same rules as the model) ---
  function normalize(p) {
    var symbol = typeof p.symbol === 'string' && p.symbol !== '-' && p.symbol !== '' ? p.symbol : null;
    return {
      slug: p.slug || '',
      name: p.name || p.slug || 'unknown',
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter(function (c) { return typeof c === 'string'; }) : [],
      tvl_usd: finite(p.tvl, 0),
      change_7d: typeof p.change_7d === 'number' && isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap === 'number' && isFinite(p.mcap) ? p.mcap : null,
      gecko_id: typeof p.gecko_id === 'string' && p.gecko_id !== '' ? p.gecko_id : null,
      symbol: symbol,
      listed_at_ms: typeof p.listedAt === 'number' && p.listedAt > 0 ? p.listedAt * 1000 : null
    };
  }
  function isPreToken(p) {
    return p.symbol === null && p.mcap_usd === null && p.gecko_id === null;
  }
  function isRankable(p) {
    return isPreToken(p)
      && !EXCLUDED_CATEGORIES[p.category || '']
      && !VERSIONED.test(p.name)
      && !WRAPPED_WORD.test(p.name)
      && !EXCHANGE_PREFIX.test(p.name);
  }
  function ageDays(p, nowMs) {
    if (p.listed_at_ms === null) return null;
    return Math.max(0, Math.floor((nowMs - p.listed_at_ms) / DAY_MS));
  }
  // The model in one function: the same arithmetic scores every row and
  // recomputes it in the detail view, so the board and the worked line
  // cannot disagree.
  function impliedOf(row, model) {
    var growth = Math.min(model.growth_cap, Math.max(model.growth_floor, row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d));
    var growthMult = growth >= 0 ? 1 + (growth / 100) * model.growth_weight_up : 1 + (growth / 100) * model.growth_weight_down;
    if (growth >= model.growth_breakout_pct) growthMult *= model.growth_breakout_mult;
    if (growth <= model.growth_outflow_pct) growthMult *= model.growth_outflow_mult;
    var age = row.age_days === null || row.age_days === undefined ? model.unknown_age_days : row.age_days;
    var maturity = model.maturity_floor + model.maturity_range * (1 - Math.exp(-Math.max(age, 0) / model.maturity_tau_days));
    var breadth = 1 + model.breadth_per_chain * Math.min(Math.max((row.chains || []).length - 1, 0), model.breadth_max_extra_chains);
    var size = Math.pow(Math.max(row.tvl_usd, 1) / 1e9, model.size_exponent - 1);
    return Math.max(1, Math.round(row.tvl_usd * model.base_multiple * size * growthMult * maturity * breadth));
  }
  // The same four multipliers at full precision, for the detail view's
  // worked line: the reader sees the actual multiplication that produces
  // the row's implied value, not just the four numbers in a list.
  function workedFactors(row, model) {
    var growth = Math.min(model.growth_cap, Math.max(model.growth_floor, row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d));
    var growthMult = growth >= 0 ? 1 + (growth / 100) * model.growth_weight_up : 1 + (growth / 100) * model.growth_weight_down;
    if (growth >= model.growth_breakout_pct) growthMult *= model.growth_breakout_mult;
    if (growth <= model.growth_outflow_pct) growthMult *= model.growth_outflow_mult;
    var age = row.age_days === null || row.age_days === undefined ? model.unknown_age_days : row.age_days;
    var maturity = model.maturity_floor + model.maturity_range * (1 - Math.exp(-Math.max(age, 0) / model.maturity_tau_days));
    var breadth = 1 + model.breadth_per_chain * Math.min(Math.max((row.chains || []).length - 1, 0), model.breadth_max_extra_chains);
    var size = Math.pow(Math.max(row.tvl_usd, 1) / 1e9, model.size_exponent - 1);
    return { size: size, growth: growthMult, maturity: maturity, breadth: breadth };
  }
  function workedLine(row) {
    var f = workedFactors(row, DATA.model);
    return 'Worked: ' + fmtUsd(row.tvl_usd) + ' x ' + DATA.model.base_multiple + ' x ' + f.size.toFixed(4) + ' x ' + f.growth.toFixed(4) + ' x ' + f.maturity.toFixed(4) + ' x ' + f.breadth.toFixed(4) + ' ≈ ' + fmtUsd(row.implied_value_usd);
  }
  // Launch readiness: a derived second view, computed here from fields the
  // board already carries (age_days, change_7d, chains, tvl_usd) and from
  // nothing else. It never feeds implied value or rank; it answers a
  // different question — how ripe a protocol looks for a launch — beside
  // how large the prize would be. Age with no token is the overdue signal
  // (saturating, unknown age uses the model's 180 days), 7-day momentum is
  // clamped to [-20, +20] so one wild week cannot dominate, breadth caps
  // at 9 chains, and scale is log TVL from $10M to about $3.2B.
  // readiness = round(100 x (0.40 age + 0.30 momentum + 0.20 breadth
  //                           + 0.10 scale)), each part in [0, 1].
  function readinessParts(row) {
    var age = row.age_days === null || row.age_days === undefined ? DATA.model.unknown_age_days : row.age_days;
    var growth = row.change_7d === null || row.change_7d === undefined ? 0 : Math.min(20, Math.max(-20, row.change_7d));
    return {
      age: 1 - Math.exp(-Math.max(age, 0) / 365),
      momentum: (growth + 20) / 40,
      breadth: Math.min((row.chains || []).length, 9) / 9,
      scale: Math.min(1, Math.max(0, (Math.log10(Math.max(row.tvl_usd, 1)) - 7) / 2.5))
    };
  }
  function readinessOf(row) {
    var p = readinessParts(row);
    return Math.round(100 * (0.40 * p.age + 0.30 * p.momentum + 0.20 * p.breadth + 0.10 * p.scale));
  }
  function readinessLine(row) {
    var p = readinessParts(row);
    return 'Readiness ' + readinessOf(row) + ' = 40% age with no token (' + fmtAge(row.age_days) + ', ' + Math.round(100 * p.age) + ') + 30% 7d momentum (' + fmtPct(row.change_7d) + ', ' + Math.round(100 * p.momentum) + ') + 20% chain breadth (' + (row.chains || []).length + ' chains, ' + Math.round(100 * p.breadth) + ') + 10% scale (' + fmtUsd(row.tvl_usd) + ' TVL, ' + Math.round(100 * p.scale) + '). Derived from live fields only; it does not change implied value or rank.';
  }

  function buildData(raw, fetchedAt) {
    var nowMs = fetchedAt.getTime();
    var all = raw.map(normalize);
    var rows = all
      .filter(function (p) { return isRankable(p) && p.tvl_usd >= FLOOR_USD; })
      .map(function (p) {
        var age = ageDays(p, nowMs);
        var row = {
          slug: p.slug, name: p.name, category: p.category, chains: p.chains,
          tvl_usd: Math.round(p.tvl_usd), change_7d: p.change_7d, age_days: age,
          is_watchlist: true
        };
        var f = workedFactors(row, MODEL);
        row.size_multiplier = Math.round(f.size * 1e4) / 1e4;
        row.growth_multiplier = Math.round(f.growth * 1e4) / 1e4;
        row.maturity_multiplier = Math.round(f.maturity * 1e4) / 1e4;
        row.breadth_multiplier = Math.round(f.breadth * 1e4) / 1e4;
        row.implied_value_usd = impliedOf(row, MODEL);
        return row;
      })
      .sort(function (a, b) {
        return b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
      });
    rows.forEach(function (r, i) { r.rank = i + 1; });
    var live = all
      .filter(function (p) { return !isPreToken(p) && p.mcap_usd !== null && p.tvl_usd >= FLOOR_USD; })
      .sort(function (a, b) { return b.tvl_usd - a.tvl_usd; })
      .slice(0, 50)
      .map(function (p) {
        return {
          slug: p.slug, name: p.name, category: p.category, chains: p.chains,
          tvl_usd: Math.round(p.tvl_usd), change_7d: p.change_7d,
          mcap_usd: Math.round(p.mcap_usd)
        };
      });
    return {
      fetched_at: fetchedAt,
      scanned: all.length,
      board_size: rows.length,
      floor_usd: FLOOR_USD,
      live_size: live.length,
      model: MODEL,
      rows: rows,
      live: live
    };
  }

  // A gas tier as a dollar number, for the farm summary only; the words in
  // each step still quote the tier.
  function gasUsdFor(chain) {
    var c = chain.toLowerCase();
    if (c.indexOf('ethereum') >= 0) return 8;
    if (c.indexOf('solana') >= 0 || c.indexOf('base') >= 0 || c.indexOf('arbitrum') >= 0 || c.indexOf('optimism') >= 0 || c.indexOf('ink') >= 0 || c.indexOf('unichain') >= 0) return 1;
    if (c.indexOf('tron') >= 0 || c.indexOf('bsc') >= 0 || c.indexOf('binance') >= 0 || c.indexOf('polygon') >= 0) return 2;
    return 3;
  }
  // One line totalling the farm plan before its eight steps: capital, gas
  // for the opening moves, setup time and hold, all from the same helpers
  // the steps use, so the summary and the steps cannot disagree.
  function farmSummary(p) {
    var chain = chainOf(p);
    var chain2 = secondChainOf(p);
    var capital = capitalFor(p);
    var gas = gasUsdFor(chain) + gasUsdFor(chain) + (chain2 !== null ? gasUsdFor(chain2) : gasUsdFor(chain));
    var hold = holdDaysFor(p, p.age_days);
    return 'To farm: $' + (capital + 25) + ' capital · about $' + gas + ' gas for the opening moves · 30 minutes setup · hold ' + hold + ' days.';
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  // The farm plan derivation: category, chains, TVL, age and 7-day growth
  // decide the action, the capital, the hold and every cost and time. No
  // name is special-cased. Eight steps: wallet on the first chain with its
  // gas tier, main position, second chain, weekly action, hold, points
  // check for this category, exit trigger from this protocol's own 7-day
  // move, log.
  function chainOf(p) { return p.chains && p.chains.length > 0 ? p.chains[0] : 'its main chain'; }
  function secondChainOf(p) { return p.chains && p.chains.length > 1 ? p.chains[1] : null; }
  function capitalFor(p) {
    if (p.tvl_usd >= 5e9) return 250;
    if (p.tvl_usd >= 1e9) return 150;
    if (p.tvl_usd >= 1e8) return 100;
    return 50;
  }
  function holdDaysFor(p, age) {
    if (p.change_7d !== null && p.change_7d !== undefined && p.change_7d <= -10) return 21;
    if (age === null || age === undefined) return 30;
    if (age < 180) return 60;
    if (age < 365) return 45;
    return 30;
  }
  function gasTierFor(chain) {
    var c = chain.toLowerCase();
    if (c.indexOf('ethereum') >= 0) return { perTx: 'about $8 of gas', reserve: '$15 of gas' };
    if (c.indexOf('solana') >= 0 || c.indexOf('base') >= 0 || c.indexOf('arbitrum') >= 0 || c.indexOf('optimism') >= 0 || c.indexOf('ink') >= 0 || c.indexOf('unichain') >= 0) return { perTx: 'under $1 of gas', reserve: '$5 of gas' };
    if (c.indexOf('tron') >= 0 || c.indexOf('bsc') >= 0 || c.indexOf('binance') >= 0 || c.indexOf('polygon') >= 0) return { perTx: 'about $2 of gas', reserve: '$5 of gas' };
    return { perTx: 'about $3 of gas', reserve: '$10 of gas' };
  }
  function pointsCheckFor(p) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    if (c.indexOf('lend') >= 0 || c.indexOf('collateral') >= 0) return 'Open ' + name + "'s own points page and check the supply and borrow points separately; a borrow that was repaid the same week still counts only if the page shows it.";
    if (c.indexOf('cdp') >= 0) return 'Open ' + name + "'s own points page and check the vault health factor first; a vault below its minimum earns no points even while it is open.";
    if (c.indexOf('dex') >= 0) return 'Open ' + name + "'s own points page and check the pool's fee earnings and the position's age; a pool you left the same day shows no qualifying days.";
    if (c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0 || c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0 || c.indexOf('liquidity manager') >= 0) return 'Open ' + name + "'s own points page and check the vault shares and the deposit dates; only the shares still held on the snapshot date count.";
    if (c.indexOf('bridge') >= 0) return 'Open ' + name + "'s own points page and check the bridged volume and the destination chain; a bridge back the same day cancels the volume.";
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return 'Open ' + name + "'s own points page and check the staked amount and the receipt token balance; unstaking before the snapshot date loses the stake.";
    if (c.indexOf('rwa') >= 0) return 'Open ' + name + "'s own points page and check the yield accrual on the holding; a holding sold before the accrual date shows no yield.";
    if (c.indexOf('stable') >= 0) return 'Open ' + name + "'s own points page and check the stable asset balance and its mint date; a balance minted and redeemed the same week shows no holding.";
    return 'Open ' + name + "'s own points or rewards page and claim only from the link it publishes; never pay a fee to claim, and never follow a claim link from a chat or an ad.";
  }
  function exitTriggerFor(p) {
    var g = p.change_7d;
    if (g !== null && g !== undefined && g <= -20) return "This protocol's TVL already fell " + Math.abs(g).toFixed(1) + "% in a week, so set a hard exit: if it falls another 20% from here, unwind in two steps at once and keep gas in reserve; do not add to a falling position.";
    if (g !== null && g !== undefined && g >= 20) return "This protocol's TVL rose " + g.toFixed(1) + "% in a week, so take the gain seriously: if it gives back half that rise, unwind half the position and keep the rest for the next snapshot.";
    return 'Once a week check the position and the protocol\'s TVL; if TVL falls by a third, unwind in two steps and keep gas in reserve.';
  }
  function actionFor(p, capital, chain) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    if (c.indexOf('lend') >= 0 || c.indexOf('collateral') >= 0) return 'Supply $' + capital + ' of USDC to ' + name + ' on ' + chain + ' and keep the position open.';
    if (c.indexOf('cdp') >= 0) return 'Deposit $' + capital + ' of collateral with ' + name + ' on ' + chain + ', mint a small stablecoin loan, and keep the vault healthy.';
    if (c.indexOf('dex') >= 0) return 'Provide $' + capital + ' of liquidity to ' + name + "'s main pool on " + chain + ' and keep the position open.';
    if (c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0 || c.indexOf('liquidity manager') >= 0) return 'Deposit $' + capital + ' of USDC into a ' + name + ' yield vault on ' + chain + ' and keep the shares.';
    if (c.indexOf('bridge') >= 0) return 'Bridge $' + capital + ' of USDC to ' + chain + ' through ' + name + ' and use the bridged funds in its app.';
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return "Stake $" + capital + " of the chain's staking asset through " + name + ' on ' + chain + ' and keep the receipt token.';
    if (c.indexOf('derivative') >= 0 || c.indexOf('basis trading') >= 0) return 'Deposit $' + capital + ' of USDC as margin on ' + name + ' on ' + chain + ' and open one small hedged trade.';
    if (c.indexOf('prediction') >= 0) return 'Fund $' + capital + ' and place one market position on ' + name + ' on ' + chain + '.';
    if (c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0) return 'Deposit $' + capital + ' into a ' + name + ' vault on ' + chain + ' and keep the shares.';
    if (c.indexOf('stable') >= 0) return 'Mint or deposit $' + capital + ' of the stable asset through ' + name + ' on ' + chain + '.';
    if (c.indexOf('rwa') >= 0) return "Mint $" + capital + " of the protocol's yield asset on " + chain + ' and hold it.';
    if (c.indexOf('insurance') >= 0) return 'Buy $' + capital + ' of cover from ' + name + ' on ' + chain + ' and keep the policy.';
    if (c.indexOf('index') >= 0) return 'Buy $' + capital + ' of the ' + name + ' index token on ' + chain + ' and hold it.';
    if (c.indexOf('payment') >= 0 || c.indexOf('card') >= 0) return 'Fund $' + capital + ' through ' + name + ' on ' + chain + ' and make one real payment with it.';
    if (c.indexOf('governance') >= 0) return 'Deposit $' + capital + ' with ' + name + ' on ' + chain + ' and vote in one governance round.';
    if (c.indexOf('chain') >= 0) return 'Bridge $' + capital + ' of USDC to ' + chain + ' and use one native app on it through ' + name + '.';
    if (c.indexOf('farm') >= 0) return 'Deposit $' + capital + ' of USDC into the ' + name + ' farm on ' + chain + ' and keep the position open.';
    if (c.indexOf('otc') >= 0) return 'Place one $' + capital + ' order on ' + name + ' on ' + chain + ' and settle it in full.';
    if (c.indexOf('cedefi') >= 0) return 'Deposit $' + capital + ' of USDC into the ' + name + ' vault on ' + chain + ' and keep the shares.';
    if (c.indexOf('btc') >= 0 || c.indexOf('bitcoin') >= 0) return 'Deposit $' + capital + ' of BTC value through ' + name + ' on ' + chain + ' and keep the receipt.';
    return 'Deposit $' + capital + ' of USDC into ' + name + ' on ' + chain + ' and keep the position open.';
  }
  function weeklyActionFor(p) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    if (c.indexOf('lend') >= 0 || c.indexOf('collateral') >= 0) return 'Borrow $10 against the supply on ' + name + ' and repay it the same week.';
    if (c.indexOf('cdp') >= 0) return 'Adjust the ' + name + ' vault by $10 of collateral and check its health factor.';
    if (c.indexOf('dex') >= 0) return 'Swap $10 through ' + name + "'s main pool.";
    if (c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0 || c.indexOf('liquidity manager') >= 0 || c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0) return 'Top up the ' + name + ' vault by $10.';
    if (c.indexOf('bridge') >= 0) return 'Bridge $10 through ' + name + ' and back.';
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return 'Add $10 to the stake on ' + name + '.';
    if (c.indexOf('derivative') >= 0 || c.indexOf('basis trading') >= 0) return 'Close and reopen a $10 hedged trade on ' + name + '.';
    if (c.indexOf('prediction') >= 0) return 'Place a $10 position on a new ' + name + ' market.';
    if (c.indexOf('stable') >= 0) return 'Swap $10 into and out of the ' + name + ' stable asset.';
    if (c.indexOf('rwa') >= 0) return 'Check the ' + name + ' yield accrual and add $10 to the holding.';
    if (c.indexOf('insurance') >= 0) return 'Review the ' + name + ' policy and renew or top it up by $10 if it lapses.';
    if (c.indexOf('index') >= 0) return 'Rebalance the ' + name + ' index holding by $10.';
    if (c.indexOf('governance') >= 0) return "Vote in the week's " + name + ' proposal.';
    if (c.indexOf('payment') >= 0 || c.indexOf('card') >= 0) return 'Make one small payment through ' + name + '.';
    if (c.indexOf('btc') >= 0 || c.indexOf('bitcoin') >= 0) return 'Add $10 of BTC value to the ' + name + ' position.';
    return 'Make one $10 qualifying action on ' + name + ', such as a deposit, a swap or a vote.';
  }
  function stepText(step) {
    var s = step.text + ' Cost: ' + step.cost + '. Time: ' + step.time + '.';
    if (s.length > 600) s = s.slice(0, 596) + '...';
    if (s.length < 20) s = s + " Hold the position and check the protocol's own page.";
    return s;
  }
  function farmSteps(p) {
    var chain = chainOf(p);
    var chain2 = secondChainOf(p);
    var gas = gasTierFor(chain);
    var gas2 = chain2 !== null ? gasTierFor(chain2) : gas;
    var capital = capitalFor(p);
    var hold = holdDaysFor(p, p.age_days);
    var second = chain2 !== null
      ? { text: 'Repeat the position on the second chain: ' + actionFor(p, 25, chain2), cost: '$25 of capital and ' + gas2.perTx, time: '10 minutes' }
      : { text: 'Add a second, smaller position of $25 in ' + p.name + ' on ' + chain + ' so the wallet shows two distinct deposits on different days.', cost: '$25 of capital and ' + gas.perTx, time: '10 minutes' };
    return [
      { text: 'Use a fresh wallet that holds only the funds you plan to farm on ' + chain + ', fund it with $' + (capital + 25) + ' plus gas, and keep its seed phrase offline.', cost: gas.perTx + ' for the first transaction', time: '5 minutes' },
      { text: actionFor(p, capital, chain), cost: '$' + capital + ' of capital and ' + gas.perTx, time: '15 minutes to set up' },
      second,
      { text: weeklyActionFor(p), cost: gas.perTx + ' a week', time: '10 minutes a week' },
      { text: 'Hold the position for at least ' + hold + ' days so the activity is counted in more than one snapshot; a ' + p.name + ' position closed before ' + hold + ' days shows as a single visit, not a farmer.', cost: 'the $' + capital + ' stays in the position', time: hold + ' days' },
      { text: pointsCheckFor(p), cost: 'no fee to check, and never pay to claim', time: '10 minutes' },
      { text: exitTriggerFor(p), cost: gas.perTx + ' a week to check', time: '5 minutes a week' },
      { text: 'Write the ' + p.name + ' position in a farm log: wallet, ' + chain + (chain2 !== null ? ' and ' + chain2 : '') + ', deposit dates, $' + capital + ' plus $25, every transaction hash, and the TVL on the day you entered.', cost: 'nothing but the log', time: '5 minutes' }
    ].map(stepText);
  }

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.get('q')) state.q = params.get('q');
    if (params.get('p')) state.selected = params.get('p');
    if (params.get('category')) state.category = params.get('category');
    if (params.get('chain')) state.chain = params.get('chain');
  }
  function writeHash() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('category', state.category);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.selected) params.set('p', state.selected);
    var next = params.toString();
    if (next) window.history.replaceState(null, '', '#' + next);
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  function rows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.category !== 'all' && r.category !== state.category) return false;
      if (state.chain !== 'all' && !(r.chains || []).includes(state.chain)) return false;
      if (!q) return true;
      var hay = [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }
  function sortedRows(list) {
    var key = state.sort;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
      else if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'growth') { av = a.change_7d === null ? -Infinity : a.change_7d; bv = b.change_7d === null ? -Infinity : b.change_7d; }
      else if (key === 'age') { av = a.age_days === null ? Infinity : a.age_days; bv = b.age_days === null ? Infinity : b.age_days; }
      else if (key === 'readiness') { av = readinessOf(a); bv = readinessOf(b); }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av < bv) return -state.dir;
      if (av > bv) return state.dir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  function fmtTime(d) {
    return d.toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
  }

  function header(refreshing) {
    var refresh = el('button', {
      type: 'button', class: 'refresh',
      text: refreshing ? 'Refreshing…' : 'Refresh data',
      onclick: function () { load(true); }
    });
    if (refreshing) refresh.setAttribute('disabled', '');
    return el('header', { class: 'top' },
      el('div', { class: 'brand' }, el('span', { class: 'mark' }), el('span', { class: 'brand-name', text: 'Token Radar · live' })),
      el('div', { class: 'top-meta' },
        el('span', { text: DATA ? 'Data as of ' + fmtTime(DATA.fetched_at) : 'Live data' }),
        el('span', { text: 'DefiLlama protocol index' }),
        el('span', { text: 'implied value + launch readiness' }),
        refresh
      )
    );
  }

  // Compact head: the board is the page, so the title, the coverage line
  // and the two formulas take three short lines and the table starts in
  // the first screen. The formula and the Why #1 check share one line;
  // readiness, the derived second view, gets the line under it.
  function lede() {
    var total = DATA.rows.reduce(function (s, r) { return s + r.implied_value_usd; }, 0);
    var top = DATA.rows[0];
    var ripest = DATA.rows.slice().sort(function (a, b) { return readinessOf(b) - readinessOf(a); })[0];
    return el('section', { class: 'lede' },
      el('h1', { text: DATA.board_size + ' pre-token protocols, ranked by implied value' }),
      el('p', { class: 'sub', text: 'Live from DefiLlama: ' + DATA.scanned.toLocaleString('en-US') + ' protocols scanned just now; the board is every rankable pre-token protocol at or above $' + Math.round(DATA.floor_usd / 1e6) + 'M TVL with no token on record. Wrapped, staked, bridged and exchange products are excluded, and live-token protocols are set aside in their own tab. Total implied ' + fmtUsd(total) + '. Implied value is a model, not a promise; "no token" means no token on record, never proof there is none.' }),
      el('p', { class: 'model-line', text: 'implied = TVL x 0.30 x size x growth x maturity x breadth (TVL^0.80, so a small fast grower can outrank a large stagnant protocol) · Why #1: ' + top.name + ' — ' + fmtUsd(top.tvl_usd) + ' on ' + (top.chains || []).length + ' chains, ' + fmtAge(top.age_days) + ' with no token, still implies ' + fmtUsd(top.implied_value_usd) + ', the largest on the board.' }),
      el('p', { class: 'model-line readiness-line', text: 'Launch readiness 0-100 (derived, sortable, never changes rank): 40% age with no token + 30% 7d momentum + 20% chain breadth + 10% scale, from live fields only. Ripest on the board: ' + ripest.name + ' at ' + readinessOf(ripest) + ' (rank ' + ripest.rank + ' by implied value).' })
    );
  }

  // Top 10 quick view: the head of the board at a glance, implied value
  // and readiness side by side, in two compact rows of chips. A chip
  // opens the same detail drawer as its table row.
  function topTen() {
    return el('section', { class: 'top-ten', 'aria-label': 'Top 10 by implied value' },
      el('div', { class: 'top-ten-head' },
        el('b', { text: 'Top 10 by implied value' }),
        el('span', { class: 'sub', text: 'readiness beside each · select a chip for its model and farm plan' })
      ),
      el('div', { class: 'chips' }, DATA.rows.slice(0, 10).map(function (r) {
        return el('button', { type: 'button', class: 'chip', onclick: function () { openDetail(r.slug); } },
          el('span', { class: 'chip-rank', text: '#' + r.rank }),
          el('span', { class: 'chip-name', text: r.name }),
          el('span', { class: 'chip-nums num', text: fmtUsd(r.implied_value_usd) + ' · R ' + readinessOf(r) })
        );
      }))
    );
  }

  function controls() {
    var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var chains = Array.from(new Set(DATA.rows.reduce(function (a, r) { return a.concat(r.chains || []); }, []))).sort();
    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name, category or chain', value: state.q, 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); render(); });
    var select = el('select', { id: 'category', 'aria-label': 'Filter by category' },
      el('option', { value: 'all', text: 'All categories' }),
      categories.map(function (c) { return el('option', { value: c, text: c, selected: c === state.category ? 'selected' : null }); })
    );
    select.addEventListener('change', function () { state.category = select.value; writeHash(); render(); });
    var chainSelect = el('select', { id: 'chain', 'aria-label': 'Filter by chain' },
      el('option', { value: 'all', text: 'All chains' }),
      chains.map(function (c) { return el('option', { value: c, text: c, selected: c === state.chain ? 'selected' : null }); })
    );
    chainSelect.addEventListener('change', function () { state.chain = chainSelect.value; writeHash(); render(); });
    var pre = el('button', { type: 'button', 'aria-pressed': state.tab === 'pre-token' ? 'true' : 'false', text: 'Pre-token', onclick: function () { state.tab = 'pre-token'; render(); } });
    var live = el('button', { type: 'button', 'aria-pressed': state.tab === 'live' ? 'true' : 'false', text: 'Live token', onclick: function () { state.tab = 'live'; render(); } });
    return el('div', { class: 'controls' },
      el('div', { class: 'field' }, el('label', { for: 'q', text: 'Search' }), search),
      el('div', { class: 'field' }, el('label', { for: 'category', text: 'Category' }), select),
      el('div', { class: 'field' }, el('label', { for: 'chain', text: 'Chain' }), chainSelect),
      el('div', { class: 'field' }, el('span', { class: 'sub', text: 'Token status' }), el('div', { class: 'tabs' }, pre, live)),
      el('span', { class: 'count', text: state.tab === 'pre-token' ? rows().length + ' rows shown' : DATA.live.length + ' live-token protocols' })
    );
  }

  function sortHeader(key, label) {
    return el('th', { scope: 'col' },
      el('button', { type: 'button', onclick: function () { if (state.sort === key) state.dir = -state.dir; else { state.sort = key; state.dir = -1; } render(); } },
        label,
        state.sort === key ? el('span', { 'aria-hidden': 'true', text: state.dir < 0 ? ' v' : ' ^' }) : null
      )
    );
  }

  function boardTable() {
    var list = sortedRows(rows());
    if (list.length === 0) {
      return el('div', { class: 'panel' }, el('div', { class: 'empty' },
        el('h2', { text: 'No protocol matches that filter' }),
        el('p', { text: 'Clear the search or pick another category to see the board again.' }),
        el('button', { class: 'button primary', type: 'button', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; writeHash(); render(); } })
      ));
    }
    var max = list[0].implied_value_usd || 1;
    var tbody = el('tbody');
    list.forEach(function (r) {
      var growth = r.change_7d === null ? 'n/a' : fmtPct(r.change_7d);
      var growthClass = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      var tr = el('tr', {
        'data-selected': state.selected === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
      },
        el('td', { class: 'num' }, r.rank <= 3 ? el('span', { class: 'rank-badge', text: String(r.rank) }) : String(r.rank)),
        el('td', null, el('div', { class: 'name' },
          el('b', { text: r.name }),
          el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') })
        )),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + growthClass, text: growth }),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(3, Math.round((r.implied_value_usd / max) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) })
        )),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar readiness-bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + readinessOf(r) + '%' })),
          el('span', { class: 'num', text: String(readinessOf(r)) })
        )),
        el('td', null, el('span', { class: 'status', text: 'watchlist' }))
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Pre-token protocols, strongest implied value first; readiness is the derived second view. Select a row for its model and farm plan.' }),
          el('thead', null, el('tr', null,
            sortHeader('implied', 'Rank'),
            sortHeader('name', 'Protocol'),
            sortHeader('tvl', 'TVL'),
            sortHeader('growth', '7d'),
            sortHeader('age', 'Age'),
            sortHeader('implied', 'Implied value'),
            sortHeader('readiness', 'Readiness'),
            el('th', { scope: 'col', text: 'Scope' })
          )),
          tbody
        )
      )
    );
  }

  function liveTable() {
    var tbody = el('tbody');
    DATA.live.forEach(function (r) {
      tbody.appendChild(el('tr', null,
        el('td', { class: 'num', text: 'live' }),
        el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }), el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') }))),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + (r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', null, el('span', { class: 'status', text: 'already trades' }))
      ));
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Token live: these protocols already trade, so their market cap is a fact, not a model. They are set aside from the pre-token ranking. Largest ' + DATA.live.length + ' by TVL shown.' }),
          el('thead', null, el('tr', null, el('th', { scope: 'col', text: 'Status' }), el('th', { scope: 'col', text: 'Protocol' }), el('th', { scope: 'col', text: 'TVL' }), el('th', { scope: 'col', text: '7d' }), el('th', { scope: 'col', text: 'Market cap' }), el('th', { scope: 'col', text: 'Token' }))),
          tbody
        )
      )
    );
  }

  function modelPanel() {
    var m = DATA.model;
    return el('section', { class: 'panel model' },
      el('h2', { text: 'How implied value is computed' }),
      el('p', { class: 'sub', text: 'Every row is scored by one function of the live DefiLlama figures. No protocol name is special-cased, and no row is hand-picked.' }),
      el('div', { class: 'formula' },
        'implied = round( tvl_usd x ' + m.base_multiple + ' x size x growth x maturity x breadth )\n' +
        'size = (tvl_usd / $1B) ^ (' + m.size_exponent + ' - 1); TVL is sublinear, so a $50M protocol keeps 1.8x the per-dollar weight of a $1B one\n' +
        'growth = 1 + clamp(change_7d, ' + m.growth_floor + ', ' + m.growth_cap + ') / 100 x ' + m.growth_weight_up + ' (up) or x ' + m.growth_weight_down + ' (down); x ' + m.growth_breakout_mult + ' at +' + m.growth_breakout_pct + '%, x ' + m.growth_outflow_mult + ' at ' + m.growth_outflow_pct + '%\n' +
        'maturity = ' + m.maturity_floor + ' + ' + m.maturity_range + ' x (1 - exp(-age_days / ' + m.maturity_tau_days + ')); unknown age uses ' + m.unknown_age_days + ' days\n' +
        'breadth = 1 + ' + m.breadth_per_chain + ' x min(chains - 1, ' + m.breadth_max_extra_chains + ')'
      ),
      el('p', { class: 'sub', text: 'Launch readiness is a separate, derived view computed in this page from the same live fields: readiness = round(100 x (0.40 x (1 - exp(-age_days / 365)) + 0.30 x (clamp(change_7d, -20, 20) + 20) / 40 + 0.20 x min(chains, 9) / 9 + 0.10 x clamp((log10(tvl_usd) - 7) / 2.5, 0, 1))). Age with no token is the overdue signal, momentum is clamped so one wild week cannot dominate, and breadth and scale are capped. It uses no points, governance or airdrop signal — the data carries none — and it never changes implied value or rank; sort by it to see ripeness instead of size.' }),
      el('p', { class: 'sub', text: 'TVL is the size of the prize, but with diminishing returns: an airdrop is split among its farmers, so ten times the TVL is not ten times the value. Seven-day growth is the data\'s only momentum, and a fall counts more than a rise of the same size, with a breakout week or a sharp outflow week counting extra. Age is the time since first listing, the best record of how long a protocol has run with no token on record; its value saturates, so a fourth year adds little over a third. Breadth is capped at +40%, so it lifts a close call rather than buying the top spot. Live-token protocols are set aside with their market caps shown.' })
    );
  }

  function footer() {
    return el('footer', { class: 'foot' },
      el('p', { text: 'Research tool, not financial advice. Implied value is a model output, not a prediction that a token will launch or what it would be worth. Verify each protocol on its own site before acting; never pay a fee to claim anything.' }),
      el('p', { text: 'Data: DefiLlama public API (' + API_URL + '), fetched in your browser ' + fmtTime(DATA.fetched_at) + '. No wallet connection, no transactions, no tracking.' })
    );
  }

  var dialog = el('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', function () { state.selected = null; writeHash(); });

  function openDetail(slug) {
    var row = DATA.rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) return;
    state.selected = slug;
    writeHash();
    dialog.textContent = '';
    var steps = farmSteps(row);
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'brand-name', text: 'Rank ' + row.rank + ' of ' + DATA.board_size + ' · Watchlist' }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' on ' + (row.chains && row.chains.length ? row.chains.join(', ') : 'an unnamed chain') })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Implied value' }),
      el('div', { class: 'equation' },
        el('div', null, el('span', { text: 'TVL' }), el('b', { class: 'num', text: fmtUsd(row.tvl_usd) })),
        el('div', null, el('span', { text: 'Seven-day growth' }), el('b', { class: 'num', text: fmtPct(row.change_7d) })),
        el('div', null, el('span', { text: 'Age with no token' }), el('b', { class: 'num', text: fmtAge(row.age_days) })),
        el('div', null, el('span', { text: 'Chains' }), el('b', { class: 'num', text: String((row.chains || []).length) })),
        el('div', null, el('span', { text: 'Size multiplier (TVL^0.80)' }), el('b', { class: 'num', text: String(row.size_multiplier) })),
        el('div', null, el('span', { text: 'Growth multiplier' }), el('b', { class: 'num', text: String(row.growth_multiplier) })),
        el('div', null, el('span', { text: 'Maturity multiplier' }), el('b', { class: 'num', text: String(row.maturity_multiplier) })),
        el('div', null, el('span', { text: 'Breadth multiplier' }), el('b', { class: 'num', text: String(row.breadth_multiplier) })),
        el('div', null, el('span', { text: 'Launch readiness (derived)' }), el('b', { class: 'num', text: String(readinessOf(row)) + ' / 100' })),
        el('div', null, el('span', { text: 'Implied value' }), el('b', { class: 'num', text: fmtUsd(row.implied_value_usd) }))
      ),
      el('p', { class: 'worked', text: workedLine(row) }),
      el('p', { class: 'sub', text: readinessLine(row) }),
      el('p', { class: 'sub', text: 'Value model: the same function scores every protocol, computed in your browser from the live figures above. This is an estimate, not a price. "No token" means no token on record at DefiLlama.' })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm plan — 8 steps' }),
      el('p', { class: 'sub', text: farmSummary(row) }),
      el('ol', { class: 'steps' }, steps.map(function (s) {
        var at = s.indexOf(' Cost: ');
        var action = at >= 0 ? s.slice(0, at) : s;
        var tail = at >= 0 ? s.slice(at + 1) : '';
        return el('li', null, el('b', { text: action }), el('span', { class: 'cost', text: tail }));
      }))
    ));
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function render(refreshing) {
    app.textContent = '';
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header(refreshing));
    shell.appendChild(lede());
    if (state.tab === 'pre-token') shell.appendChild(topTen());
    shell.appendChild(controls());
    shell.appendChild(state.tab === 'pre-token' ? boardTable() : liveTable());
    if (state.tab === 'pre-token') shell.appendChild(modelPanel());
    shell.appendChild(footer());
    app.appendChild(shell);
    app.setAttribute('aria-busy', refreshing ? 'true' : 'false');
    if (!dialog.isConnected) app.appendChild(dialog);
    if (state.selected) openDetail(state.selected);
  }

  function renderLoading() {
    app.textContent = '';
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header(true));
    shell.appendChild(el('section', { class: 'lede' },
      el('h1', { text: 'Pre-token protocols, ranked by implied value' }),
      el('p', { class: 'sub', text: 'Fetching the live DefiLlama protocol index and scoring it in your browser…' })
    ));
    shell.appendChild(el('div', { class: 'panel state-panel' }, el('div', { class: 'empty' },
      el('div', { class: 'spinner', 'aria-hidden': 'true' }),
      el('p', { text: 'Loading live protocol data from DefiLlama…' })
    )));
    app.appendChild(shell);
    app.setAttribute('aria-busy', 'true');
  }

  function renderError(err) {
    app.textContent = '';
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header(false));
    shell.appendChild(el('section', { class: 'lede' },
      el('h1', { text: 'Pre-token protocols, ranked by implied value' })
    ));
    shell.appendChild(el('div', { class: 'panel state-panel' }, el('div', { class: 'empty' },
      el('h2', { text: 'Could not load live data' }),
      el('p', { text: 'The page fetches ' + API_URL + ' (DefiLlama public API, no key needed) and scores it locally. That fetch failed: ' + (err && err.message ? err.message : 'network error') + '. No ranking is shown rather than a stale one.' }),
      el('button', { class: 'button primary', type: 'button', text: 'Retry', onclick: function () { load(false); } })
    )));
    app.appendChild(shell);
    app.setAttribute('aria-busy', 'false');
  }

  function load(isRefresh) {
    if (DATA && isRefresh) render(true);
    else renderLoading();
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 30000) : null;
    fetch(API_URL, controller ? { signal: controller.signal } : undefined)
      .then(function (res) {
        if (!res.ok) throw new Error('DefiLlama API returned HTTP ' + res.status);
        return res.json();
      })
      .then(function (raw) {
        if (timer) clearTimeout(timer);
        if (!Array.isArray(raw)) throw new Error('DefiLlama response was not a protocols array');
        DATA = buildData(raw, new Date());
        if (DATA.rows.length === 0) throw new Error('no rankable pre-token protocols above the floor in the response');
        render(false);
      })
      .catch(function (err) {
        if (timer) clearTimeout(timer);
        if (DATA && isRefresh) {
          // Keep the last good board; the stamp shows its age.
          render(false);
        } else {
          renderError(err);
        }
      });
  }

  readHash();
  load(false);
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dialog.open) dialog.close();
  });
})();
