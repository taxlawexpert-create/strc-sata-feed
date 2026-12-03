#!/usr/bin/env node
// Reads every market-data source once and writes the result as one JSON feed.
//
//   node scripts/fetch-feed.js --out feed.json [--previous feed.json]
//   node scripts/fetch-feed.js --check feed.json     exit 1 if a source has been failing
//
// It needs Node 20 and source-parsers.js, and nothing else, so it runs unchanged in the
// public repository that publishes the feed.
//
// The feed holds public market data only: quotes, issuer figures, dividend history, rates,
// FX and the money-market benchmark. It never contains positions or anything personal.
// A source that fails keeps its previous value, with status.ok false and its last good time.
const fs = require("node:fs");
const path = require("node:path");
const Parsers = require("../source-parsers.js");

const RELAY = "https://r.jina.ai/";
const AGENT = "Mozilla/5.0 (compatible; STRC-SATA-Dashboard feed)";
const MMF_SOURCES = [
  "https://www.blackrock.com/uk/individual/products/228335/blackrock-us-dollar-reserve-a2-usd-fund",
  "https://www.blackrock.com/uk/individual/en/products/228335/blackrock-us-dollar-reserve-fund"
];
// How long a source may go without a successful read before --check reports it.
const STALE_LIMIT_MINUTES = {quotes: 4 * 24 * 60, history: 4 * 24 * 60, strategy: 2 * 24 * 60, strive: 2 * 24 * 60,
  fx: 4 * 24 * 60, mmf: 4 * 24 * 60, dividends: 2 * 24 * 60, rates: 3 * 24 * 60};

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// The public relay limits how often it may be called; a refused or failed relay request is
// tried again after a pause, so a busy minute does not cost a source.
const RELAY_RETRY_MS = [4000, 12000];
async function getText(url, {timeout = 20000, accept = "*/*", retries = url.startsWith(RELAY) ? RELAY_RETRY_MS : []} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(url, {signal: AbortSignal.timeout(timeout), headers: {"User-Agent": AGENT, Accept: accept}, redirect: "follow"});
      if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status} from ${new URL(url).hostname}`), {retry: response.status === 429 || response.status >= 500});
      const text = await response.text();
      if (!text || text.length < 6) throw new Error(`Empty response from ${new URL(url).hostname}`);
      return text;
    } catch (error) {
      if (attempt >= retries.length || error.retry === false) throw error;
      await pause(retries[attempt]);
    }
  }
}
const getJson = async (url, options) => JSON.parse(await getText(url, {accept: "application/json", ...options}));
// Tries each route in turn and returns the first result the parser accepts.
async function firstOf(routes, parse) {
  const errors = [];
  for (const url of routes) {
    try {
      const value = await parse(await getText(url), url);
      if (value !== null && value !== undefined && !(Array.isArray(value) && !value.length)) return value;
      errors.push(`${new URL(url).hostname}: nothing usable`);
    } catch (error) { errors.push(error.message); }
  }
  throw new Error(errors.join("; "));
}
const direct = url => [url, RELAY + url];

const SOURCES = {
  async quotes() {
    const out = {};
    for (const symbol of Parsers.QUOTE_SYMBOLS) {
      const quote = await firstOf(direct(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=5d`), Parsers.parseYahooQuote);
      if (quote.symbol !== symbol) throw new Error(`Mismatched quote for ${symbol}`);
      out[symbol] = {price: quote.price, date: quote.date, quoteTime: quote.quoteTime, source: "Yahoo, scheduled feed (delayed)"};
    }
    return out;
  },
  async history() {
    const out = {};
    for (const symbol of Parsers.QUOTE_SYMBOLS) {
      out[symbol] = await firstOf(direct(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=1y`), Parsers.parseYahooHistory);
    }
    return out;
  },
  async strategy() {
    const [kpi, market] = await Promise.allSettled([getJson("https://api.strategy.com/btc/bitcoinKpis"), getJson("https://api.strategy.com/btc/mstrKpiData")]);
    if (kpi.status !== "fulfilled") throw kpi.reason;
    return Parsers.extractStrategyMetrics(kpi.value, market.status === "fulfilled" ? market.value : null);
  },
  async strive() {
    const latest = await getJson("https://data.strategytracker.com/latest.json");
    const payload = await getJson(`https://data.strategytracker.com/ASST.v${Parsers.striveVersion(latest)}.json`, {timeout: 30000});
    return Parsers.extractStriveMetrics(latest, payload);
  },
  async fx() {
    const routes = [["https://open.er-api.com/v6/latest/USD", "er-api"], ["https://api.frankfurter.app/latest?from=USD&to=EUR", "frankfurter"]];
    const errors = [];
    for (const [url, kind] of routes) {
      try { return {...Parsers.parseFx(await getJson(url), kind), source: new URL(url).hostname, sourceUrl: url}; }
      catch (error) { errors.push(error.message); }
    }
    throw new Error(errors.join("; "));
  },
  async mmf() {
    const errors = [];
    for (const sourceUrl of MMF_SOURCES) {
      try {
        const benchmark = await firstOf(direct(sourceUrl), Parsers.parseBlackRockMmfBenchmark);
        return {rate: benchmark.rate, asOf: benchmark.asOf, source: benchmark.source, sourceUrl};
      } catch (error) { errors.push(error.message); }
    }
    throw new Error(errors.join("; "));
  },
  async dividends() {
    const out = {};
    for (const ticker of ["SATA", "STRC"]) {
      const api = `https://api.nasdaq.com/api/quote/${ticker}/dividends?assetclass=stocks`;
      const rows = await firstOf([api, RELAY + api.replace("https://", "http://")], text => Parsers.compactDividends(Parsers.nasdaqDividendRows(text, ticker)));
      const year = Parsers.newYorkClock().date.slice(0, 4);
      if (!rows.some(row => row[2].startsWith(year + "-"))) throw new Error(`No current-year ${ticker} dividend history`);
      out[ticker] = rows;
    }
    return out;
  },
  async rates(previous) {
    const today = Parsers.newYorkClock().date, out = {};
    const strc = await firstOf([RELAY + "https://www.strategy.com/strc/dividends"], Parsers.parseStrategyRates);
    // One row per period: the page lists every day, each with its rate.
    const periods = new Map();
    strc.forEach(row => {
      const month = row.from.slice(0, 7), key = month + "|" + row.rate, current = periods.get(key);
      if (!current) periods.set(key, {from: row.from, through: row.through, rate: row.rate});
      else { if (row.from < current.from) current.from = row.from; if (row.through > current.through) current.through = row.through; }
    });
    out.STRC = [...periods.values()].map(row => ({...row, sourceUrl: "https://www.strategy.com/strc/dividends", verifiedDate: today}));
    // SATA: the filing linked from Strive's page, then recent 8-Ks, then the page's stated rate.
    const page = await getText(RELAY + "https://strive.com/sata/");
    const filings = [];
    const tryFilings = async links => {
      for (const url of links.slice(0, 6)) {
        try { filings.push({url, text: await getText(RELAY + url, {timeout: 30000})}); } catch (error) { /* next filing */ }
        if (filings.length && Parsers.parseSataRateFiling(filings.at(-1).text).length) return true;
      }
      return false;
    };
    if (!await tryFilings(Parsers.sataFilingLinks(page))) {
      try {
        const list = await getText(RELAY + "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=1920406&type=8-K&dateb=&owner=include&count=10", {timeout: 30000});
        const documents = [];
        for (const index of Parsers.edgarIndexLinks(list).slice(0, 6)) {
          try { documents.push(...Parsers.sataFilingLinks(await getText(RELAY + index, {timeout: 30000}))); } catch (error) { /* next index */ }
          if (documents.length && await tryFilings(documents.splice(0))) break;
        }
      } catch (error) { /* fall through to the stated rate */ }
    }
    // The stated rate can confirm a period already found by an earlier run, never start one.
    const known = previous && previous.rates && Array.isArray(previous.rates.SATA) ? previous.rates.SATA : [];
    const activeDeclaration = known.filter(row => row.from <= today && row.through >= today).sort((a, b) => b.verifiedDate.localeCompare(a.verifiedDate))[0] || null;
    out.SATA = Parsers.resolveSataRate({filings, statedRate: Parsers.parseStriveStatedRate(page), activeDeclaration, today});
    // Keep earlier periods so the page can show the rate history.
    const merged = new Map();
    [...(previous && previous.rates && previous.rates.SATA || []), ...out.SATA].forEach(row => merged.set(row.from + "|" + row.through, row));
    out.SATA = [...merged.values()].sort((a, b) => a.from.localeCompare(b.from));
    return out;
  }
};

async function buildFeed(previous, now = new Date()) {
  const feed = {version: Parsers.FEED_VERSION, generatedAt: now.toISOString(), status: {}};
  await Promise.all(Parsers.SECTIONS.map(async name => {
    const checkedAt = new Date().toISOString(), before = previous && previous.status && previous.status[name] || {};
    try {
      feed[name] = await SOURCES[name](previous);
      feed.status[name] = {ok: true, checkedAt, lastOk: checkedAt, error: null};
    } catch (error) {
      if (previous && previous[name] !== undefined) feed[name] = previous[name];
      feed.status[name] = {ok: false, checkedAt, lastOk: before.lastOk || null, error: String(error.message || error).slice(0, 900)};
    }
  }));
  return {feed};
}
function readFeed(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { return null; }
}

async function main(argv) {
  const option = name => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : null; };
  if (argv.includes("--check")) {
    const feed = readFeed(option("--check"));
    if (!feed) { console.error("No feed to check."); return 1; }
    const stale = Parsers.staleSources(feed, STALE_LIMIT_MINUTES);
    stale.forEach(row => console.error(`${row.name}: no successful read since ${row.lastOk || "never"} — ${row.error || "no error recorded"}`));
    if (!stale.length) console.log("Every source has been read within its limit.");
    return stale.length ? 1 : 0;
  }
  const out = option("--out") || "feed.json";
  const previous = readFeed(option("--previous") || out);
  const {feed} = await buildFeed(previous);
  fs.mkdirSync(path.dirname(out), {recursive: true});
  fs.writeFileSync(out, JSON.stringify(feed) + "\n");
  for (const name of Parsers.SECTIONS) console.log(`${feed.status[name].ok ? "ok    " : "FAILED"} ${name}${feed.status[name].error ? " — " + feed.status[name].error : ""}`);
  // Quotes are the one section the feed is useless without.
  return feed.quotes ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then(code => process.exit(code), error => { console.error(error); process.exit(1); });
module.exports = {buildFeed, SOURCES, STALE_LIMIT_MINUTES};
