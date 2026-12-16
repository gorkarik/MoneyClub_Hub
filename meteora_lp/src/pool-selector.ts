import DLMM from "@meteora-ag/dlmm";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  BotConfig,
  PoolMeta,
  UserMeteoraSettings,
  getProfilePools,
  sleep,
} from "./config";

export interface PoolMetrics {
  tvlUsd: number;
  feeTvl1hPct: number;
  feeTvl4hPct: number;
  feeTvl24hPct: number;
  freshDailyPct: number;
  effectiveDailyPct: number;
  flowDecayed: boolean;
  blacklisted: boolean;
}

export interface PoolCandidate {
  address: string;
  meta: PoolMeta;
  tvlUsd: number;
  feeTvl24hPct: number;
  freshDailyPct: number;
  effectiveDailyPct: number;
}

export async function fetchPoolMetrics(addr: string): Promise<PoolMetrics | null> {
  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${addr}`, {
      headers: { "User-Agent": "MeteoraDualBot/2.2" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    const ftr = data.fee_tvl_ratio || {};
    const feeTvl1hPct = Number(ftr["1h"] || 0);
    const feeTvl4hPct = Number(ftr["4h"] || 0);
    const feeTvl24hPct = Number(ftr["24h"] || 0);
    const dailyFrom1h = feeTvl1hPct * 24;
    const dailyFrom4h = feeTvl4hPct * 6;
    const freshDailyPct = Math.max(dailyFrom1h, dailyFrom4h);
    const flowDecayed = feeTvl24hPct > 0.05 && freshDailyPct < feeTvl24hPct * 0.25;
    const effectiveDailyPct = flowDecayed
      ? freshDailyPct
      : Math.min(feeTvl24hPct, freshDailyPct * 1.5);

    return {
      tvlUsd: Number(data.tvl || 0),
      feeTvl1hPct,
      feeTvl4hPct,
      feeTvl24hPct,
      freshDailyPct,
      effectiveDailyPct,
      flowDecayed,
      blacklisted: Boolean(data.is_blacklisted),
    };
  } catch {
    return null;
  }
}

/**
 * Selects the best user-enabled Meteora DLMM pool for the profile that can be entered
 * WITHOUT ANY TOKEN SWAP using the asset currently available on the wallet.
 * Ranks by effectiveDailyPct (1h/4h/24h persistence) and filters by settings.min_tvl_usd.
 */
export async function pickBestWhitelistedPool(
  connection: Connection,
  cfg: BotConfig,
  settings: UserMeteoraSettings,
  availableAsset: "SOL_AND_USDC" | "USDC_ONLY" | "SOL_ONLY",
  excludePools: Set<string> = new Set()
): Promise<{ address: PublicKey; meta: PoolMeta; reason: string; feeTvl24hPct: number } | null> {
  const allowedPools = getProfilePools(cfg.profile);
  const enabledSet = new Set(settings.enabled_pools);

  const openPairs = new Set<string>();
  for (const ex of excludePools) {
    const m = allowedPools[ex];
    if (m) openPairs.add(m.pairKey);
  }

  const eligible = Object.entries(allowedPools).filter(([addr, meta]) => {
    if (!enabledSet.has(meta.pairKey)) return false;
    if (excludePools.has(addr)) return false;
    if (openPairs.has(meta.pairKey)) return false;
    if (availableAsset === "SOL_AND_USDC") {
      return meta.xSymbol === "SOL" && meta.ySymbol === "USDC";
    }
    if (availableAsset === "USDC_ONLY") {
      return meta.ySymbol === "USDC";
    }
    return meta.xSymbol === "SOL" || meta.ySymbol === "SOL";
  });

  if (eligible.length === 0) return null;

  const scored: PoolCandidate[] = [];
  for (const [addr, meta] of eligible) {
    const m = await fetchPoolMetrics(addr);
    await sleep(150);
    if (!m || m.blacklisted) continue;
    if (m.tvlUsd < settings.min_tvl_usd) continue;
    scored.push({
      address: addr,
      meta,
      tvlUsd: m.tvlUsd,
      feeTvl24hPct: m.feeTvl24hPct,
      freshDailyPct: m.freshDailyPct,
      effectiveDailyPct: m.effectiveDailyPct,
    });
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => b.effectiveDailyPct - a.effectiveDailyPct);

  // Sleeping-pool guard: if >= 1 pool is already open, require min_fee_tvl_24h_pct on effectiveDailyPct
  const minThreshold =
    excludePools.size > 0 && settings.enabled_pools.length > 1
      ? settings.min_fee_tvl_24h_pct
      : 0.03;

  const filtered = scored.filter((c) => c.effectiveDailyPct >= minThreshold);
  const candidates = filtered.length > 0 ? filtered : excludePools.size === 0 ? scored : [];

  for (const cand of candidates) {
    try {
      await sleep(150);
      await DLMM.create(connection, new PublicKey(cand.address));
      return {
        address: new PublicKey(cand.address),
        meta: cand.meta,
        feeTvl24hPct: cand.effectiveDailyPct,
        reason: `${cand.meta.label} (${cand.feeTvl24hPct.toFixed(2)}%/24ч, сейчас ~${cand.freshDailyPct.toFixed(
          2
        )}%/д, TVL $${(cand.tvlUsd / 1e3).toFixed(0)}k)`,
      };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Smart Rotation check: checks if another user-enabled pool (compatible with SOL or USDC
 * without swaps) yields >= rotation_ratio times more than the currently open pool.
 */
export async function findBetterRotationTarget(
  cfg: BotConfig,
  currentPoolAddr: string,
  settings: UserMeteoraSettings,
  openPoolAddrs: Set<string>,
  dominantAssetAfterClose: "SOL" | "USDC" | "OTHER"
): Promise<{
  currentFeePct: number;
  targetAddr: string;
  targetMeta: PoolMeta;
  targetFeePct: number;
} | null> {
  if (settings.allocation_mode !== "smart_rotation") return null;
  if (settings.enabled_pools.length < 2) return null;
  if (dominantAssetAfterClose === "OTHER") return null;

  const allowedPools = getProfilePools(cfg.profile);
  const curMetrics = await fetchPoolMetrics(currentPoolAddr);
  if (!curMetrics) return null;

  const enabledSet = new Set(settings.enabled_pools);
  const openPairs = new Set<string>();
  for (const addr of openPoolAddrs) {
    const m = allowedPools[addr];
    if (m) openPairs.add(m.pairKey);
  }

  let best: { addr: string; meta: PoolMeta; feePct: number } | null = null;
  for (const [addr, meta] of Object.entries(allowedPools)) {
    if (!enabledSet.has(meta.pairKey)) continue;
    if (addr === currentPoolAddr || openPairs.has(meta.pairKey)) continue;
    const compatible =
      dominantAssetAfterClose === "USDC"
        ? meta.ySymbol === "USDC"
        : meta.xSymbol === "SOL" || meta.ySymbol === "SOL";
    if (!compatible) continue;

    const m = await fetchPoolMetrics(addr);
    await sleep(150);
    if (!m || m.blacklisted || m.tvlUsd < settings.min_tvl_usd) continue;
    if (!best || m.effectiveDailyPct > best.feePct) {
      best = { addr, meta, feePct: m.effectiveDailyPct };
    }
  }

  if (!best) return null;
  const baseFee = Math.max(curMetrics.effectiveDailyPct, 0.05);
  if (
    best.feePct >= settings.min_fee_tvl_24h_pct &&
    best.feePct >= baseFee * settings.rotation_ratio
  ) {
    return {
      currentFeePct: curMetrics.effectiveDailyPct,
      targetAddr: best.addr,
      targetMeta: best.meta,
      targetFeePct: best.feePct,
    };
  }
  return null;
}
