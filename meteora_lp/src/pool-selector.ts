import DLMM from "@meteora-ag/dlmm";
import { Connection, PublicKey } from "@solana/web3.js";
import { ALLOWED_POOLS, BotConfig, PoolMeta, UserMeteoraSettings } from "./config";

export interface PoolCandidate {
  address: string;
  meta: PoolMeta;
  tvlUsd: number;
  feeTvl24hPct: number;
}

export async function fetchPoolMetrics(
  addr: string
): Promise<{ tvlUsd: number; feeTvl24hPct: number; blacklisted: boolean } | null> {
  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${addr}`, {
      headers: { "User-Agent": "MoneyClub-MeteoraLP/1.1" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    return {
      tvlUsd: Number(data.tvl || 0),
      feeTvl24hPct: Number((data.fee_tvl_ratio || {})["24h"] || 0),
      blacklisted: Boolean(data.is_blacklisted),
    };
  } catch {
    return null;
  }
}

/**
 * Selects the best user-enabled conservative Meteora DLMM pool that can be entered
 * WITHOUT ANY TOKEN SWAP using the asset currently available on the wallet.
 * Respects user pool checkboxes (settings.enabled_pools) and sleeping-pool threshold.
 */
export async function pickBestWhitelistedPool(
  connection: Connection,
  cfg: BotConfig,
  settings: UserMeteoraSettings,
  availableAsset: "SOL_AND_USDC" | "USDC_ONLY" | "SOL_ONLY",
  excludePools: Set<string> = new Set()
): Promise<{ address: PublicKey; meta: PoolMeta; reason: string; feeTvl24hPct: number } | null> {
  const enabledSet = new Set(settings.enabled_pools);

  const openPairs = new Set<string>();
  for (const ex of excludePools) {
    const m = ALLOWED_POOLS[ex];
    if (m) openPairs.add(m.pairKey);
  }

  // If user selected only 1 pair, allow re-entering/adding to it only if not already excluded
  const eligible = Object.entries(ALLOWED_POOLS).filter(([addr, meta]) => {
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
    if (!m || m.blacklisted) continue;
    if (m.tvlUsd < 80_000) continue;
    scored.push({ address: addr, meta, tvlUsd: m.tvlUsd, feeTvl24hPct: m.feeTvl24hPct });
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => b.feeTvl24hPct - a.feeTvl24hPct);

  // Sleeping-pool guard: if we already hold >= 1 open pool, skip sleepy pools below threshold
  const minThreshold =
    excludePools.size > 0 && settings.enabled_pools.length > 1
      ? settings.min_fee_tvl_24h_pct
      : 0.03;

  const filtered = scored.filter((c) => c.feeTvl24hPct >= minThreshold);
  const candidates = filtered.length > 0 ? filtered : excludePools.size === 0 ? scored : [];

  for (const cand of candidates) {
    try {
      await DLMM.create(connection, new PublicKey(cand.address));
      return {
        address: new PublicKey(cand.address),
        meta: cand.meta,
        feeTvl24hPct: cand.feeTvl24hPct,
        reason: `${cand.meta.label} (${cand.feeTvl24hPct.toFixed(2)}%/день, TVL $${(
          cand.tvlUsd / 1e6
        ).toFixed(2)}M)`,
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

  const curMetrics = await fetchPoolMetrics(currentPoolAddr);
  if (!curMetrics) return null;

  const enabledSet = new Set(settings.enabled_pools);
  const openPairs = new Set<string>();
  for (const addr of openPoolAddrs) {
    const m = ALLOWED_POOLS[addr];
    if (m) openPairs.add(m.pairKey);
  }

  let best: { addr: string; meta: PoolMeta; feePct: number } | null = null;
  for (const [addr, meta] of Object.entries(ALLOWED_POOLS)) {
    if (!enabledSet.has(meta.pairKey)) continue;
    if (addr === currentPoolAddr || openPairs.has(meta.pairKey)) continue;
    const compatible =
      dominantAssetAfterClose === "USDC"
        ? meta.ySymbol === "USDC"
        : meta.xSymbol === "SOL" || meta.ySymbol === "SOL";
    if (!compatible) continue;

    const m = await fetchPoolMetrics(addr);
    if (!m || m.blacklisted || m.tvlUsd < 80_000) continue;
    if (!best || m.feeTvl24hPct > best.feePct) {
      best = { addr, meta, feePct: m.feeTvl24hPct };
    }
  }

  if (!best) return null;
  const baseFee = Math.max(curMetrics.feeTvl24hPct, 0.05);
  if (
    best.feePct >= settings.min_fee_tvl_24h_pct &&
    best.feePct >= baseFee * settings.rotation_ratio
  ) {
    return {
      currentFeePct: curMetrics.feeTvl24hPct,
      targetAddr: best.addr,
      targetMeta: best.meta,
      targetFeePct: best.feePct,
    };
  }
  return null;
}
