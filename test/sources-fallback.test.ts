import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sumByMint, topPools, dailyCloses } from '../vendor/exitvalue/src/pools.ts';
import { grade } from '../vendor/exitvalue/src/grade.ts';
import { riskBand } from '../lib/risk.ts';
import { classify } from '../lib/sources.ts';

const acct = (mint: string, amount: string, decimals: number) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } } });

test('holdings sum per mint and skip empty accounts and NFTs', () => {
  const m = sumByMint([acct('A', '1500000', 6), acct('A', '500000', 6), acct('B', '0', 6), acct('NFT', '1', 0), acct('C', '7', 0)]);
  assert.deepEqual([...m], [['A', 2], ['C', 7]]);
});

test('a refused key falls through to the public feed', async () => {
  process.env.CG_KEY ??= 'x';
  const orig = globalThis.fetch, hosts: string[] = [];
  globalThis.fetch = (async (u: any) => {
    const h = new URL(String(u)).hostname; hosts.push(h);
    return h === 'api.geckoterminal.com' ? new Response('{"data":[]}') : new Response('{}', { status: 401 });
  }) as any;
  try { assert.deepEqual(await topPools('MintFallback'), []); } finally { globalThis.fetch = orig; }
  assert.equal(hosts.at(-1), 'api.geckoterminal.com');
});

test('a failed lookup says so, it never invents a reason', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as any;
  try { assert.equal(await dailyCloses('PoolMissing'), null); } finally { globalThis.fetch = orig; }
  assert.ok(riskBand({ closes: null, top10Pct: null, mintAuthority: false, freezeAuthority: false }).reasons.includes('price history unavailable'));
  const g = grade({ method: 'routed-quote', topPoolShare: NaN, mintAuthority: false, freezeAuthority: false });
  assert.ok(g.reasons.includes('pool data missing') && !g.reasons.includes('liquidity split across pools'));
});

test('the public feed is credited to coingecko with the same endpoint names', () => {
  assert.deepEqual(classify('https://api.geckoterminal.com/api/v2/networks/solana/pools/x/trades'), { source: 'coingecko', endpoint: '/onchain/networks/solana/pools/x/trades' });
});
