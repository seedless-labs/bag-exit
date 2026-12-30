import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { env } from './env.ts';
import { rpc } from './reserves.ts';
import { cachedPrice, prewarmPrices, tokenMeta, usdPrice } from './jupiter.ts';

// CoinGecko onchain lookups. INTERNAL ONLY: these fields steer the engine and are never returned
// to callers (licence: no raw CoinGecko data in public output). Every call is counted in the
// collector's shared daily budget so the engine and collector never overrun the plan together.

// Sources in order: paid key, free demo key, then CoinGecko's public GeckoTerminal feed (no key, same
// data shape). A refused or rate limited source falls through to the next, so a dead key never stops a scan.
const has = (k: string) => { try { return env(k); } catch { return null; } };
type Src = { name: string; url: (p: string) => string; headers: Record<string, string> };
const SRCS: Src[] = [
  ...(has('CG_KEY') ? [{ name: 'pro', url: (p: string) => 'https://pro-api.coingecko.com/api/v3' + p, headers: { 'x-cg-pro-api-key': env('CG_KEY') } }] : []),
  ...(has('CG_DEMO_KEY') ? [{ name: 'demo', url: (p: string) => 'https://api.coingecko.com/api/v3' + p, headers: { 'x-cg-demo-api-key': env('CG_DEMO_KEY') } }] : []),
  { name: 'public', url: p => 'https://api.geckoterminal.com/api/v2' + p.replace(/^\/onchain/, ''), headers: {} },
];
const restUntil = new Map<string, number>();   // source name -> do not use before this time
const TTL_MS = 60 * 60_000;            // < 24h, refreshed every run (Terms 6.1)
const DB = process.env.LONGTAIL_DB ?? `${homedir()}/longtail/data/trades.db`;

let db: DatabaseSync | null = null;
function spend(n = 1) {
  try {
    db ??= new DatabaseSync(DB);
    db.exec('PRAGMA busy_timeout=30000');
    const day = new Date().toISOString().slice(0, 10);
    db.prepare('INSERT INTO calls VALUES(?,?) ON CONFLICT(day) DO UPDATE SET n=n+?').run(day, n, n);
  } catch {}                            // no shared DB (e.g. a hosted worker): counting is best-effort
}

const cache = new Map<string, { at: number; v: any }>();
async function cg(path: string): Promise<any> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  let last = 'no source available';
  for (const src of SRCS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if ((restUntil.get(src.name) ?? 0) > Date.now()) break;
      if (src.name === 'pro') spend();
      const r = await fetch(src.url(path), { headers: src.headers, signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (r?.ok) {
        const v = await r.json();
        cache.set(path, { at: Date.now(), v });
        return v;
      }
      last = `${r?.status ?? 'network'} ${path.split('?')[0]}`;
      if (r?.status === 404) throw new Error(`coingecko ${last}`);          // the token is unknown, not the source
      if (r?.status === 401 || r?.status === 403) { restUntil.set(src.name, Date.now() + 10 * 60_000); break; }
      if (r?.status === 429 && attempt === 1) restUntil.set(src.name, Date.now() + 20_000);
      if (attempt === 0) await new Promise(s => setTimeout(s, 1500));
    }
  }
  throw new Error(`coingecko ${last}`);
}

const f = (x: unknown) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
const id = (r: any) => (r?.data?.id ?? '').replace(/^solana_/, '');

export type PoolRef = { address: string; dex: string; base: string; quote: string; reserveUsd: number; createdAt: number | null };

export async function topPools(mint: string): Promise<PoolRef[]> {
  const j = await cg(`/onchain/networks/solana/tokens/${mint}/pools?page=1`);
  return (j.data ?? []).map((x: any) => ({
    address: x.attributes.address, dex: id(x.relationships?.dex), base: id(x.relationships?.base_token),
    quote: id(x.relationships?.quote_token), reserveUsd: f(x.attributes.reserve_in_usd) ?? 0,
    createdAt: x.attributes.pool_created_at ? Date.parse(x.attributes.pool_created_at) : null,
  })).sort((a: PoolRef, b: PoolRef) => b.reserveUsd - a.reserveUsd);
}

export type TokenRisk = { top10Pct: number | null; holders: number | null };
export async function tokenRisk(mint: string): Promise<TokenRisk> {
  // Jupiter's token list has the same top 10 share and arrives in one call for the whole wallet.
  const j = (await tokenMeta([mint])).get(mint);
  if (j?.top10Pct) return { top10Pct: j.top10Pct, holders: j.holders };
  try {
    const a = (await cg(`/onchain/networks/solana/tokens/${mint}/info`)).data?.attributes ?? {};
    const d = a.holders?.distribution_percentage ?? {};
    return { top10Pct: f(d.top_10), holders: f(a.holders?.count) };
  } catch { return { top10Pct: null, holders: null }; }
}

// Wallet holdings, read straight from Solana. Internal: callers get mint + amount; the USD value is
// only used to rank. Prices come from Jupiter.
export type Holding = { mint: string; symbol: string; amount: number; valueUsd: number };
const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
const MAX_MINTS = 600;

// Sums every token account per mint. Single units of 0-decimal mints are NFTs, not bags.
export function sumByMint(accts: any[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of accts) {
    const i = x?.account?.data?.parsed?.info, t = i?.tokenAmount;
    if (!t || t.amount === '0' || (t.decimals === 0 && t.amount === '1')) continue;
    m.set(i.mint, (m.get(i.mint) ?? 0) + Number(t.amount) / 10 ** t.decimals);
  }
  return m;
}

export async function walletBalances(address: string): Promise<Holding[]> {
  const [sol, ...accts] = await Promise.all([
    rpc<{ value: number }>('getBalance', [address]),
    ...TOKEN_PROGRAMS.map(programId => rpc<{ value: any[] }>('getTokenAccountsByOwner', [address, { programId }, { encoding: 'jsonParsed' }])),
  ]);
  const bag = sumByMint(accts.flatMap(a => a.value));
  if (bag.size > MAX_MINTS) throw new Error(`wallet holds ${bag.size} tokens, over the ${MAX_MINTS} this scan reads`);
  const mints = [...bag.keys()];
  await prewarmPrices([WSOL, ...mints]);
  const solUsd = await usdPrice(WSOL).catch(() => null);
  if (!solUsd) throw new Error('prices are unavailable right now, try again in a minute');   // never show a real wallet as empty
  const px = new Map<string, number>();
  // A token Jupiter does not price has no market we could sell into. Other feeds put fake values on
  // spam (one sample token showed $123k), so it is left out rather than counted as paper money.
  for (const m of mints) { const p = cachedPrice(m); if (p) px.set(m, p); }
  const valued = mints.filter(m => bag.get(m)! * (px.get(m) ?? 0) >= 1);
  const meta = await tokenMeta(valued);
  return [
    { mint: 'native', symbol: 'SOL', amount: sol.value / 1e9, valueUsd: sol.value / 1e9 * solUsd },
    ...mints.map(m => ({ mint: m, symbol: (meta.get(m)?.symbol ?? `${m.slice(0, 4)}..${m.slice(-4)}`).slice(0, 16), amount: bag.get(m)!, valueUsd: bag.get(m)! * (px.get(m) ?? 0) })),
  ];
}

// Last 30 daily closes for a pool, oldest first; null when the lookup failed. Internal: used only to compute volatility.
export async function dailyCloses(pool: string): Promise<number[] | null> {
  try {
    const j = await cg(`/onchain/networks/solana/pools/${pool}/ohlcv/day?aggregate=1&limit=30`);
    return (j.data?.attributes?.ohlcv_list ?? []).map((r: any[]) => Number(r[4])).filter((x: number) => x > 0).reverse();
  } catch { return null; }
}

// Net buy flow into a pool, USD per hour, over the last 24h of trades (or the window the
// 300 most recent trades cover). Internal: drives the sell-plan refill model only.
export type Flow = { netUsdPerHour: number; buyUsdPerHour: number; hours: number; trades: number };
export async function poolFlow24h(pool: string): Promise<Flow | null> {
  try {
    const since = Date.now() - 864e5;
    let buy = 0, sell = 0, oldest = Date.now(), n = 0, cur: string | null = null;
    for (let page = 0; page < 8; page++) {
      const j = await cg(`/onchain/networks/solana/pools/${pool}/trades?trading_period=30d&per_page=300` + (cur ? `&cursor=${cur}` : ''));
      for (const r of j.data ?? []) {
        const a = r.attributes ?? {}; const t = Date.parse(a.block_timestamp);
        if (!(t >= since)) continue;
        const v = f(a.volume_in_usd) ?? 0; n++;
        if (a.kind === 'buy') buy += v; else if (a.kind === 'sell') sell += v;
        if (t < oldest) oldest = t;
      }
      cur = j.meta?.next_cursor ?? null;
      if (!cur || oldest <= since + 60_000) break;
    }
    if (!n) return null;
    const hours = Math.min(24, Math.max(0.25, (Date.now() - oldest) / 36e5));
    return { netUsdPerHour: (buy - sell) / hours, buyUsdPerHour: buy / hours, hours, trades: n };
  } catch { return null; }
}
