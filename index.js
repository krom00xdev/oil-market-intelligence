import { GoogleGenAI } from '@google/genai';
import Parser from 'rss-parser';
import { getSupabase, withTimeout } from './lib/node.js';

const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
if (!geminiKey) {
  console.error('Missing GEMINI_API_KEY (or GOOGLE_API_KEY).');
  process.exit(1);
}

const supabase = getSupabase();
const ai = new GoogleGenAI({ apiKey: geminiKey });
const SENTIMENT_MODELS = (process.env.GEMINI_SENTIMENT_MODELS || 'gemini-3.5-flash-lite,gemini-3.8-flash')
  .split(',').map(s => s.trim()).filter(Boolean);
const parser = new Parser({
  timeout: 15000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const gn = (q) => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

// All feeds below were tested from GitHub Actions on 2026-12-04 (Actions → "Check news feeds").
// focus: true  = oil/energy-specific feed, every headline is kept
// focus: false = general feed, only headlines matching oil/energy/geopolitics keywords are kept
// max: how many of the newest items to read per run
const FEEDS = [
  // Google News searches — bring in Reuters, Bloomberg, FT, WSJ, AP headlines
  { category: 'Oil Markets',        name: 'Google News: crude oil',   url: gn('crude oil price when:1d'), focus: true, max: 15, google: true },
  { category: 'OPEC & Production',  name: 'Google News: OPEC',        url: gn('OPEC OR "OPEC+" when:2d'), focus: true, max: 10, google: true },
  { category: 'Supply & Geopolitics', name: 'Google News: supply risk', url: gn('oil (sanctions OR tanker OR pipeline OR refinery OR Hormuz) when:1d'), focus: true, max: 12, google: true },
  { category: 'Oil Markets',        name: 'Google News: Reuters oil', url: gn('site:reuters.com oil when:2d'), focus: true, max: 12, google: true },

  // Oil & energy specialists
  { category: 'Oil Markets',        name: 'OilPrice.com',            url: 'https://oilprice.com/rss/main', focus: true, max: 10 },
  { category: 'Oil Markets',        name: 'Investing.com Commodities', url: 'https://www.investing.com/rss/news_11.rss', focus: true, max: 10 },
  { category: 'Oil Markets',        name: 'Yahoo Finance (CL=F, BZ=F)', url: 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=CL=F,BZ=F&region=US&lang=en-US', focus: false, max: 15 },
  { category: 'Oil Markets',        name: 'CNBC Oil',                url: 'https://search.cnbc.com/rs/search/combinednews/rss?partnerId=wrnt&keywords=oil', focus: true, max: 8 },
  { category: 'OPEC & Production',  name: 'Rigzone',                 url: 'https://www.rigzone.com/news/rss/rigzone_latest.aspx', focus: true, max: 10 },
  { category: 'OPEC & Production',  name: 'World Oil',               url: 'https://www.worldoil.com/rss?feed=news', focus: true, max: 8 },
  { category: 'OPEC & Production',  name: 'Oil & Gas Journal',       url: 'https://www.ogj.com/__rss/website-scheduled-content.xml?input=%7B%22sectionAlias%22%3A%22general-interest%22%7D', focus: true, max: 8 },
  { category: 'Official Data',      name: 'EIA Today in Energy',     url: 'https://www.eia.gov/rss/todayinenergy.xml', focus: false, max: 5 },
  { category: 'Oil Markets',        name: 'Natural Gas Intelligence', url: 'https://www.naturalgasintel.com/feed/', focus: false, max: 6 },

  // Shipping & tankers (Hormuz, Red Sea, freight)
  { category: 'Shipping & Tankers', name: 'gCaptain',                url: 'https://gcaptain.com/feed/', focus: false, max: 12 },
  { category: 'Shipping & Tankers', name: 'Hellenic Shipping News',  url: 'https://www.hellenicshippingnews.com/feed/', focus: false, max: 20 },
  { category: 'Shipping & Tankers', name: 'Splash247',               url: 'https://splash247.com/feed/', focus: false, max: 10 },

  // Macro & markets
  { category: 'Macro & Markets',    name: 'CNBC Energy & Economy',   url: 'https://www.cnbc.com/id/19836768/device/rss/rss.html', focus: false, max: 15 },
  { category: 'Macro & Markets',    name: 'CNBC World Economy',      url: 'https://www.cnbc.com/id/100727362/device/rss/rss.html', focus: false, max: 15 },
  { category: 'Macro & Markets',    name: 'MarketWatch',             url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', focus: false, max: 10 },
  { category: 'Macro & Markets',    name: 'investingLive',           url: 'https://investinglive.com/feed/', focus: false, max: 20 },
  { category: 'Macro & Markets',    name: 'FXStreet News',           url: 'https://xml.fxstreet.com/news/forex-news/index.xml', focus: false, max: 15 },
  { category: 'Macro & Markets',    name: 'BBC Business',            url: 'https://feeds.bbci.co.uk/news/business/rss.xml', focus: false, max: 20 },
  { category: 'Macro & Markets',    name: 'DW Business',             url: 'https://rss.dw.com/rdf/rss-en-bus', focus: false, max: 15 },
  { category: 'Macro & Markets',    name: 'France24 Business',       url: 'https://www.france24.com/en/business/rss', focus: false, max: 15 },

  // Geopolitics
  { category: 'Geopolitics',        name: 'BBC World',               url: 'https://feeds.bbci.co.uk/news/world/rss.xml', focus: false, max: 25 },
  { category: 'Geopolitics',        name: 'Al Jazeera',              url: 'https://www.aljazeera.com/xml/rss/all.xml', focus: false, max: 25 },
  { category: 'Geopolitics',        name: 'Al-Monitor',              url: 'https://www.al-monitor.com/rss', focus: false, max: 20 },
  { category: 'Geopolitics',        name: 'Geopolitical Futures',    url: 'https://geopoliticalfutures.com/feed/', focus: false, max: 10 },
  { category: 'Geopolitics',        name: 'Council on Foreign Relations', url: 'https://www.cfr.org/feed', focus: false, max: 10 },
  { category: 'Geopolitics',        name: 'Chatham House',           url: 'https://www.chathamhouse.org/path/news-releases.xml', focus: false, max: 10 },
];

const MAX_ITEM_AGE_HOURS = 72;

// Headlines from general feeds must mention something that moves oil
const OIL_KEYWORDS = [
  'oil', 'crude', 'wti', 'brent', 'opec', 'opec+', 'petroleum', 'refinery', 'refineries', 'gasoline',
  'diesel', 'fuel', 'energy', 'lng', 'natural gas', 'pipeline', 'pipelines', 'tanker', 'tankers',
  'shipping', 'hormuz', 'red sea', 'suez', 'houthi', 'houthis', 'middle east', 'gulf',
  'iran', 'iranian', 'iraq', 'saudi', 'russian', 'ukrainian', 'israeli', 'uae', 'kuwait', 'qatar', 'israel', 'russia', 'ukraine', 'libya',
  'venezuela', 'nigeria', 'kazakhstan', 'sanction', 'sanctions', 'embargo', 'price cap',
  'drilling', 'shale', 'rig count', 'barrel', 'barrels', 'eia', 'api', 'iea', 'inventory', 'inventories',
  'fed', 'federal reserve', 'inflation', 'cpi', 'interest rate', 'rate hike', 'rate cut', 'recession',
  'gdp', 'tariff', 'tariffs', 'dollar', 'china economy', 'strategic petroleum reserve', 'spr',
];

function isRelevantToOil(title = '', feed) {
  if (feed?.focus) return true;
  const t = title.toLowerCase();
  return OIL_KEYWORDS.some(k => hasTerm(t, k));
}

// Same story from different feeds → one entry
function normTitle(t = '') {
  return t.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

// Google News titles look like "Headline - Reuters": split off the publisher
function splitGoogleTitle(title) {
  const i = title.lastIndexOf(' - ');
  if (i > 20) return { title: title.slice(0, i).trim(), publisher: title.slice(i + 3).trim() };
  return { title, publisher: null };
}

// Whole-word / phrase match, so 'api' doesn't match "capital" and 'fed' doesn't match "feeding"
function hasTerm(text, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(text);
}

function clampScore(num) {
  if (typeof num !== 'number' || Number.isNaN(num)) return 0.0;
  return Math.max(-1.0, Math.min(1.0, Number(num.toFixed(2))));
}

function heuristicOilScore(title = '') {
  const t = title.toLowerCase();
  const bullishTerms = [
    'surge', 'surges', 'rises', 'rise', 'rally', 'rallies', 'attacks', 'attack', 'strike', 'disruption', 'shortage',
    'shortages', 'cut', 'cuts', 'opec+', 'sanction', 'sanctions', 'tight', 'buying spree',
    'draw', 'geopolitical', 'security risk', 'security risks', 'conflict', 'threat', 'threats',
    'blockade', 'outage', 'derail', 'rebound', 'boost', 'stimulus'
  ];
  const bearishTerms = [
    'slide', 'slides', 'slump', 'drops', 'drop', 'falls', 'fall', 'glut', 'oversupply',
    'surplus', 'ceasefire', 'deal', 'slowdown', 'weak demand', 'build', 'bidding rounds',
    'output hike', 'production increase', 'recession'
  ];

  let score = 0;
  for (const term of bullishTerms) {
    if (hasTerm(t, term)) score += 0.25;
  }
  for (const term of bearishTerms) {
    if (hasTerm(t, term)) score -= 0.25;
  }
  return clampScore(score);
}

async function scoreBatchWithGemini(items, maxRetries = 3) {
  if (!items || items.length === 0) return [];

  const numberedList = items
    .map((item, idx) => `${idx + 1}. [${item.source || item.category || 'Energy'}] ${item.title}`)
    .join('\n');

  const prompt = `
You are a crude oil (WTI & Brent) market sentiment analyst.
For each numbered headline below, return a sentiment score from -1.00 (strongly bearish for crude oil prices) to +1.00 (strongly bullish for crude oil prices).
Rules:
- Supply disruptions, attacks, sanctions, OPEC cuts, inventory draws, or bullish demand = positive (+0.15 to +0.90).
- New supply/bidding rounds, output hikes, demand slowdowns, peace/ceasefire deals, or inventory builds = negative (-0.15 to -0.90).
- Return exactly 0.00 when the headline has no clear, direct effect on crude oil prices
  (e.g. solar/EV/storage product news, company PR, local politics, unrelated markets). Do not guess.
Return ONLY a valid JSON array of numbers in the exact same order, e.g. [0.45, -0.35, 0.15].

Headlines:
${numberedList}
`;

  const models = SENTIMENT_MODELS;

  for (const model of models) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const response = await withTimeout(
          ai.models.generateContent({ model, contents: prompt }),
          60000, `Gemini ${model}`
        );

        const raw = (response?.text || '').trim();
        const cleaned = raw.replace(/```json|```/g, '').trim();
        const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
          const arr = JSON.parse(jsonMatch[0]);
          if (Array.isArray(arr) && arr.length === items.length) {
            return items.map((item, i) => {
              // 0 is a valid answer ("not relevant to oil") — keep it
              return clampScore(Number(arr[i]));
            });
          }
        }
      } catch (err) {
        const msg = String(err?.message || err || '');
        const isTransient =
          err?.status === 503 ||
          err?.status === 429 ||
          msg.includes('503') ||
          msg.includes('429') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('high demand') ||
          msg.includes('timed out');

        if (isTransient && attempt < maxRetries) {
          await sleep(1200 * Math.pow(2, attempt - 1));
          continue;
        }
        console.warn(`[${model}] Batch sentiment warning:`, msg);
        break;
      }
    }
  }

  return items.map(item => heuristicOilScore(item.title));
}

async function runPipeline() {
  console.log('Starting Oil Market Intelligence Ingestion Pipeline...');
  const candidates = [];
  const seenTitles = new Set();
  const stats = [];

  for (const feedConfig of FEEDS) {
    let feed;
    try {
      feed = await withTimeout(parser.parseURL(feedConfig.url), 25000, `RSS ${feedConfig.name}`);
    } catch (feedErr) {
      console.warn(`✗ ${feedConfig.name}: ${feedErr.message || feedErr}`);
      stats.push(`${feedConfig.name}: failed`);
      continue;
    } finally {
      if (feedConfig.google) await sleep(1500); // be gentle with Google News (it rate-limits)
    }

    let kept = 0;
    for (const item of (feed.items || []).slice(0, feedConfig.max || 10)) {
      let title = item.title?.trim();
      const url = item.link?.trim();
      if (!title || !url) continue;

      let source = feedConfig.name;
      if (feedConfig.google) {
        const g = splitGoogleTitle(title);
        title = g.title;
        if (g.publisher) source = g.publisher;
      }

      const ts = Date.parse(item.isoDate || item.pubDate || '');
      if (Number.isFinite(ts) && Date.now() - ts > MAX_ITEM_AGE_HOURS * 3600000) continue;
      if (!isRelevantToOil(title, feedConfig)) continue;

      const key = normTitle(title);
      if (seenTitles.has(key)) continue;
      seenTitles.add(key);

      candidates.push({
        title,
        url,
        source,
        category: feedConfig.category,
        published_at: Number.isFinite(ts) ? new Date(ts).toISOString() : new Date().toISOString(),
        _key: key,
      });
      kept++;
    }
    stats.push(`${feedConfig.name}: ${kept}`);
  }
  console.log('Relevant headlines per feed →', stats.join(' | '));

  // Drop anything already stored (same URL, or same headline seen in the last few days)
  const newArticles = [];
  if (candidates.length) {
    const knownUrls = new Set();
    for (let i = 0; i < candidates.length; i += 20) {
      // small chunks: Google News URLs are long and the request URL has a size limit
      const urls = candidates.slice(i, i + 20).map(c => c.url);
      const { data, error } = await supabase.from('oil_news').select('url').in('url', urls);
      if (error) { console.warn('URL lookup warning:', error.message); continue; }
      (data || []).forEach(r => knownUrls.add(r.url));
    }
    const since = new Date(Date.now() - 4 * 86400000).toISOString();
    const { data: recent } = await supabase.from('oil_news').select('title').gte('published_at', since).limit(2000);
    const knownTitles = new Set((recent || []).map(r => normTitle(r.title)));

    for (const c of candidates) {
      if (knownUrls.has(c.url) || knownTitles.has(c._key)) continue;
      const { _key, ...row } = c;
      newArticles.push(row);
    }
  }
  console.log(`${candidates.length} relevant headlines, ${newArticles.length} new.`);

  // Score new articles in batches of 20
  for (let i = 0; i < newArticles.length; i += 20) {
    const batch = newArticles.slice(i, i + 20);
    const scores = await scoreBatchWithGemini(batch);

    for (let j = 0; j < batch.length; j++) {
      const art = batch[j];
      const sentiment_score = scores[j] ?? 0.0;
      const { error: insertError } = await supabase.from('oil_news').insert({
        title: art.title,
        url: art.url,
        source: art.source,
        category: art.category,
        published_at: art.published_at,
        sentiment_score
      });

      if (insertError) {
        if (insertError.code !== '23505') console.error(`Failed inserting news item from ${art.source}:`, insertError.message);
      } else {
        console.log(`[${art.source}] (${sentiment_score >= 0 ? '+' : ''}${sentiment_score.toFixed(2)}) ${art.title}`);
      }
    }
  }

  const { data: recentNews, error: recentError } = await supabase
    .from('oil_news')
    .select('sentiment_score')
    .neq('sentiment_score', 0)
    .order('published_at', { ascending: false })
    .limit(30);

  if (!recentError && recentNews && recentNews.length > 0) {
    const avgSentiment =
      recentNews.reduce((acc, curr) => acc + Number(curr.sentiment_score || 0), 0) / recentNews.length;
    console.log(`Calculated Rolling Market Sentiment Average: ${avgSentiment.toFixed(2)}`);
  }

  console.log('Main ingestion pipeline complete.');
}

runPipeline()
  .then(() => process.exit())
  .catch(err => {
    console.error('Fatal ingestion error:', err);
    process.exit(1);
  });
