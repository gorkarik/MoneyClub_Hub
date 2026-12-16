import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  getAccount,
  TokenAccountNotFoundError,
  TokenInvalidAccountOwnerError,
} from "@solana/spl-token";

export const ROOT_DIR = path.resolve(__dirname, "..", "..");
// Load base .env if present; per-profile .env.<profile> and .env.tg are loaded in loadConfig()
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export type BotProfile = "conservative" | "rwa";

export function resolveProfile(argv: string[] = process.argv): BotProfile {
  const idx = argv.indexOf("--profile");
  const raw = (idx >= 0 && argv[idx + 1] ? argv[idx + 1] : process.env.BOT_PROFILE || "").trim().toLowerCase();
  if (raw === "conservative" || raw === "rwa") {
    return raw;
  }
  if (!raw) {
    throw new Error("SAFETY LOCK: Не указан профиль (--profile conservative|rwa или BOT_PROFILE).");
  }
  throw new Error(`SAFETY LOCK: Неизвестный профиль "${raw}". Допустимы только conservative или rwa.`);
}

export function getDataDir(profile: BotProfile): string {
  return path.join(ROOT_DIR, "logs", "meteora", profile);
}

export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const SOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
export const SOL_USDC_REF_POOL = "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y";

export interface DirectTokenMeta {
  mint: PublicKey;
  decimals: number;
  poolAddress: string;
}

export interface PoolMeta {
  label: string;
  pairKey: string;
  xSymbol: string;
  ySymbol: string;
  xDecimals: number;
  yDecimals: number;
  binStep: number;
}

export const CONSERVATIVE_POOLS: Record<string, PoolMeta> = {
  "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6": {
    label: "SOL-USDC (binStep=4, 0.04% fee)",
    pairKey: "SOL-USDC",
    xSymbol: "SOL",
    ySymbol: "USDC",
    xDecimals: 9,
    yDecimals: 6,
    binStep: 4,
  },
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
  HDhWhQCBrSh9xNWmNtsTi86eWj3yCoEiaRodjgNydo1b: {
    label: "cbBTC-SOL (binStep=2, 0.03% fee)",
    pairKey: "cbBTC-SOL",
    xSymbol: "cbBTC",
    ySymbol: "SOL",
    xDecimals: 8,
    yDecimals: 9,
    binStep: 2,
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

export const RWA_POOLS: Record<string, PoolMeta> = {
  FJs4LN9SpSUW5gdePMbBitncsLfh7ZvE7r4XaVUQ7LXt: {
    label: "ANT-USDC RWA (binStep=2, 0.03% fee)",
    pairKey: "ANT-USDC",
    xSymbol: "ANT",
    ySymbol: "USDC",
    xDecimals: 6,
    yDecimals: 6,
    binStep: 2,
  },
  XcATqTyxC2JCT8mUqC1buEEiBWEpaBUPXg81ErnBvWD: {
    label: "ANT-SOL RWA (binStep=15, 0.15% fee)",
    pairKey: "ANT-SOL",
    xSymbol: "ANT",
    ySymbol: "SOL",
    xDecimals: 6,
    yDecimals: 9,
    binStep: 15,
  },
  "4HTy7aTjPm5PTSEws2yWRDPX6gjWM6sC2dV5mv9u8JsH": {
    label: "OPENAI-USDC RWA (binStep=50, 0.75% fee)",
    pairKey: "OPENAI-USDC",
    xSymbol: "OPENAI",
    ySymbol: "USDC",
    xDecimals: 9,
    yDecimals: 6,
    binStep: 50,
  },
  GukiWrNgWFWiHSy3gqtc3TihKAw2FQczwjoHXruqGMpC: {
    label: "OPENAI-SOL RWA (binStep=20, 0.20% fee)",
    pairKey: "OPENAI-SOL",
    xSymbol: "OPENAI",
    ySymbol: "SOL",
    xDecimals: 9,
    yDecimals: 9,
    binStep: 20,
  },
  "13MEx6gjRadJNUdmToaGSzgeWHLH7FzScUQS9Mc5nYF5": {
    label: "MU-USDC RWA (binStep=20, 0.20% fee)",
    pairKey: "MU-USDC",
    xSymbol: "MU",
    ySymbol: "USDC",
    xDecimals: 6,
    yDecimals: 6,
    binStep: 20,
  },
  "3h9GhSUzozu2eRQ9MCLCeHWYshywm4mqbzPtz2h1zGMF": {
    label: "SPCX-SOL RWA (binStep=10, 0.10% fee)",
    pairKey: "SPCX-SOL",
    xSymbol: "SPCX",
    ySymbol: "SOL",
    xDecimals: 6,
    yDecimals: 9,
    binStep: 10,
  },
  AT2TVoJHLrT2N8c7bvEPp1km8tpjNdtSmeXZPPLBVSGQ: {
    label: "NVDA-USDC RWA (binStep=75, 0.75% fee)",
    pairKey: "NVDA-USDC",
    xSymbol: "NVDA",
    ySymbol: "USDC",
    xDecimals: 6,
    yDecimals: 6,
    binStep: 75,
  },
  CHcTjbnaBMHQFwyA6KpAqgte9GqvnEvWP5jGzDE7e3At: {
    label: "GLDx-SOL RWA (binStep=50, 0.75% fee)",
    pairKey: "GLDx-SOL",
    xSymbol: "GLDx",
    ySymbol: "SOL",
    xDecimals: 8,
    yDecimals: 9,
    binStep: 50,
  },
};

export const CONSERVATIVE_DIRECT_TOKENS: Record<string, DirectTokenMeta> = {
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
};

export const RWA_DIRECT_TOKENS: Record<string, DirectTokenMeta> = {
  ANT: {
    mint: new PublicKey("ANTBTZQ1EUuTxUs3tfeampxdqTWPHmwyJmcWj4xoAyNe"),
    decimals: 6,
    poolAddress: "FJs4LN9SpSUW5gdePMbBitncsLfh7ZvE7r4XaVUQ7LXt",
  },
  OPENAI: {
    mint: new PublicKey("PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF"),
    decimals: 9,
    poolAddress: "4HTy7aTjPm5PTSEws2yWRDPX6gjWM6sC2dV5mv9u8JsH",
  },
  MU: {
    mint: new PublicKey("MUxEsUKSMACyw5fZf68wxf5FLnZVhtU9CwH8uNNGay1"),
    decimals: 6,
    poolAddress: "13MEx6gjRadJNUdmToaGSzgeWHLH7FzScUQS9Mc5nYF5",
  },
  SPCX: {
    mint: new PublicKey("SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb"),
    decimals: 6,
    poolAddress: "3h9GhSUzozu2eRQ9MCLCeHWYshywm4mqbzPtz2h1zGMF",
  },
  NVDA: {
    mint: new PublicKey("NVDAVuiB7hwd3m5Wa1JuHNovPaPG6BH1QNztbKFxNjv"),
    decimals: 6,
    poolAddress: "AT2TVoJHLrT2N8c7bvEPp1km8tpjNdtSmeXZPPLBVSGQ",
  },
  GLDx: {
    mint: new PublicKey("Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re"),
    decimals: 8,
    poolAddress: "CHcTjbnaBMHQFwyA6KpAqgte9GqvnEvWP5jGzDE7e3At",
  },
};

export const CONSERVATIVE_PAIRS = [
  "SOL-USDC",
  "cbBTC-USDC",
  "WBTC-SOL",
  "cbBTC-SOL",
] as const;

export const RWA_PAIRS = [
  "ANT-USDC",
  "ANT-SOL",
  "OPENAI-USDC",
  "OPENAI-SOL",
  "MU-USDC",
  "SPCX-SOL",
  "NVDA-USDC",
  "GLDx-SOL",
] as const;

export function getProfilePools(profile: BotProfile): Record<string, PoolMeta> {
  return profile === "rwa" ? RWA_POOLS : CONSERVATIVE_POOLS;
}

export function getProfileDirectTokens(profile: BotProfile): Record<string, DirectTokenMeta> {
  return profile === "rwa" ? RWA_DIRECT_TOKENS : CONSERVATIVE_DIRECT_TOKENS;
}

export function getProfilePairs(profile: BotProfile): readonly string[] {
  return profile === "rwa" ? RWA_PAIRS : CONSERVATIVE_PAIRS;
}

export function getProfileBadge(profile: BotProfile): string {
  return profile === "rwa" ? "🚀 RWA" : "🛡 Консерв.";
}

export type AllocationMode = "smart_rotation" | "parallel";

export interface UserMeteoraSettings {
  enabled_pools: string[];
  allocation_mode: AllocationMode;
  min_fee_tvl_24h_pct: number;
  min_tvl_usd: number;
  daily_stop_loss_pct: number;
  rotation_ratio: number;
  rotation_cooldown_hours: number;
  pause_entries: boolean;
  max_pool_share_pct: number;
  max_total_deployed_pct: number;
}

export function getDefaultSettings(profile: BotProfile): UserMeteoraSettings {
  if (profile === "rwa") {
    return {
      enabled_pools: [...RWA_PAIRS],
      allocation_mode: "parallel",
      min_fee_tvl_24h_pct: 0.25,
      min_tvl_usd: 40_000,
      daily_stop_loss_pct: 10,
      rotation_ratio: 2.0,
      rotation_cooldown_hours: 24,
      pause_entries: false,
      max_pool_share_pct: 50,
      max_total_deployed_pct: 90,
    };
  }
  return {
    enabled_pools: ["SOL-USDC", "cbBTC-USDC", "cbBTC-SOL", "WBTC-SOL"],
    allocation_mode: "parallel",
    min_fee_tvl_24h_pct: 0.15,
    min_tvl_usd: 80_000,
    daily_stop_loss_pct: 8,
    rotation_ratio: 2.0,
    rotation_cooldown_hours: 24,
    pause_entries: false,
    max_pool_share_pct: 50,
    max_total_deployed_pct: 90,
  };
}

export function loadUserSettings(profile: BotProfile): UserMeteoraSettings {
  const defaults = getDefaultSettings(profile);
  const settingsPath = path.join(getDataDir(profile), "settings.json");
  const allowedSet = new Set<string>(getProfilePairs(profile));
  if (!fs.existsSync(settingsPath)) {
    return defaults;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    const picked = Array.isArray(raw.enabled_pools)
      ? raw.enabled_pools.filter((p: unknown) => typeof p === "string" && allowedSet.has(p))
      : [];
    const mode: AllocationMode =
      raw.allocation_mode === "smart_rotation" ? "smart_rotation" : "parallel";
    return {
      // Fail-safe: respect explicit empty list (never silently re-enable all pools)
      enabled_pools: picked,
      allocation_mode: mode,
      min_fee_tvl_24h_pct: Math.max(0.03, Number(raw.min_fee_tvl_24h_pct ?? defaults.min_fee_tvl_24h_pct)),
      min_tvl_usd: Math.max(15_000, Number(raw.min_tvl_usd ?? defaults.min_tvl_usd)),
      daily_stop_loss_pct: Math.max(3, Number(raw.daily_stop_loss_pct ?? defaults.daily_stop_loss_pct)),
      rotation_ratio: Math.max(1.3, Number(raw.rotation_ratio ?? defaults.rotation_ratio)),
      rotation_cooldown_hours: Math.max(6, Number(raw.rotation_cooldown_hours ?? defaults.rotation_cooldown_hours)),
      pause_entries: Boolean(raw.pause_entries),
      max_pool_share_pct: Math.min(90, Math.max(20, Number(raw.max_pool_share_pct ?? defaults.max_pool_share_pct))),
      max_total_deployed_pct: Math.min(98, Math.max(30, Number(raw.max_total_deployed_pct ?? defaults.max_total_deployed_pct))),
    };
  } catch (e: any) {
    console.error(`[${profile.toUpperCase()}] SAFETY LOCK: settings.json повреждён (${e?.message || e}). Новые входы отключены.`);
    return { ...defaults, enabled_pools: [], pause_entries: true };
  }
}

export interface BotConfig {
  profile: BotProfile;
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
  startDelaySec: number;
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
    throw new Error("Приватный ключ Solana не задан в .env");
  }
  if (cleaned.startsWith("[")) {
    const arr = JSON.parse(cleaned) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  }
  return Keypair.fromSecretKey(bs58.decode(cleaned));
}

export function loadConfig(profile: BotProfile): BotConfig {
  // Load optional isolated per-profile env (.env.<profile>) and .env.tg
  const profileEnvPath = path.join(ROOT_DIR, `.env.${profile}`);
  const tgEnvPath = path.join(ROOT_DIR, ".env.tg");
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") merged[k] = v;
  }
  if (fs.existsSync(profileEnvPath)) {
    Object.assign(merged, dotenv.parse(fs.readFileSync(profileEnvPath, "utf-8")));
  }
  if (fs.existsSync(tgEnvPath)) {
    const rawTg = fs.readFileSync(tgEnvPath, "utf-8").trim();
    if (rawTg.startsWith("{")) {
      const j = JSON.parse(rawTg);
      if (j.token) merged.TELEGRAM_BOT_TOKEN = String(j.token);
      if (j.owner) merged.TELEGRAM_CHAT_ID = String(j.owner);
    } else {
      Object.assign(merged, dotenv.parse(rawTg));
    }
  }

  const pools = getProfilePools(profile);
  const defaultAddr =
    profile === "rwa"
      ? "XcATqTyxC2JCT8mUqC1buEEiBWEpaBUPXg81ErnBvWD"
      : SOL_USDC_REF_POOL;
  if (!pools[defaultAddr]) {
    throw new Error(`SAFETY LOCK: Пул ${defaultAddr} отсутствует в реестре ${profile}.`);
  }

  const privateKey =
    profile === "rwa"
      ? (merged.METEORA_RWA_PRIVATE_KEY || merged.PRIVATE_KEY || "").trim()
      : (merged.METEORA_CONSERVATIVE_PRIVATE_KEY || merged.METEORA_PRIVATE_KEY || merged.PRIVATE_KEY || "").trim();

  // Optional expected wallet verification to prevent cross-profile key mixup
  const expectedWallet = (
    profile === "rwa"
      ? merged.METEORA_RWA_WALLET || merged.WALLET || ""
      : merged.METEORA_CONSERVATIVE_WALLET || merged.WALLET || ""
  ).trim();
  if (expectedWallet && privateKey) {
    const actualWallet = parseKeypair(privateKey).publicKey.toBase58();
    if (actualWallet !== expectedWallet) {
      throw new Error(
        `SAFETY LOCK: Приватный ключ (${actualWallet}) не совпадает с ожидаемым кошельком профиля ${profile} (${expectedWallet}).`
      );
    }
  }

  const maxPoolsEnv = merged.METEORA_MAX_POOLS;
  const maxPoolsOverride =
    maxPoolsEnv && Number(maxPoolsEnv) >= 1
      ? Math.min(6, Math.max(1, Math.floor(Number(maxPoolsEnv))))
      : null;

  // Fail-safe: DRY_RUN is true by default unless METEORA_DRY_RUN is explicitly "false"
  const rawDryRun = (merged.METEORA_DRY_RUN ?? "true").trim().toLowerCase();
  const dryRun = rawDryRun !== "false";

  return {
    profile,
    privateKey,
    rpcUrl: (merged.METEORA_RPC_URL || merged.RPC_URL || "").trim(),
    dryRun,
    defaultPoolAddress: new PublicKey(defaultAddr),
    autoSelectPool: (merged.METEORA_AUTO_SELECT || "true").toLowerCase() !== "false",
    maxPoolsOverride,
    minDeployPerPositionUsd: Math.max(15, Number(merged.METEORA_MIN_POSITION_USD || "25")),
    minSolReserve: Math.max(0.10, Number(merged.METEORA_MIN_SOL_RESERVE || "0.12")),
    rangeBinsEachSide: Math.min(34, Math.max(10, Number(merged.METEORA_RANGE_BINS || "34"))),
    outOfRangeWaitMinutes: Math.max(15, Number(merged.METEORA_OUT_OF_RANGE_WAIT_MIN || "210")),
    rebalanceCooldownHours: Math.max(1, Number(merged.METEORA_REBALANCE_COOLDOWN_H || "6")),
    claimFeesMinUsd: Math.max(0.5, Number(merged.METEORA_CLAIM_MIN_USD || "1.0")),
    pollIntervalSeconds: Math.max(60, Number(merged.METEORA_POLL_SEC || "300")),
    dailyStopLossPct: Math.max(
      3,
      Number(merged.METEORA_STOP_LOSS_PCT || (profile === "rwa" ? "10" : "8"))
    ),
    startDelaySec: Math.max(0, Number(merged.BOT_START_DELAY_SEC || "0")),
    telegramToken: (merged.TELEGRAM_BOT_TOKEN || "").trim(),
    telegramChatId: (merged.TELEGRAM_CHAT_ID || "").trim(),
  };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isMissingTokenAccountError(err: unknown): boolean {
  if (err instanceof TokenAccountNotFoundError || err instanceof TokenInvalidAccountOwnerError) {
    return true;
  }
  const name = (err as any)?.name || "";
  return name === "TokenAccountNotFoundError" || name === "TokenInvalidAccountOwnerError";
}

export async function getWalletBalances(
  connection: Connection,
  owner: PublicKey,
  profile: BotProfile
): Promise<{ sol: number; usdc: number; tokens: Record<string, number> }> {
  const lamports = await connection.getBalance(owner, "confirmed");
  const sol = lamports / LAMPORTS_PER_SOL;
  await sleep(150);
  let usdc = 0;
  try {
    const ata = await getAssociatedTokenAddress(USDC_MINT, owner);
    const acc = await getAccount(connection, ata, "confirmed");
    usdc = Number(acc.amount) / 1e6;
  } catch (err) {
    if (isMissingTokenAccountError(err)) {
      usdc = 0;
    } else {
      throw err;
    }
  }
  const tokens: Record<string, number> = {};
  const directMints = getProfileDirectTokens(profile);
  for (const [sym, info] of Object.entries(directMints)) {
    await sleep(150);
    try {
      const ata = await getAssociatedTokenAddress(info.mint, owner);
      const acc = await getAccount(connection, ata, "confirmed");
      tokens[sym] = Number(acc.amount) / 10 ** info.decimals;
    } catch (err) {
      if (isMissingTokenAccountError(err)) {
        tokens[sym] = 0;
      } else {
        throw err;
      }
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
  priceLow?: number;
  priceHigh?: number;
  currentPrice?: number;
  xSymbol?: string;
  ySymbol?: string;
  xAmount?: number;
  yAmount?: number;
  positionCount?: number;
}

export interface BotState {
  profile: BotProfile;
  mode: "live" | "dry_run";
  walletAddress: string;
  updatedAt: number;
  solPriceUsd: number;
  btcPriceUsd: number;
  walletSol: number;
  walletUsdc: number;
  walletTokens: Record<string, number>;
  walletFreeUsd: number;
  lpUsd: number;
  unclaimedUsd: number;
  totalUsd: number;
  hodlAnchorSol: number;
  hodlAnchorUsdc: number;
  hodlUsd: number;
  hodlBtcUnits: number;
  hodlUsdcUsd: number;
  hodlBasket: Record<string, number>;
  netDepositsUsd: number;
  prevAssets: Record<string, number>;
  prevPrices: Record<string, number>;
  totalFeesClaimedUsd: number;
  lpQualityPct: number | null;
  totalGasSol: number;
  rebalancesCount: number;
  rotationsCount: number;
  lastRotationAt: number;
  maxPoolsTarget: number;
  stopLossTriggered: boolean;
  entriesPaused: boolean;
  dayAnchorUtc: string;
  dayStartEquityUsd: number;
  lastDailyReportUtc: string;
  lastFeeDigestAt: number;
  pendingFeeDigestUsd: number;
  pendingFeeDigestCount: number;
  pendingFeeDigestByPool: Record<string, number>;
  activePoolAddress?: string;
  pools: Record<string, PoolTrackState>;
  positions: LivePositionSnapshot[];
  lastError: string;
}

export function loadState(profile: BotProfile): BotState {
  const statePath = path.join(getDataDir(profile), "state.json");
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf-8"));
    return {
      profile,
      mode: raw.mode || "live",
      walletAddress: raw.walletAddress || "",
      updatedAt: Number(raw.updatedAt || 0),
      solPriceUsd: Number(raw.solPriceUsd || 0),
      btcPriceUsd: Number(raw.btcPriceUsd || 0),
      walletSol: Number(raw.walletSol || 0),
      walletUsdc: Number(raw.walletUsdc || 0),
      walletTokens: raw.walletTokens && typeof raw.walletTokens === "object" ? raw.walletTokens : {},
      walletFreeUsd: Number(raw.walletFreeUsd || 0),
      lpUsd: Number(raw.lpUsd || 0),
      unclaimedUsd: Number(raw.unclaimedUsd || 0),
      totalUsd: Number(raw.totalUsd || 0),
      hodlAnchorSol: Number(raw.hodlAnchorSol || 0),
      hodlAnchorUsdc: Number(raw.hodlAnchorUsdc || 0),
      hodlUsd: Number(raw.hodlUsd || 0),
      hodlBtcUnits: Number(raw.hodlBtcUnits || 0),
      hodlUsdcUsd: Number(raw.hodlUsdcUsd || 0),
      hodlBasket: raw.hodlBasket && typeof raw.hodlBasket === "object" ? raw.hodlBasket : {},
      netDepositsUsd: Number(raw.netDepositsUsd || 0),
      prevAssets: raw.prevAssets && typeof raw.prevAssets === "object" ? raw.prevAssets : {},
      prevPrices: raw.prevPrices && typeof raw.prevPrices === "object" ? raw.prevPrices : {},
      totalFeesClaimedUsd: Number(raw.totalFeesClaimedUsd || 0),
      lpQualityPct: raw.lpQualityPct === null || raw.lpQualityPct === undefined ? null : Number(raw.lpQualityPct),
      totalGasSol: Number(raw.totalGasSol || 0),
      rebalancesCount: Number(raw.rebalancesCount || 0),
      rotationsCount: Number(raw.rotationsCount || 0),
      lastRotationAt: Number(raw.lastRotationAt || 0),
      maxPoolsTarget: Number(raw.maxPoolsTarget || 1),
      stopLossTriggered: Boolean(raw.stopLossTriggered),
      entriesPaused: Boolean(raw.entriesPaused),
      dayAnchorUtc: raw.dayAnchorUtc || "",
      dayStartEquityUsd: Number(raw.dayStartEquityUsd || 0),
      lastDailyReportUtc: raw.lastDailyReportUtc || "",
      lastFeeDigestAt: Number(raw.lastFeeDigestAt || 0),
      pendingFeeDigestUsd: Number(raw.pendingFeeDigestUsd || 0),
      pendingFeeDigestCount: Number(raw.pendingFeeDigestCount || 0),
      pendingFeeDigestByPool:
        raw.pendingFeeDigestByPool && typeof raw.pendingFeeDigestByPool === "object"
          ? raw.pendingFeeDigestByPool
          : {},
      activePoolAddress: raw.activePoolAddress,
      pools: raw.pools || {},
      positions: Array.isArray(raw.positions) ? raw.positions : [],
      lastError: raw.lastError || "",
    };
  } catch {
    return {
      profile,
      mode: "live",
      walletAddress: "",
      updatedAt: 0,
      solPriceUsd: 0,
      btcPriceUsd: 0,
      walletSol: 0,
      walletUsdc: 0,
      walletTokens: {},
      walletFreeUsd: 0,
      lpUsd: 0,
      unclaimedUsd: 0,
      totalUsd: 0,
      hodlAnchorSol: 0,
      hodlAnchorUsdc: 0,
      hodlUsd: 0,
      hodlBtcUnits: 0,
      hodlUsdcUsd: 0,
      hodlBasket: {},
      netDepositsUsd: 0,
      prevAssets: {},
      prevPrices: {},
      totalFeesClaimedUsd: 0,
      lpQualityPct: null,
      totalGasSol: 0,
      rebalancesCount: 0,
      rotationsCount: 0,
      lastRotationAt: 0,
      maxPoolsTarget: 1,
      stopLossTriggered: false,
      entriesPaused: false,
      dayAnchorUtc: "",
      dayStartEquityUsd: 0,
      lastDailyReportUtc: "",
      lastFeeDigestAt: 0,
      pendingFeeDigestUsd: 0,
      pendingFeeDigestCount: 0,
      pendingFeeDigestByPool: {},
      pools: {},
      positions: [],
      lastError: "",
    };
  }
}

export function saveState(state: BotState): void {
  const dataDir = getDataDir(state.profile);
  const statePath = path.join(dataDir, "state.json");
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = statePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
}
