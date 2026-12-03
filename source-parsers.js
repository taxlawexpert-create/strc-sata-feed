// Readers of the outside market-data sources, and nothing else: each function turns the text
// or JSON a source returned into plain values. This file has no dependencies, so the scheduled
// feed job (scripts/fetch-feed.js) can run from it alone. It holds no positions and no
// personal data.
(function(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.SourceParsers = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function() {
  const FEED_VERSION = 1;
  const QUOTE_SYMBOLS = ["SATA", "STRC", "STRK", "MSTR"];
  const SECTIONS = ["quotes", "history", "strategy", "strive", "fx", "mmf", "dividends", "rates"];
  const percent = value => (value * 100).toFixed(2) + "%";
  const pad = value => String(value).padStart(2, "0");
  const formatDate = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  function parseDate(value) {
    if (value instanceof Date) return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return date.getFullYear() === Number(match[1]) && date.getMonth() === Number(match[2]) - 1 && date.getDate() === Number(match[3]) ? date : null;
  }
  function newYorkClock(now = new Date()) {
    const parts = new Intl.DateTimeFormat("en-US", {timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"})
      .formatToParts(now).reduce((out, part) => {out[part.type] = part.value;return out;}, {});
    return {date:`${parts.year}-${parts.month}-${parts.day}`, minutes:Number(parts.hour)*60+Number(parts.minute)};
  }

  function parseYahooQuote(text) {
    const raw=String(text).split("Markdown Content:").pop().trim();
    const meta=JSON.parse(raw)?.chart?.result?.[0]?.meta;
    if (!meta || meta.currency!=="USD" || !(meta.regularMarketPrice>0) || !Number.isFinite(meta.regularMarketPrice) || !(meta.regularMarketTime>0)) return null;
    const stamp=new Date(meta.regularMarketTime*1000);
    if (!Number.isFinite(stamp.getTime())) return null;
    return {symbol:String(meta.symbol).toUpperCase(),price:meta.regularMarketPrice,date:newYorkClock(stamp).date,quoteTime:stamp.toISOString()};
  }
  function parseStrategyRates(text) {
    const rows=[];
    const usDate=value=>{const m=value.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);return m?`${m[3]}-${m[1]}-${m[2]}`:"";};
    for (const line of String(text).split("\n")) {
      const cells=line.split("|").map(x=>x.trim());
      const from=usDate(cells[2]||""), rate=Number((cells[4]||"").replace("%",""))/100;
      if (parseDate(from) && /%$/.test(cells[4]||"") && rate>0 && rate<=1) rows.push({from,through:from,rate});
    }
    return rows;
  }
  function parseSataRateFiling(text) {
    const section=String(text).split("Dividend Rate on SATA").pop();
    const rate=section.match(/regular dividend rate per annum[\s\S]{0,400}?(?:to|at)\s+([\d.]+)%/i);
    const period=section.match(/for the period from ([A-Z][a-z]+ \d{1,2}, \d{4}) (?:through|to and including) ([A-Z][a-z]+ \d{1,2}, \d{4})/);
    if (!rate || !period) return [];
    const from=new Date(period[1]+" 12:00:00"), through=new Date(period[2]+" 12:00:00");
    const value=Number(rate[1])/100;
    if (!Number.isFinite(+from) || !Number.isFinite(+through) || from>through || !(value>0 && value<=1)) return [];
    return [{from:formatDate(from),through:formatDate(through),rate:value}];
  }

  function nasdaqDate(value) {
    const match = String(value || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!match) return "";
    const iso = `${match[3]}-${match[1]}-${match[2]}`;
    return parseDate(iso) ? iso : "";
  }
  // The rows of a Nasdaq dividend-history response as given, before any date is moved to the
  // business day it is paid on. The scheduled feed publishes these rows.
  function nasdaqDividendRows(text, ticker) {
    const symbol = String(ticker || "").toUpperCase();
    if (!["SATA", "STRC"].includes(symbol)) return [];
    const raw = String(text || "");
    const marker = raw.indexOf("Markdown Content:");
    const start = raw.indexOf("{", marker >= 0 ? marker : 0);
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    let payload;
    try { payload = JSON.parse(raw.slice(start, end + 1)); }
    catch (error) { return []; }
    const rows = payload && payload.data && payload.data.dividends && payload.data.dividends.rows;
    if (!Array.isArray(rows)) return [];
    return rows.map(row => ({exDate: nasdaqDate(row.exOrEffDate), recordDate: nasdaqDate(row.recordDate), payoutDate: nasdaqDate(row.paymentDate),
      grossPerShare: Number(String(row.amount || "").replace(/[^0-9.-]/g, ""))}));
  }

  function parseBlackRockMmfBenchmark(text) {
    const raw = String(text || "");
    if (!raw.includes("LU0006061419")) return null;
    const normalized = raw
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;|&#160;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/\s+/g, " ");
    const match = normalized.match(/1-Day Yield\b[\s\S]{0,350}?as of\s+(\d{1,2})\/([A-Za-z]{3,4})\/(\d{4})[\s\S]{0,120}?(\d+(?:\.\d+)?)\s*%/i);
    if (!match) return null;
    const months = {jan:"01",feb:"02",mar:"03",apr:"04",may:"05",jun:"06",jul:"07",aug:"08",sep:"09",oct:"10",nov:"11",dec:"12"};
    const month = months[match[2].slice(0, 3).toLowerCase()];
    const asOf = month ? `${match[3]}-${month}-${match[1].padStart(2, "0")}` : "";
    const yieldPercent = Number(match[4]);
    if (!parseDate(asOf) || !(yieldPercent > 0 && yieldPercent < 20)) return null;
    return {rate: yieldPercent / 100, asOf, source: "BlackRock 1-Day Yield"};
  }

  function feedNumber(value) {
    const number = Number(typeof value === "string" ? value.replace(/,/g, "") : value);
    return Number.isFinite(number) ? number : NaN;
  }
  function requirePositive(value, label) {
    const number = feedNumber(value);
    if (!(number > 0)) throw new Error("Invalid " + label);
    return number;
  }
  function dateOf(value) {
    const key = String(value || "").slice(0, 10);
    return parseDate(key) ? key : "";
  }


  function extractStrategyMetrics(kpi, market) {
    const r = kpi && kpi.results;
    if (!r) throw new Error("Missing Strategy KPI payload");
    const annualDiv = requirePositive(r.totalAnnualDividends, "Strategy annual dividends");
    const months = requirePositive(r.usdMonthsOfDividends, "Strategy reserve coverage");
    const btc = requirePositive(r.btcHoldings, "Strategy BTC holdings");
    const btcPrice = requirePositive(r.ufPrice || r.latestPrice, "Strategy BTC price");
    const btcNavM = feedNumber(r.btcNavNumber);
    const marketRow = Array.isArray(market) ? market[0] : market;
    const enterpriseValueM = feedNumber(marketRow && marketRow.entVal);
    const timestamp = String(kpi.timestamp || "");
    if (!dateOf(timestamp)) throw new Error("Missing Strategy source date");
    const amountM = value => feedNumber(value) >= 0 ? feedNumber(value) * 1e6 : null;
    return {reserve: annualDiv / 12 * months, annualDiv, btc, btcPrice,
      mnav: enterpriseValueM > 0 && btcNavM > 0 ? enterpriseValueM / btcNavM : null,
      // Debt and preferred stock outstanding, which rank ahead of common stock.
      debt: marketRow ? amountM(marketRow.debt) : null, preferred: marketRow && amountM(marketRow.pref) > 0 ? amountM(marketRow.pref) : null,
      marketCap: marketRow && amountM(marketRow.marketCap) > 0 ? amountM(marketRow.marketCap) : null,
      asof: timestamp.replace("T", " "), asofDate: dateOf(timestamp)};
  }

  function striveVersion(latest) {
    const version = String(latest && latest.version || "");
    if (!/^\d{8}T\d{6}Z$/.test(version)) throw new Error("Invalid Strive feed version");
    return version;
  }
  function extractStriveMetrics(latest, payload) {
    const m = payload && payload.companies && payload.companies.ASST && payload.companies.ASST.processedMetrics;
    if (!m) throw new Error("Missing Strive treasury payload");
    const preferred = (Array.isArray(m.preferredStocks) ? m.preferredStocks : []).map(row => ({
      ticker: String(row.ticker || "").toUpperCase(),
      shares: feedNumber(row.sharesOutstanding) > 0 ? feedNumber(row.sharesOutstanding) : null,
      rate: feedNumber(row.dividendRate) > 0 ? feedNumber(row.dividendRate) / 100 : null,
      notional: (feedNumber(row.notionalUSD) || feedNumber(row.notionalMillions) * 1e6) > 0 ? (feedNumber(row.notionalUSD) || feedNumber(row.notionalMillions) * 1e6) : null
    })).filter(row => /^[A-Z]{1,6}$/.test(row.ticker));
    if (!preferred.some(row => row.ticker === "SATA")) throw new Error("SATA preferred data missing");
    const sourceDate = String(m.latestTreasuryDate || latest && latest.timestamp || "");
    if (!dateOf(sourceDate)) throw new Error("Missing Strive source date");
    return {cash: requirePositive(m.latestCashBalance, "Strive liquidity"), btc: requirePositive(m.latestBtcBalance, "Strive BTC holdings"),
      btcPrice: requirePositive(m.btcPrice, "Strive BTC price"), mnav: feedNumber(m.navPremiumBasic) > 0 ? feedNumber(m.navPremiumBasic) : null,
      debt: feedNumber(m.latestDebt) >= 0 ? feedNumber(m.latestDebt) : null,
      marketCap: feedNumber(m.marketCapBasic) > 0 ? feedNumber(m.marketCapBasic) : null,
      sourceDate, feedTimestamp: String(latest && latest.timestamp || sourceDate), preferred};
  }

  // The rate Strive states on its SATA page. It carries no effective period, so it can confirm
  // a dated declaration but never replace one.
  function parseStriveStatedRate(text) {
    const raw = String(text || "");
    const match = raw.match(/Annualized Rate \(variable\)\s*\**\s*([\d.]+)%/i) || raw.match(/([\d.]+)%\s*·\s*Stated variable annualized dividend rate/i);
    const rate = match ? Number(match[1]) / 100 : NaN;
    return rate > 0 && rate <= 1 ? rate : null;
  }
  // Strive 8-K documents named in a page. EDGAR's filing index links them through its inline
  // viewer ("/ix?doc=/Archives/..."), so the path is matched with or without a host.
  function sataFilingLinks(text) {
    const links = [...new Set([...String(text || "").matchAll(/\/Archives\/edgar\/data\/1920406\/\d+\/asst-\d{8}\.htm/g)].map(match => "https://www.sec.gov" + match[0]))];
    const stamp = link => link.match(/asst-(\d{8})/)[1];
    return links.sort((a, b) => stamp(b).localeCompare(stamp(a)));
  }
  function edgarIndexLinks(text) {
    return [...new Set([...String(text || "").matchAll(/https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1920406\/\d+\/[\d-]+-index\.htm/g)].map(match => match[0]))];
  }
  // SATA rate periods run by calendar month. A filing may state the rate as "effective for
  // periods commencing on or after" a date, with the period given by the dividend declaration.
  function resolveSataRate({filings = [], statedRate = null, activeDeclaration = null, today}) {
    for (const filing of filings) {
      const rows = parseSataRateFiling(filing.text);
      if (rows.length) return rows.map(row => ({...row, sourceUrl: filing.url, verifiedDate: today}));
    }
    if (statedRate > 0 && activeDeclaration && Math.abs(activeDeclaration.rate - statedRate) <= 0.000001) {
      return [{from: activeDeclaration.from, through: activeDeclaration.through, rate: activeDeclaration.rate,
        sourceUrl: activeDeclaration.sourceUrl, verifiedDate: today}];
    }
    if (statedRate > 0) throw new Error(`Strive states ${percent(statedRate)} today; no dated declaration found to confirm the period`);
    throw new Error("No explicit rate and effective period found");
  }


  function parseYahooHistory(text) {
    const raw = String(text).split("Markdown Content:").pop().trim();
    const result = JSON.parse(raw)?.chart?.result?.[0];
    const stamps = result?.timestamp, closes = result?.indicators?.quote?.[0]?.close;
    if (!Array.isArray(stamps) || !Array.isArray(closes) || result.meta?.currency !== "USD") return [];
    const rows = new Map();
    stamps.forEach((stamp, index) => {
      const close = closes[index], date = newYorkClock(new Date(stamp * 1000)).date;
      if (Number.isFinite(close) && close > 0 && parseDate(date)) rows.set(date, Number(close.toFixed(4)));
    });
    return [...rows.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }
  function parseFx(json, kind) {
    const rate = json && json.rates && json.rates.EUR;
    let asof = "";
    if (kind === "er-api") { const date = new Date(json && json.time_last_update_utc); asof = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : ""; }
    else asof = String(json && json.date || "");
    if (!(Number.isFinite(rate) && rate > 0) || !parseDate(asof)) throw new Error("Invalid FX payload");
    return {rate, asof};
  }


  // Rows are published as the source gave them; the page turns them into payment events with
  // the same code it uses for a response it fetched itself.
  function compactDividends(rows) {
    return (rows || []).filter(row => row.exDate && row.recordDate && row.payoutDate && row.grossPerShare > 0)
      .map(row => [row.exDate, row.recordDate, row.payoutDate, row.grossPerShare]);
  }

  // Sources that have not been read successfully for longer than their limit.
  function staleSources(feed, limitsMinutes, now = new Date()) {
    return Object.entries(limitsMinutes).filter(([name, limit]) => {
      const status = feed && feed.status && feed.status[name];
      const lastOk = status && status.lastOk ? Date.parse(status.lastOk) : NaN;
      return !Number.isFinite(lastOk) || (now.getTime() - lastOk) / 60000 > limit;
    }).map(([name]) => ({name, lastOk: feed && feed.status && feed.status[name] && feed.status[name].lastOk || null,
      error: feed && feed.status && feed.status[name] && feed.status[name].error || null}));
  }


  return {
    FEED_VERSION, SECTIONS, QUOTE_SYMBOLS, parseDate, formatDate, newYorkClock, feedNumber, requirePositive, dateOf,
    parseYahooQuote, parseYahooHistory, parseStrategyRates, parseSataRateFiling, nasdaqDividendRows, parseBlackRockMmfBenchmark, parseFx,
    extractStrategyMetrics, striveVersion, extractStriveMetrics, parseStriveStatedRate, sataFilingLinks, edgarIndexLinks, resolveSataRate,
    compactDividends, staleSources
  };
});
