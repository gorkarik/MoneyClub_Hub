import DLMM from "@meteora-ag/dlmm";
import { Connection, PublicKey } from "@solana/web3.js";
import { ALLOWED_POOLS, BotConfig, PoolMeta } from "./config";

export interface PoolCandidate {
  address: string;
  meta: PoolMeta;
  tvlUsd: number;
  feeTvl24hPct: number;
}

/**
 * Selects the best whitelisted conservative Meteora DLMM pool that can be entered
 * WITHOUT ANY TOKEN SWAP using the asset currently available on the wallet.
 * Enforces strictly 1 position per pair (e.g. never opens two SOL-USDC pools at once).
 */
export async function pickBestWhitelistedPool(
  connection: Connection,
  cfg: BotConfig,
  availableAsset: "SOL_AND_USDC" | "USDC_ONLY" | "SOL_ONLY",
  excludePools: Set<string> = new Set()
): Promise<{ address: PublicKey; meta: PoolMeta; reason: string } | null> {
  const defaultAddr = cfg.defaultPoolAddress.toBase58();
  const defaultMeta = ALLOWED_POOLS[defaultAddr];

  if (!cfg.autoSelectPool) {
    if (excludePools.has(defaultAddr)) return null;
    return {
      address: cfg.defaultPoolAddress,
      meta: defaultMeta,
      reason: `фиксированный пул ${defaultMeta.label}`,
    };
  }

  const openPairs = new Set<string>();
  for (const ex of excludePools) {
    const m = ALLOWED_POOLS[ex];
    if (m) openPairs.add(m.pairKey);
  }

  const eligible = Object.entries(ALLOWED_POOLS).filter(([addr, meta]) => {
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
    try {
      const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${addr}`, {
        headers: { "User-Agent": "MoneyClub-MeteoraLP/1.0" },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as any;
      if (data.is_blacklisted) continue;
      const tvlUsd = Number(data.tvl || 0);
      const feeTvl24hPct = Number((data.fee_tvl_ratio || {})["24h"] || 0);
      if (tvlUsd < 150_000 || feeTvl24hPct <= 0.03) continue;
      scored.push({ address: addr, meta, tvlUsd, feeTvl24hPct });
    } catch {
      // skip pool on transient API timeout
    }
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => b.feeTvl24hPct - a.feeTvl24hPct);
  for (const cand of scored) {
    try {
      await DLMM.create(connection, new PublicKey(cand.address));
      return {
        address: new PublicKey(cand.address),
        meta: cand.meta,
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
