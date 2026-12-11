import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { getAssociatedTokenAddress, getAccount } from "@solana/spl-token";

// Load shared MoneyClub .env from repository root
export const ROOT_DIR = path.resolve(__dirname, "..", "..");
export const LOG_DIR = path.join(ROOT_DIR, "logs");
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const SOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");

export const DIRECT_TOKEN_MINTS: Record<
  string,
  { mint: PublicKey; decimals: number; poolAddress: string }
> = {
  cbBTC: {
    mint: new PublicKey("cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij"),
    decimals: 8,
    poolAddress: "7ubS3GccjhQY99AYNKXjNJqnXjaokEdfdV915xnCb96r",
  },
  WBTC: {
    mint: new PublicKey("3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh"),
    decimals: 8,
    poolAddress: "4kdxjt8pKEW4qV4ji4HANixwswDJw3Egn8L4x2BEWQqT",
  },
  JLP: {
    mint: new PublicKey("27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4"),
    decimals: 6,
    poolAddress: "8e8EiakqpXzeJoZ1h5ZrTSN6SsXXukP2JN2E9N6cFwKm",
  },
  JUP: {
    mint: new PublicKey("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"),
    decimals: 6,
    poolAddress: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg",
  },
};

export interface PoolMeta {
  label: string;
  pairKey: string;
  xSymbol: string;
  ySymbol: string;
  xDecimals: number;
  yDecimals: number;
  binStep: number;
}

/**
 * STRICT CONSERVATIVE WHITELIST ONLY.
 * 5 established blue-chip pairs on Solana Meteora DLMM (strictly 1 position per pair).
 * Bot CANNOT interact with any pool outside this hardcoded list.
 */
export const ALLOWED_POOLS: Record<string, PoolMeta> = {
  BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y: {
    label: "SOL-USDC (binStep=10, 0.1% fee)",
    pairKey: "SOL-USDC",
    xSymbol: "SOL",
    ySymbol: "USDC",
    xDecimals: 9,
    yDecimals: 6,
    binStep: 10,
  },
  BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh: {
    label: "SOL-USDC (binStep=20, 0.2% fee)",
    pairKey: "SOL-USDC",
    xSymbol: "SOL",
    ySymbol: "USDC",
    xDecimals: 9,
    yDecimals: 6,
    binStep: 20,
  },
  "7ubS3GccjhQY99AYNKXjNJqnXjaokEdfdV915xnCb96r": {
    label: "cbBTC-USDC (binStep=4, 0.04% fee)",
    pairKey: "cbBTC-USDC",
    xSymbol: "cbBTC",
    ySymbol: "USDC",
    xDecimals: 8,
    yDecimals: 6,
    binStep: 4,
  },
  "4kdxjt8pKEW4qV4ji4HANixwswDJw3Egn8L4x2BEWQqT": {
    label: "WBTC-SOL (binStep=5, 0.03% fee)",
    pairKey: "WBTC-SOL",
    xSymbol: "WBTC",
    ySymbol: "SOL",
    xDecimals: 8,
    yDecimals: 9,
    binStep: 5,
  },
  "8e8EiakqpXzeJoZ1h5ZrTSN6SsXXukP2JN2E9N6cFwKm": {
    label: "JLP-SOL (binStep=50, 0.1% fee)",
    pairKey: "JLP-SOL",
    xSymbol: "JLP",
    ySymbol: "SOL",
    xDecimals: 6,
    yDecimals: 9,
    binStep: 50,
  },
  C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg: {
    label: "JUP-SOL (binStep=80, 0.15% fee)",
    pairKey: "JUP-SOL",
    xSymbol: "JUP",
    ySymbol: "SOL",
    xDecimals: 6,
    yDecimals: 9,
    binStep: 80,
  },
};

export const ALL_CONSERVATIVE_PAIRS = [
  "SOL-USDC",
  "cbBTC-USDC",
  "WBTC-SOL",
  "JLP-SOL",
  "JUP-SOL",
] as const;

export type AllocationMode = "smart_rotation" | "parallel";

export interface UserMeteoraSettings {
  enabled_pools: string[];
  allocation_mode: AllocationMode;
  min_fee_tvl_24h_pct: number;
  rotation_ratio: number;
  rotation_cooldown_hours: number;
}

const SETTINGS_PATH = path.join(LOG_DIR, "meteora_settings.json");

export function loadUserSettings(): UserMeteoraSettings {
  const defaults: UserMeteoraSettings = {
    enabled_pools: [...ALL_CONSERVATIVE_PAIRS],
    allocation_mode: "smart_rotation",
    min_fee_tvl_24h_pct: 0.25,
    rotation_ratio: 2.0,
    rotation_cooldown_hours: 24,
  };
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf-8"));
    const allowedSet = new Set<string>(ALL_CONSERVATIVE_PAIRS);
    const picked = Array.isArray(raw.enabled_pools)
      ? raw.enabled_pools.filter((p: any) => typeof p === "string" && allowedSet.has(p))
      : defaults.enabled_pools;
    const mode: AllocationMode =
      raw.allocation_mode === "parallel" ? "parallel" : "smart_rotation";
    return {
      enabled_pools: picked.length > 0 ? picked : [...ALL_CONSERVATIVE_PAIRS],
      allocation_mode: mode,
      min_fee_tvl_24h_pct: Math.max(0.03, Number(raw.min_fee_tvl_24h_pct ?? 0.25)),
      rotation_ratio: Math.max(1.3, Number(raw.rotation_ratio ?? 2.0)),
      rotation_cooldown_hours: Math.max(6, Number(raw.rotation_cooldown_hours ?? 24)),
    };
  } catch {
    return defaults;
  }
}

export interface BotConfig {
  privateKey: string;
  rpcUrl: string;
  dryRun: boolean;
  defaultPoolAddress: PublicKey;
  autoSelectPool: boolean;
  maxPoolsOverride: number | null;
  minDeployPerPositionUsd: number;
  minSolReserve: number;
  rangeBinsEachSide: number;
  outOfRangeWaitMinutes: number;
  rebalanceCooldownHours: number;
  claimFeesMinUsd: number;
  pollIntervalSeconds: number;
  dailyStopLossPct: number;
  telegramToken: string;
  telegramChatId: string;
}

export function recommendedMaxPools(totalCapitalUsd: number): number {
  if (totalCapitalUsd >= 300) return 3;
  if (totalCapitalUsd >= 90) return 2;
  return 1;
}

export function parseKeypair(rawKey: string): Keypair {
  const cleaned = rawKey.trim();
  if (!cleaned) {
    throw new Error(
      "METEORA_PRIVATE_KEY пустой. Введите ключ в меню: moneyclub -> Настройки -> Ключи."
    );
  }
  if (cleaned.startsWith("[")) {
    const arr = JSON.parse(cleaned) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  }
  const bytes = bs58.decode(cleaned);
  return Keypair.fromSecretKey(bytes);
}

export function loadConfig(): BotConfig {
  const defaultAddr = (
    process.env.METEORA_POOL_ADDRESS || "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y"
  ).trim();
  if (!ALLOWED_POOLS[defaultAddr]) {
    throw new Error(
      `SAFETY LOCK: Пул ${defaultAddr} не входит в консервативный белый список Meteora.`
    );
  }

  const maxPoolsEnv = process.env.METEORA_MAX_POOLS;
  const maxPoolsOverride =
    maxPoolsEnv && Number(maxPoolsEnv) >= 1
      ? Math.min(5, Math.max(1, Math.floor(Number(maxPoolsEnv))))
      : null;

  return {
    privateKey: (process.env.METEORA_PRIVATE_KEY || "").trim(),
    rpcUrl: (process.env.METEORA_RPC_URL || "https://api.mainnet-beta.solana.com").trim(),
    dryRun: (process.env.METEORA_DRY_RUN || "false").toLowerCase() === "true",
    defaultPoolAddress: new PublicKey(defaultAddr),
    autoSelectPool: (process.env.METEORA_AUTO_SELECT || "true").toLowerCase() !== "false",
    maxPoolsOverride,
    minDeployPerPositionUsd: Math.max(15, Number(process.env.METEORA_MIN_POSITION_USD || "25")),
    minSolReserve: Math.max(0.10, Number(process.env.METEORA_MIN_SOL_RESERVE || "0.12")),
    rangeBinsEachSide: Math.min(34, Math.max(10, Number(process.env.METEORA_RANGE_BINS || "34"))),
    outOfRangeWaitMinutes: Math.max(
      15,
      Number(process.env.METEORA_OUT_OF_RANGE_WAIT_MIN || "210")
    ),
    rebalanceCooldownHours: Math.max(
      1,
      Number(process.env.METEORA_REBALANCE_COOLDOWN_H || "6")
    ),
    claimFeesMinUsd: Math.max(0.5, Number(process.env.METEORA_CLAIM_MIN_USD || "1.0")),
    pollIntervalSeconds: Math.max(60, Number(process.env.METEORA_POLL_SEC || "300")),
    dailyStopLossPct: Math.max(3, Number(process.env.METEORA_STOP_LOSS_PCT || "8")),
    telegramToken: (process.env.TELEGRAM_BOT_TOKEN || "").trim(),
    telegramChatId: (process.env.TELEGRAM_CHAT_ID || "").trim(),
  };
}

export async function getWalletBalances(
  connection: Connection,
  owner: PublicKey
): Promise<{ sol: number; usdc: number; tokens: Record<string, number> }> {
  const lamports = await connection.getBalance(owner, "confirmed");
  const sol = lamports / LAMPORTS_PER_SOL;
  let usdc = 0;
  try {
    const ata = await getAssociatedTokenAddress(USDC_MINT, owner);
    const acc = await getAccount(connection, ata, "confirmed");
    usdc = Number(acc.amount) / 1e6;
  } catch {
    usdc = 0;
  }
  const tokens: Record<string, number> = {};
  for (const [sym, info] of Object.entries(DIRECT_TOKEN_MINTS)) {
    try {
      const ata = await getAssociatedTokenAddress(info.mint, owner);
      const acc = await getAccount(connection, ata, "confirmed");
      tokens[sym] = Number(acc.amount) / 10 ** info.decimals;
    } catch {
      tokens[sym] = 0;
    }
  }
  return { sol, usdc, tokens };
}

export interface PoolTrackState {
  outOfRangeSince: number | null;
  lastRebalanceAt: number;
}

export interface LivePositionSnapshot {
  poolAddress: string;
  pair: string;
  label: string;
  lpUsd: number;
  unclaimedUsd: number;
  inRange: boolean;
  binRange: string;
  activeBinId: number;
  outOfRangeMinutes: number;
}

export interface BotState {
  mode: "live" | "dry_run";
  walletAddress: string;
  updatedAt: number;
  solPriceUsd: number;
  walletSol: number;
  walletUsdc: number;
  walletFreeUsd: number;
  lpUsd: number;
  unclaimedUsd: number;
  totalUsd: number;
  hodlAnchorSol: number;
  hodlAnchorUsdc: number;
  hodlUsd: number;
  totalFeesClaimedUsd: number;
  totalGasSol: number;
  rebalancesCount: number;
  rotationsCount: number;
  lastRotationAt: number;
  maxPoolsTarget: number;
  stopLossTriggered: boolean;
  dayAnchorUtc: string;
  dayStartEquityUsd: number;
  lastDailyReportUtc: string;
  activePoolAddress?: string;
  pools: Record<string, PoolTrackState>;
  positions: LivePositionSnapshot[];
  lastError: string;
}

const STATE_PATH = path.join(LOG_DIR, "meteora_live_state.json");

export function loadState(): BotState {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
    return {
      mode: raw.mode || "live",
      walletAddress: raw.walletAddress || "",
      updatedAt: Number(raw.updatedAt || 0),
      solPriceUsd: Number(raw.solPriceUsd || 0),
      walletSol: Number(raw.walletSol || 0),
      walletUsdc: Number(raw.walletUsdc || 0),
      walletFreeUsd: Number(raw.walletFreeUsd || 0),
      lpUsd: Number(raw.lpUsd || 0),
      unclaimedUsd: Number(raw.unclaimedUsd || 0),
      totalUsd: Number(raw.totalUsd || 0),
      hodlAnchorSol: Number(raw.hodlAnchorSol || 0),
      hodlAnchorUsdc: Number(raw.hodlAnchorUsdc || 0),
      hodlUsd: Number(raw.hodlUsd || 0),
      totalFeesClaimedUsd: Number(raw.totalFeesClaimedUsd || 0),
      totalGasSol: Number(raw.totalGasSol || 0),
      rebalancesCount: Number(raw.rebalancesCount || 0),
      rotationsCount: Number(raw.rotationsCount || 0),
      lastRotationAt: Number(raw.lastRotationAt || 0),
      maxPoolsTarget: Number(raw.maxPoolsTarget || 1),
      stopLossTriggered: Boolean(raw.stopLossTriggered),
      dayAnchorUtc: raw.dayAnchorUtc || "",
      dayStartEquityUsd: Number(raw.dayStartEquityUsd || 0),
      lastDailyReportUtc: raw.lastDailyReportUtc || "",
      activePoolAddress: raw.activePoolAddress,
      pools: raw.pools || {},
      positions: Array.isArray(raw.positions) ? raw.positions : [],
      lastError: raw.lastError || "",
    };
  } catch {
    return {
      mode: "live",
      walletAddress: "",
      updatedAt: 0,
      solPriceUsd: 0,
      walletSol: 0,
      walletUsdc: 0,
      walletFreeUsd: 0,
      lpUsd: 0,
      unclaimedUsd: 0,
      totalUsd: 0,
      hodlAnchorSol: 0,
      hodlAnchorUsdc: 0,
      hodlUsd: 0,
      totalFeesClaimedUsd: 0,
      totalGasSol: 0,
      rebalancesCount: 0,
      rotationsCount: 0,
      lastRotationAt: 0,
      maxPoolsTarget: 1,
      stopLossTriggered: false,
      dayAnchorUtc: "",
      dayStartEquityUsd: 0,
      lastDailyReportUtc: "",
      pools: {},
      positions: [],
      lastError: "",
    };
  }
}

export function saveState(state: BotState): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const tmp = STATE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_PATH);
}
