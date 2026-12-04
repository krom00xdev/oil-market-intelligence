// Tests candidate RSS feeds from GitHub's servers and prints which ones work.
// Run via Actions → "Check news feeds" → Run workflow.
import Parser from 'rss-parser';

const parser = new Parser({
  timeout: 15000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
  },
});

const gn = (q) => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

const CANDIDATES = [
  // Google News searches (cover Reuters, Bloomberg, FT, WSJ, AP headlines)
  ['Google News: crude oil price', gn('crude oil price when:1d')],
  ['Google News: OPEC', gn('OPEC OR "OPEC+" when:2d')],
  ['Google News: Brent WTI', gn('Brent OR WTI crude when:1d')],
  ['Google News: oil supply disruption', gn('oil (sanctions OR tanker OR pipeline OR refinery OR Hormuz) when:1d')],
  ['Google News: Reuters oil', gn('site:reuters.com oil when:2d')],
  ['Google News: EIA inventories', gn('EIA crude inventories OR API crude stocks when:3d')],
  // Official / data
  ['EIA Today in Energy', 'https://www.eia.gov/rss/todayinenergy.xml'],
  ['EIA Press Releases', 'https://www.eia.gov/rss/press_rss.xml'],
  ['IEA News', 'https://www.iea.org/rss/news'],
  // Energy trade press
  ['Rigzone', 'https://www.rigzone.com/news/rss/rigzone_latest.aspx'],
  ['World Oil', 'https://www.worldoil.com/rss?feed=news'],
  ['Offshore Technology', 'https://www.offshore-technology.com/feed/'],
  ['Energy Voice', 'https://www.energyvoice.com/feed/'],
  ['Oil & Gas Journal', 'https://www.ogj.com/__rss/website-scheduled-content.xml?input=%7B%22sectionAlias%22%3A%22general-interest%22%7D'],
  ['Hart Energy', 'https://www.hartenergy.com/rss.xml'],
  ['Naturalgasintel', 'https://www.naturalgasintel.com/feed/'],
  ['OilPrice.com Energy General', 'https://oilprice.com/rss/category/energy/oil-prices'],
  // Shipping / tankers
  ['gCaptain', 'https://gcaptain.com/feed/'],
  ['Splash247', 'https://splash247.com/feed/'],
  ['Hellenic Shipping News', 'https://www.hellenicshippingnews.com/feed/'],
  ['TradeWinds', 'https://www.tradewindsnews.com/rss'],
  // Markets
  ['CNBC Energy (section)', 'https://www.cnbc.com/id/19836768/device/rss/rss.html'],
  ['CNBC World Economy', 'https://www.cnbc.com/id/100727362/device/rss/rss.html'],
  ['Yahoo Finance CL=F / BZ=F', 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=CL=F,BZ=F&region=US&lang=en-US'],
  ['MarketWatch Top Stories', 'https://feeds.content.dowjones.io/public/rss/mw_topstories'],
  ['Investing.com Commodities', 'https://www.investing.com/rss/news_11.rss'],
  ['investingLive (ForexLive)', 'https://investinglive.com/feed/'],
  ['investingLive news', 'https://investinglive.com/feed/news'],
  ['FXStreet Commodities', 'https://www.fxstreet.com/rss/news'],
  ['Kitco Commodities', 'https://www.kitco.com/rss/'],
  // Geopolitics / world
  ['BBC Business', 'https://feeds.bbci.co.uk/news/business/rss.xml'],
  ['BBC World', 'https://feeds.bbci.co.uk/news/world/rss.xml'],
  ['Al Jazeera', 'https://www.aljazeera.com/xml/rss/all.xml'],
  ['The Guardian Oil', 'https://www.theguardian.com/business/oil/rss'],
  ['Deutsche Welle Business', 'https://rss.dw.com/rdf/rss-en-bus'],
  ['France24 Business', 'https://www.france24.com/en/business/rss'],
  ['Al-Monitor', 'https://www.al-monitor.com/rss'],
  ['Arab News Energy', 'https://www.arabnews.com/cat/5/rss.xml'],
  ['Kyiv Independent', 'https://kyivindependent.com/rss/'],
  ['OPEC (alt)', 'https://www.opec.org/opec_web/en/press_room/rss.xml'],
];

const results = [];
for (const [name, url] of CANDIDATES) {
  const t0 = Date.now();
  try {
    const feed = await parser.parseURL(url);
    const items = feed.items || [];
    const newest = items.map(i => Date.parse(i.isoDate || i.pubDate || '')).filter(Number.isFinite).sort((a, b) => b - a)[0];
    const ageH = newest ? ((Date.now() - newest) / 3600000).toFixed(1) : '?';
    results.push({ ok: items.length > 0, name, url, items: items.length, newestHoursAgo: ageH, sample: items[0]?.title?.slice(0, 90) });
  } catch (err) {
    results.push({ ok: false, name, url, error: String(err.message || err).slice(0, 80) });
  }
  results.at(-1).ms = Date.now() - t0;
}

console.log('\n=== WORKING ===');
for (const r of results.filter(r => r.ok)) console.log(`OK  | ${r.name} | ${r.items} items | newest ${r.newestHoursAgo}h ago | ${r.sample}`);
console.log('\n=== BROKEN ===');
for (const r of results.filter(r => !r.ok)) console.log(`BAD | ${r.name} | ${r.error || 'no items'}`);
console.log('\nJSON:' + JSON.stringify(results));
process.exit(0);
