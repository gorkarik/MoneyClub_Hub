import fs from "fs";
import path from "path";
import DLMM, { StrategyType, autoFillYByStrategy, getPriceOfBinByBinId } from "@meteora-ag/dlmm";
import BN from "bn.js";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  BotConfig,
  BotState,
  CONSERVATIVE_DIRECT_TOKENS,
  LivePositionSnapshot,
  PoolMeta,
  SOL_USDC_REF_POOL,
  UserMeteoraSettings,
  getDataDir,
  getProfileBadge,
  getProfileDirectTokens,
  getProfilePools,
  getWalletBalances,
  loadConfig,
  loadState,
  loadUserSettings,
  parseKeypair,
  recommendedMaxPools,
  resolveProfile,
  saveState,
  sleep,
} from "./config";
import { appendEvent, appendSnapshot } from "./journal";
import {
  fetchPoolMetrics,
  findBetterRotationTarget,
  pickBestWhitelistedPool,
} from "./pool-selector";
import { sendTelegram } from "./telegram";

const PRIORITY_MICROLAMPORTS = 50_000;
const EST_TX_GAS_SOL = 0.0002;

let consecutiveStopLossTicks = 0;

interface ActivePoolEntry {
  poolAddress: PublicKey;
  poolAddressStr: string;
  meta: PoolMeta;
  dlmm: DLMM;
  activeBin: any;
  userPositions: any[];
  lpUsd: number;
  unclaimedUsd: number;
  xUsd: number;
  yUsd: number;
  xAmount: number;
  yAmount: number;
  xFeeAmount: number;
  yFeeAmount: number;
  xUsdPrice: number;
  yUsdPrice: number;
  currentPrice: number;
  priceLow: number;
  priceHigh: number;
  inRange: boolean;
  binRangeTxt: string;
}

function binIdToPrice(binId: number, meta: PoolMeta): number {
  return Number(getPriceOfBinByBinId(binId, meta.binStep)) * 10 ** (meta.xDecimals - meta.yDecimals);
}

function acquireProcessLock(profile: string): () => void {
  const dir = getDataDir(profile as any);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, ".bot.lock");
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (fs.existsSync(lockPath)) {
    const oldPid = Number(fs.readFileSync(lockPath, "utf-8").trim());
    if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid && isAlive(oldPid)) {
      throw new Error(`SAFETY LOCK: Профиль ${profile} уже запущен (PID ${oldPid}). Двойной запуск запрещён.`);
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore stale lock cleanup race
    }
  }
  fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
  return () => {
    try {
      if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, "utf-8").trim() === String(process.pid)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore
    }
  };
}

async function fetchBtcPriceUsd(connection: Connection): Promise<number> {
  const addr = CONSERVATIVE_DIRECT_TOKENS.cbBTC.poolAddress;
  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${addr}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const d = (await res.json()) as any;
      if (Number(d.current_price) > 0) return Number(d.current_price);
    }
  } catch {
    // fallback to on-chain
  }
  try {
    const refPool = await DLMM.create(connection, new PublicKey(addr));
    const { activeBin } = await refPool.getPositionsByUserAndLbPair();
    return Number(refPool.fromPricePerLamport(Number(activeBin.price)));
  } catch {
    return 0;
  }
}

function log(profileTag: string, msg: string) {
  console.log(
    `${new Date().toISOString().replace("T", " ").slice(0, 19)} [${profileTag.toUpperCase()}] ${msg}`
  );
}

function chooseSingleSidedBins(binStep: number, baseBins: number): number {
  if (binStep <= 10) return 68;
  if (binStep <= 25) return 45;
  return baseBins;
}

function attachPriorityFee(tx: Transaction): Transaction {
  const hasCuPrice = tx.instructions.some((ix) =>
    ix.programId.equals(ComputeBudgetProgram.programId)
  );
  if (!hasCuPrice) {
    tx.instructions.unshift(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS })
    );
  }
  return tx;
}

async function fetchSolPriceUsd(connection: Connection): Promise<number> {
  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${SOL_USDC_REF_POOL}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const d = (await res.json()) as any;
      if (Number(d.current_price) > 0) return Number(d.current_price);
    }
  } catch {
    // fallback to on-chain active bin
  }
  const refPool = await DLMM.create(connection, new PublicKey(SOL_USDC_REF_POOL));
  const { activeBin } = await refPool.getPositionsByUserAndLbPair();
  return Number(refPool.fromPricePerLamport(Number(activeBin.price)));
}

async function executeOrSimulate(
  connection: Connection,
  tx: Transaction,
  signers: Keypair[],
  dryRun: boolean,
  profileTag: string,
  label: string
): Promise<{ ok: boolean; sig?: string }> {
  attachPriorityFee(tx);
  tx.feePayer = signers[0].publicKey;
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;

  const sim = await connection.simulateTransaction(tx, signers);
  if (sim.value.err) {
    log(
      profileTag,
      `[${dryRun ? "DRY_RUN" : "PREFLIGHT"}] Симуляция "${label}" вернула ошибку: ${JSON.stringify(
        sim.value.err
      )}`
    );
    return { ok: false };
  }

  if (dryRun) {
    log(
      profileTag,
      `[DRY_RUN] Симуляция "${label}" прошла УСПЕШНО (CU: ${sim.value.unitsConsumed ?? "?"}). Деньги НЕ списаны.`
    );
    return { ok: true };
  }

  // Set tight CU limit from simulation to reduce priority fee waste
  if (sim.value.unitsConsumed && sim.value.unitsConsumed > 0) {
    const targetUnits = Math.min(1_400_000, Math.max(80_000, Math.ceil(sim.value.unitsConsumed * 1.25)));
    tx.instructions = tx.instructions.filter(
      (ix) => !(ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2)
    );
    tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: targetUnits }));
    const fresh = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = fresh.blockhash;
  }

  const sig = await sendAndConfirmTransaction(connection, tx, signers, {
    commitment: "confirmed",
    skipPreflight: false,
  });
  log(profileTag, `[LIVE] "${label}" выполнено! Tx: https://solscan.io/tx/${sig}`);
  return { ok: true, sig };
}

async function findAllActivePositions(
  connection: Connection,
  userPubkey: PublicKey,
  cfg: BotConfig,
  solPrice: number,
  state: BotState
): Promise<{ entries: ActivePoolEntry[]; rpcErrors: number }> {
  const allowedPools = getProfilePools(cfg.profile);
  const tracked = Object.keys(state.pools || {}).filter((a) => Boolean(allowedPools[a]));
  const poolAddrs = Array.from(
    new Set([
      ...(state.activePoolAddress && allowedPools[state.activePoolAddress]
        ? [state.activePoolAddress]
        : []),
      ...tracked,
      ...Object.keys(allowedPools),
    ])
  );

  const entries: ActivePoolEntry[] = [];
  let rpcErrors = 0;

  for (const addr of poolAddrs) {
    const meta = allowedPools[addr];
    if (!meta) continue;
    let success = false;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const pk = new PublicKey(addr);
        const dlmm = await DLMM.create(connection, pk);
        const { activeBin, userPositions } = await dlmm.getPositionsByUserAndLbPair(userPubkey);
        success = true;

        if (userPositions.length > 0) {
          const poolRatio = Number(dlmm.fromPricePerLamport(Number(activeBin.price)));
          const yUsdPrice = meta.ySymbol === "SOL" ? solPrice : 1.0;
          const xUsdPrice = poolRatio * yUsdPrice;

          let lpUsd = 0;
          let unclaimedUsd = 0;
          let xUsd = 0;
          let yUsd = 0;
          let xAmount = 0;
          let yAmount = 0;
          let xFeeAmount = 0;
          let yFeeAmount = 0;
          let minLower = Infinity;
          let maxUpper = -Infinity;
          let anyInRange = false;
          for (const pos of userPositions) {
            const d = pos.positionData;
            const xQty = Number(d.totalXAmount) / 10 ** meta.xDecimals;
            const yQty = Number(d.totalYAmount) / 10 ** meta.yDecimals;
            const fxQty = Number(d.feeX) / 10 ** meta.xDecimals;
            const fyQty = Number(d.feeY) / 10 ** meta.yDecimals;
            const px = xQty * xUsdPrice;
            const py = yQty * yUsdPrice;
            xAmount += xQty;
            yAmount += yQty;
            xFeeAmount += fxQty;
            yFeeAmount += fyQty;
            xUsd += px;
            yUsd += py;
            lpUsd += px + py;
            unclaimedUsd += fxQty * xUsdPrice + fyQty * yUsdPrice;
            if (d.lowerBinId < minLower) minLower = d.lowerBinId;
            if (d.upperBinId > maxUpper) maxUpper = d.upperBinId;
            if (activeBin.binId >= d.lowerBinId && activeBin.binId <= d.upperBinId) {
              anyInRange = true;
            }
          }

          const priceLow = binIdToPrice(minLower, meta);
          const priceHigh = binIdToPrice(maxUpper, meta);
          entries.push({
            poolAddress: pk,
            poolAddressStr: addr,
            meta,
            dlmm,
            activeBin,
            userPositions,
            lpUsd,
            unclaimedUsd,
            xUsd,
            yUsd,
            xAmount,
            yAmount,
            xFeeAmount,
            yFeeAmount,
            xUsdPrice,
            yUsdPrice,
            currentPrice: poolRatio,
            priceLow,
            priceHigh,
            inRange: anyInRange,
            binRangeTxt: `[${minLower}..${maxUpper}]`,
          });
        }
        break;
      } catch {
        if (attempt === 0) {
          await sleep(1500);
        }
      }
    }

    if (!success) {
      rpcErrors += 1;
    }
    await sleep(400);
  }

  return { entries, rpcErrors };
}

async function quoteWithSafeBins(
  dlmm: DLMM,
  activeBinId: number,
  meta: PoolMeta,
  cfg: BotConfig,
  direction: "BELOW" | "ABOVE",
  strategyType: StrategyType,
  singleSidedX: boolean
): Promise<{
  minBinId: number;
  maxBinId: number;
  quote: { positionCount: number; positionCost: number; binArrayCost: number };
}> {
  const preferredBins = chooseSingleSidedBins(meta.binStep, cfg.rangeBinsEachSide);
  const candidates =
    preferredBins > cfg.rangeBinsEachSide
      ? [preferredBins, cfg.rangeBinsEachSide]
      : [cfg.rangeBinsEachSide];

  let lastResult: any = null;
  for (const bins of candidates) {
    const minBinId = direction === "BELOW" ? activeBinId - bins : activeBinId;
    const maxBinId = direction === "BELOW" ? activeBinId : activeBinId + bins;
    const strategyParams = singleSidedX
      ? { minBinId, maxBinId, strategyType, singleSidedX: true }
      : { minBinId, maxBinId, strategyType };
    const quote = await dlmm.quoteCreatePosition({ strategy: strategyParams });
    lastResult = { minBinId, maxBinId, quote };
    if (quote.binArrayCost <= 0.001 && quote.positionCount <= 1) {
      return lastResult;
    }
  }
  return lastResult;
}

async function openBestPosition(
  connection: Connection,
  user: Keypair,
  cfg: BotConfig,
  settings: UserMeteoraSettings,
  solPrice: number,
  state: BotState,
  excludePools: Set<string>,
  remainingSlots: number
): Promise<boolean> {
  const balances = await getWalletBalances(connection, user.publicKey, cfg.profile);
  const spendableSol = Math.max(0, balances.sol - cfg.minSolReserve);
  const spendableSolUsd = spendableSol * solPrice;
  const spendableUsdc = balances.usdc;
  const totalAvailableUsd = spendableSolUsd + spendableUsdc;

  if (balances.sol < cfg.minSolReserve) {
    if (excludePools.size === 0) {
      log(
        cfg.profile,
        `СТОП: Недостаточно SOL для резерва газа/залога (нужно >= ${cfg.minSolReserve} SOL, сейчас ${balances.sol.toFixed(
          4
        )} SOL).`
      );
    }
    return false;
  }

  const minRequired = excludePools.size > 0 ? cfg.minDeployPerPositionUsd : 15;
  if (totalAvailableUsd < minRequired) {
    return false;
  }

  const slots = Math.max(1, remainingSlots);
  const perSlotUsd = totalAvailableUsd / slots;
  const share = slots > 1 && perSlotUsd >= cfg.minDeployPerPositionUsd ? 1 / slots : 1.0;

  const deploySol = spendableSol * share;
  const deployUsdc = spendableUsdc * share;
  const deploySolUsd = deploySol * solPrice;
  const deployTotalUsd = deploySolUsd + deployUsdc;
  const minSideUsd = Math.min(deploySolUsd, deployUsdc);

  log(
    cfg.profile,
    `Свободные средства для входа: ${spendableSol.toFixed(4)} SOL ($${spendableSolUsd.toFixed(
      2
    )}) + $${spendableUsdc.toFixed(2)} USDC (доля слота ${(share * 100).toFixed(0)}%, резерв ${
      cfg.minSolReserve
    } SOL защищён)`
  );

  // Build ordered assetMode fallback chain; allow SOL_AND_USDC on any free slot
  const candidateModes: Array<"SOL_AND_USDC" | "USDC_ONLY" | "SOL_ONLY"> = [];
  if (minSideUsd >= 15 && minSideUsd >= deployTotalUsd * 0.25) {
    candidateModes.push("SOL_AND_USDC");
  }
  const primary: "USDC_ONLY" | "SOL_ONLY" =
    deployUsdc >= deploySolUsd ? "USDC_ONLY" : "SOL_ONLY";
  const secondary: "USDC_ONLY" | "SOL_ONLY" =
    primary === "USDC_ONLY" ? "SOL_ONLY" : "USDC_ONLY";

  for (const m of [primary, secondary]) {
    if (m === "USDC_ONLY" && deployUsdc >= minRequired) candidateModes.push(m);
    if (m === "SOL_ONLY" && deploySolUsd >= minRequired) candidateModes.push(m);
  }
  if (candidateModes.length === 0) return false;

  let assetMode: "SOL_AND_USDC" | "USDC_ONLY" | "SOL_ONLY" | null = null;
  let picked: { address: PublicKey; meta: PoolMeta; reason: string; feeTvl24hPct: number } | null =
    null;
  for (const mode of candidateModes) {
    const res = await pickBestWhitelistedPool(connection, cfg, settings, mode, excludePools);
    if (res) {
      assetMode = mode;
      picked = res;
      break;
    }
  }

  if (!picked || !assetMode) {
    log(
      cfg.profile,
      `Нет подходящего пула для режимов [${candidateModes.join(", ")}] (порог Fee/TVL ≥ ${settings.min_fee_tvl_24h_pct.toFixed(
        2
      )}%, TVL ≥ $${(settings.min_tvl_usd / 1e3).toFixed(0)}k).`
    );
    return false;
  }
  log(cfg.profile, `Автовыбор пула (${assetMode}): ${picked.reason}`);

  const dlmm = await DLMM.create(connection, picked.address);
  const { activeBin } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
  const meta = picked.meta;

  let minBinId: number;
  let maxBinId: number;
  let totalXAmount: BN;
  let totalYAmount: BN;
  let strategyType = StrategyType.Spot;
  let modeDesc = "";
  let quote: { positionCount: number; positionCost: number; binArrayCost: number };

  if (assetMode === "SOL_AND_USDC" && meta.xSymbol === "SOL" && meta.ySymbol === "USDC") {
    const bins = cfg.rangeBinsEachSide;
    minBinId = activeBin.binId - bins;
    maxBinId = activeBin.binId + bins;
    const rawX = new BN(Math.floor(deploySol * 1e9));
    const autoY = autoFillYByStrategy(
      activeBin.binId,
      dlmm.lbPair.binStep,
      rawX,
      activeBin.xAmount,
      activeBin.yAmount,
      minBinId,
      maxBinId,
      strategyType
    );
    const maxY = new BN(Math.floor(deployUsdc * 1e6));
    if (autoY.gt(maxY)) {
      const ratio = Number(maxY.toString()) / Math.max(1, Number(autoY.toString()));
      totalXAmount = new BN(Math.floor(Number(rawX.toString()) * ratio * 0.98));
      totalYAmount = new BN(Math.floor(Number(maxY.toString()) * 0.98));
    } else {
      totalXAmount = rawX;
      totalYAmount = autoY;
    }
    quote = await dlmm.quoteCreatePosition({
      strategy: { minBinId, maxBinId, strategyType },
    });
    modeDesc = `Двусторонний Spot [${minBinId}..${maxBinId}] (${(
      Number(totalXAmount) / 1e9
    ).toFixed(4)} SOL + $${(Number(totalYAmount) / 1e6).toFixed(2)} USDC)`;
  } else if (assetMode === "USDC_ONLY" && meta.ySymbol === "USDC") {
    strategyType = StrategyType.BidAsk;
    const qRes = await quoteWithSafeBins(
      dlmm,
      activeBin.binId,
      meta,
      cfg,
      "BELOW",
      strategyType,
      false
    );
    minBinId = qRes.minBinId;
    maxBinId = qRes.maxBinId;
    quote = qRes.quote;
    totalXAmount = new BN(0);
    totalYAmount = new BN(Math.floor(deployUsdc * 0.99 * 1e6));
    modeDesc = `Односторонний USDC BidAsk [${minBinId}..${maxBinId}] ($${(
      Number(totalYAmount) / 1e6
    ).toFixed(2)} USDC в ${meta.label})`;
  } else if (meta.ySymbol === "SOL") {
    strategyType = StrategyType.BidAsk;
    const qRes = await quoteWithSafeBins(
      dlmm,
      activeBin.binId,
      meta,
      cfg,
      "BELOW",
      strategyType,
      false
    );
    minBinId = qRes.minBinId;
    maxBinId = qRes.maxBinId;
    quote = qRes.quote;
    totalXAmount = new BN(0);
    totalYAmount = new BN(Math.floor(deploySol * 0.99 * 1e9));
    modeDesc = `Односторонний SOL BidAsk [${minBinId}..${maxBinId}] (${(
      Number(totalYAmount) / 1e9
    ).toFixed(4)} SOL в ${meta.label})`;
  } else {
    strategyType = StrategyType.BidAsk;
    const qRes = await quoteWithSafeBins(
      dlmm,
      activeBin.binId,
      meta,
      cfg,
      "ABOVE",
      strategyType,
      true
    );
    minBinId = qRes.minBinId;
    maxBinId = qRes.maxBinId;
    quote = qRes.quote;
    totalXAmount = new BN(Math.floor(deploySol * 0.99 * 1e9));
    totalYAmount = new BN(0);
    modeDesc = `Односторонний SOL BidAsk [${minBinId}..${maxBinId}] (${(
      Number(totalXAmount) / 1e9
    ).toFixed(4)} SOL в ${meta.label})`;
  }

  const singleSidedX = totalXAmount.gt(new BN(0)) && totalYAmount.isZero();
  const strategyParams = singleSidedX
    ? { minBinId, maxBinId, strategyType, singleSidedX: true }
    : { minBinId, maxBinId, strategyType };

  log(
    cfg.profile,
    `Предпроверка Meteora (${meta.label}): позиций=${quote.positionCount}, возвратный залог=${quote.positionCost.toFixed(
      4
    )} SOL, невозвратные binArrays=${quote.binArrayCost.toFixed(4)} SOL`
  );

  if (quote.binArrayCost > 0.001) {
    log(
      cfg.profile,
      `ОТМЕНА БЕЗОПАСНОСТИ: неинициализированные бины (потеря ${quote.binArrayCost.toFixed(4)} SOL).`
    );
    return false;
  }
  if (quote.positionCount > 1) {
    log(cfg.profile, `ОТМЕНА БЕЗОПАСНОСТИ: диапазон требует ${quote.positionCount} позиций вместо 1.`);
    return false;
  }

  const solSpent = totalYAmount.isZero()
    ? Number(totalXAmount) / 1e9
    : meta.ySymbol === "SOL"
    ? Number(totalYAmount) / 1e9
    : 0;
  if (balances.sol - solSpent - quote.positionCost < 0.03) {
    log(cfg.profile, "ОТМЕНА БЕЗОПАСНОСТИ: после оплаты залога позиции останется < 0.03 SOL на газ.");
    return false;
  }

  const posKp = Keypair.generate();
  const tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: posKp.publicKey,
    user: user.publicKey,
    totalXAmount,
    totalYAmount,
    strategy: strategyParams,
    slippage: 3,
  });

  log(cfg.profile, `Готовлю вход: ${modeDesc}`);
  const res = await executeOrSimulate(
    connection,
    tx,
    [user, posKp],
    cfg.dryRun,
    cfg.profile,
    `Открытие позиции ${modeDesc}`
  );
  if (res.ok && !cfg.dryRun) {
    await dlmm.refetchStates().catch(() => {});
    const addrStr = picked.address.toBase58();
    state.activePoolAddress = addrStr;
    state.pools[addrStr] = {
      outOfRangeSince: null,
      lastRebalanceAt: Date.now(),
    };
    state.totalGasSol += EST_TX_GAS_SOL;
    saveState(state);
    appendEvent(cfg.profile, {
      mode: "live",
      event: "OPEN",
      pool: meta.pairKey,
      amountUsd: deployTotalUsd,
      gasSol: EST_TX_GAS_SOL,
      txSig: res.sig,
      note: modeDesc,
    });
    await sendTelegram(
      cfg,
      `🟢 <b>Открыта позиция</b>\n` +
        `Пул: <b>${meta.label}</b>\n` +
        `${modeDesc}\n` +
        (res.sig ? `<a href="https://solscan.io/tx/${res.sig}">Solscan</a>` : "")
    );
    return true;
  }
  return res.ok;
}

async function openDirectTokenPosition(
  connection: Connection,
  user: Keypair,
  cfg: BotConfig,
  settings: UserMeteoraSettings,
  solPrice: number,
  state: BotState,
  excludePools: Set<string>,
  totalEquityUsd: number,
  currentLpUsd: number
): Promise<boolean> {
  const balances = await getWalletBalances(connection, user.publicKey, cfg.profile);
  if (balances.sol < 0.09) return false;

  const maxTotalLpUsd = totalEquityUsd * (settings.max_total_deployed_pct / 100);
  const maxPoolUsd = totalEquityUsd * (settings.max_pool_share_pct / 100);
  const totalBudgetLeft = Math.max(0, maxTotalLpUsd - currentLpUsd);
  if (totalBudgetLeft < 15) return false;

  const allowedPools = getProfilePools(cfg.profile);
  const directMints = getProfileDirectTokens(cfg.profile);
  const enabledSet = new Set(settings.enabled_pools);
  const openPairs = new Set<string>();
  for (const ex of excludePools) {
    const m = allowedPools[ex];
    if (m) openPairs.add(m.pairKey);
  }

  for (const [sym, info] of Object.entries(directMints)) {
    const amt = balances.tokens[sym] || 0;
    if (amt <= 0.0001) continue;

    // Find ALL enabled pools where this token is tokenX (e.g. cbBTC -> cbBTC-USDC AND cbBTC-SOL)
    const matchingPools = Object.entries(allowedPools).filter(([addr, meta]) => {
      if (meta.xSymbol !== sym) return false;
      if (!enabledSet.has(meta.pairKey)) return false;
      if (excludePools.has(addr) || openPairs.has(meta.pairKey)) return false;
      return true;
    });
    if (matchingPools.length === 0) continue;

    // Score & filter candidate pools through the same TVL / Fee / Flow filters
    const scored: Array<{ addr: string; meta: PoolMeta; effectiveDailyPct: number; tvlUsd: number }> = [];
    for (const [addr, meta] of matchingPools) {
      const metrics = await fetchPoolMetrics(addr);
      await sleep(150);
      if (!metrics || metrics.blacklisted) continue;
      if (metrics.tvlUsd < settings.min_tvl_usd) continue;
      if (metrics.flowDecayed) continue;
      const minFee = excludePools.size > 0 ? settings.min_fee_tvl_24h_pct * 0.6 : 0.03;
      if (metrics.effectiveDailyPct < minFee) continue;
      scored.push({
        addr,
        meta,
        effectiveDailyPct: metrics.effectiveDailyPct,
        tvlUsd: metrics.tvlUsd,
      });
    }
    if (scored.length === 0) continue;
    scored.sort((a, b) => b.effectiveDailyPct - a.effectiveDailyPct);

    for (const cand of scored) {
      const { addr, meta } = cand;
      try {
        const pk = new PublicKey(addr);
        const dlmm = await DLMM.create(connection, pk);
        const { activeBin } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
        const poolRatio = Number(dlmm.fromPricePerLamport(Number(activeBin.price)));
        const yUsd = meta.ySymbol === "SOL" ? solPrice : 1.0;
        const xUsdPrice = poolRatio * yUsd;
        const tokenUsd = amt * xUsdPrice;

        const deployCapUsd = Math.min(tokenUsd * 0.99, maxPoolUsd, totalBudgetLeft);
        if (deployCapUsd < 15) {
          log(
            cfg.profile,
            `Прямой вход ${sym} в ${meta.pairKey}: доступно $${deployCapUsd.toFixed(2)} (лимит пула ${settings.max_pool_share_pct}% / всего ${settings.max_total_deployed_pct}%), меньше $15 — пропускаю.`
          );
          continue;
        }
        const deployAmt = deployCapUsd / xUsdPrice;

        const qRes = await quoteWithSafeBins(
          dlmm,
          activeBin.binId,
          meta,
          cfg,
          "ABOVE",
          StrategyType.BidAsk,
          true
        );
        const { minBinId, maxBinId, quote } = qRes;
        const totalXAmount = new BN(Math.floor(deployAmt * 10 ** info.decimals));
        const totalYAmount = new BN(0);
        const strategyParams = {
          minBinId,
          maxBinId,
          strategyType: StrategyType.BidAsk,
          singleSidedX: true,
        };

        log(
          cfg.profile,
          `Прямой вход ${sym} (${meta.label}): сумма=$${deployCapUsd.toFixed(2)} (лимит ${settings.max_pool_share_pct}%), позиций=${quote.positionCount}, залог=${quote.positionCost.toFixed(
            4
          )} SOL, binArrays=${quote.binArrayCost.toFixed(4)} SOL`
        );
        if (quote.binArrayCost > 0.001 || quote.positionCount > 1) {
          log(
            cfg.profile,
            `ОТМЕНА БЕЗОПАСНОСТИ (${sym}): binArrayCost=${quote.binArrayCost.toFixed(4)}, posCount=${quote.positionCount}`
          );
          continue;
        }
        if (balances.sol - quote.positionCost < 0.03) {
          log(cfg.profile, `ОТМЕНА БЕЗОПАСНОСТИ (${sym}): после залога останется < 0.03 SOL на газ.`);
          continue;
        }

        const posKp = Keypair.generate();
        const tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
          positionPubKey: posKp.publicKey,
          user: user.publicKey,
          totalXAmount,
          totalYAmount,
          strategy: strategyParams,
          slippage: 3,
        });

        const pLow = binIdToPrice(minBinId, meta);
        const pHigh = binIdToPrice(maxBinId, meta);
        const fmtPx = (v: number) => (v >= 10 ? v.toFixed(2) : v.toPrecision(4));
        const modeDesc = `Односторонний ${sym} BidAsk (${fmtPx(pLow)}–${fmtPx(pHigh)} ${meta.ySymbol}, ${deployAmt.toFixed(
          4
        )} ${sym} ≈ $${deployCapUsd.toFixed(2)} в ${meta.label}, без свапа)`;
        log(cfg.profile, `Готовлю прямой вход: ${modeDesc}`);
        const res = await executeOrSimulate(
          connection,
          tx,
          [user, posKp],
          cfg.dryRun,
          cfg.profile,
          `Прямое открытие ${modeDesc}`
        );
        if (res.ok && !cfg.dryRun) {
          state.pools[addr] = {
            outOfRangeSince: null,
            lastRebalanceAt: Date.now(),
          };
          state.totalGasSol += EST_TX_GAS_SOL;
          saveState(state);
          appendEvent(cfg.profile, {
            mode: "live",
            event: "OPEN",
            pool: meta.pairKey,
            amountUsd: deployCapUsd,
            gasSol: EST_TX_GAS_SOL,
            txSig: res.sig,
            note: modeDesc,
          });
          await sendTelegram(
            cfg,
            `🟢 <b>Открыта позиция (прямой токен)</b>\n` +
              `Пул: <b>${meta.label}</b>\n` +
              `${modeDesc}\n` +
              (res.sig ? `<a href="https://solscan.io/tx/${res.sig}">Solscan</a>` : "")
          );
          return true;
        }
      } catch (e: any) {
        log(cfg.profile, `Ошибка прямого входа ${sym} (${meta.pairKey}): ${e?.message || e}`);
      }
    }
  }
  return false;
}

async function closePoolPositions(
  connection: Connection,
  user: Keypair,
  entry: ActivePoolEntry,
  cfg: BotConfig,
  state: BotState,
  reason: string
): Promise<boolean> {
  let allOk = true;
  let feesAccounted = false;
  for (const pos of entry.userPositions) {
    const txs = await entry.dlmm.removeLiquidity({
      user: user.publicKey,
      position: pos.publicKey,
      fromBinId: pos.positionData.lowerBinId,
      toBinId: pos.positionData.upperBinId,
      bps: new BN(10000),
      shouldClaimAndClose: true,
    });
    const list = Array.isArray(txs) ? txs : [txs];
    for (const tx of list) {
      const r = await executeOrSimulate(
        connection,
        tx,
        [user],
        cfg.dryRun,
        cfg.profile,
        `Закрытие ${entry.meta.label} (${reason})`
      );
      if (!r.ok) {
        allOk = false;
      } else if (!cfg.dryRun) {
        state.totalGasSol += EST_TX_GAS_SOL;
        const feesThisEvent = feesAccounted ? 0 : entry.unclaimedUsd;
        if (!feesAccounted) {
          state.totalFeesClaimedUsd += entry.unclaimedUsd;
          feesAccounted = true;
        }
        const lpQNote =
          state.lpQualityPct !== null ? ` | LP Q=${state.lpQualityPct.toFixed(0)}%` : "";
        appendEvent(cfg.profile, {
          mode: "live",
          event: "CLOSE",
          pool: entry.meta.pairKey,
          amountUsd: entry.lpUsd,
          feesUsd: feesThisEvent,
          gasSol: EST_TX_GAS_SOL,
          txSig: r.sig,
          note: `${reason}${lpQNote}`,
        });
      }
    }
  }
  await entry.dlmm.refetchStates().catch(() => {});
  return allOk;
}

/**
 * Safely adds idle SOL/USDC into an existing in-range position using addLiquidityByStrategy.
 * Respects 50% portfolio concentration cap, live 1h/4h flow, bin headroom, and SOL gas reserve.
 */
async function topUpActivePosition(
  connection: Connection,
  user: Keypair,
  cfg: BotConfig,
  settings: UserMeteoraSettings,
  solPrice: number,
  state: BotState,
  activeEntries: ActivePoolEntry[],
  totalEquityUsd: number
): Promise<boolean> {
  if (activeEntries.length === 0 || totalEquityUsd <= 0) return false;
  const balances = await getWalletBalances(connection, user.publicKey, cfg.profile);
  const spendableSol = Math.max(0, balances.sol - cfg.minSolReserve);
  const spendableSolUsd = spendableSol * solPrice;
  const spendableUsdc = balances.usdc;
  if (spendableSolUsd < cfg.minDeployPerPositionUsd && spendableUsdc < cfg.minDeployPerPositionUsd) {
    return false;
  }

  const enabledSet = new Set(settings.enabled_pools);
  const maxPoolCapUsd = totalEquityUsd * (settings.max_pool_share_pct / 100);
  const currentLpUsd = activeEntries.reduce((s, e) => s + e.lpUsd, 0);
  const maxTotalRemainingUsd = Math.max(0, totalEquityUsd * (settings.max_total_deployed_pct / 100) - currentLpUsd);
  if (maxTotalRemainingUsd < cfg.minDeployPerPositionUsd) return false;

  interface TopUpCandidate {
    entry: ActivePoolEntry;
    side: "X_SOL" | "Y_SOL" | "Y_USDC";
    amountUsd: number;
    amountNative: BN;
    minBinId: number;
    maxBinId: number;
    score: number;
  }

  const candidates: TopUpCandidate[] = [];
  for (const entry of activeEntries) {
    if (!entry.inRange || entry.userPositions.length === 0) continue;
    if (!enabledSet.has(entry.meta.pairKey)) continue;

    const capRemainingUsd = Math.min(maxPoolCapUsd - entry.lpUsd, maxTotalRemainingUsd);
    if (capRemainingUsd < cfg.minDeployPerPositionUsd) continue;

    const m = await fetchPoolMetrics(entry.poolAddressStr);
    await sleep(150);
    if (!m || m.blacklisted) continue;
    if (m.tvlUsd < settings.min_tvl_usd) continue;
    if (m.flowDecayed || m.effectiveDailyPct < settings.min_fee_tvl_24h_pct * 0.6) continue;

    const first = entry.userPositions[0].positionData;
    const activeId = entry.activeBin.binId;

    // Candidate Y-side top-up (USDC or SOL below/at active bin)
    if (
      (entry.meta.ySymbol === "USDC" || entry.meta.ySymbol === "SOL") &&
      activeId - first.lowerBinId >= 2
    ) {
      const availUsd = entry.meta.ySymbol === "USDC" ? spendableUsdc : spendableSolUsd;
      const addUsd = Math.min(availUsd * 0.98, capRemainingUsd);
      if (addUsd >= cfg.minDeployPerPositionUsd) {
        const native =
          entry.meta.ySymbol === "USDC"
            ? new BN(Math.floor(addUsd * 1e6))
            : new BN(Math.floor((addUsd / solPrice) * 1e9));
        candidates.push({
          entry,
          side: entry.meta.ySymbol === "USDC" ? "Y_USDC" : "Y_SOL",
          amountUsd: addUsd,
          amountNative: native,
          minBinId: first.lowerBinId,
          maxBinId: activeId,
          score: m.effectiveDailyPct,
        });
      }
    }

    // Candidate X-side top-up (SOL above/at active bin)
    if (entry.meta.xSymbol === "SOL" && first.upperBinId - activeId >= 2) {
      const addUsd = Math.min(spendableSolUsd * 0.98, capRemainingUsd);
      if (addUsd >= cfg.minDeployPerPositionUsd) {
        candidates.push({
          entry,
          side: "X_SOL",
          amountUsd: addUsd,
          amountNative: new BN(Math.floor((addUsd / solPrice) * 1e9)),
          minBinId: activeId,
          maxBinId: first.upperBinId,
          score: m.effectiveDailyPct,
        });
      }
    }
  }

  if (candidates.length === 0) return false;
  candidates.sort((a, b) => b.score - a.score);

  for (const cand of candidates) {
    const isX = cand.side === "X_SOL";
    const solSpent =
      cand.side === "Y_USDC" ? 0 : Number(cand.amountNative.toString()) / 1e9;
    if (balances.sol - solSpent < cfg.minSolReserve) continue;

    const totalXAmount = isX ? cand.amountNative : new BN(0);
    const totalYAmount = isX ? new BN(0) : cand.amountNative;
    const strategy = isX
      ? {
          minBinId: cand.minBinId,
          maxBinId: cand.maxBinId,
          strategyType: StrategyType.BidAsk,
          singleSidedX: true,
        }
      : {
          minBinId: cand.minBinId,
          maxBinId: cand.maxBinId,
          strategyType: StrategyType.BidAsk,
        };

    try {
      const tx = await cand.entry.dlmm.addLiquidityByStrategy({
        positionPubKey: cand.entry.userPositions[0].publicKey,
        user: user.publicKey,
        totalXAmount,
        totalYAmount,
        strategy,
        slippage: 3,
      });
      const assetLbl =
        cand.side === "Y_USDC"
          ? `$${cand.amountUsd.toFixed(2)} USDC`
          : `${solSpent.toFixed(4)} SOL ($${cand.amountUsd.toFixed(2)})`;
      const desc = `Доливка ${assetLbl} в ${cand.entry.meta.label} [${cand.minBinId}..${cand.maxBinId}]`;
      log(cfg.profile, desc);
      const r = await executeOrSimulate(connection, tx, [user], cfg.dryRun, cfg.profile, desc);
      if (r.ok && !cfg.dryRun) {
        await cand.entry.dlmm.refetchStates().catch(() => {});
        state.totalGasSol += EST_TX_GAS_SOL;
        saveState(state);
        appendEvent(cfg.profile, {
          mode: "live",
          event: "TOPUP",
          pool: cand.entry.meta.pairKey,
          amountUsd: cand.amountUsd,
          gasSol: EST_TX_GAS_SOL,
          txSig: r.sig,
          note: desc,
        });
        await sendTelegram(
          cfg,
          `➕ <b>Доливка в активную позицию</b>\n` +
            `Пул: <b>${cand.entry.meta.label}</b>\n` +
            `${desc}\n` +
            (r.sig ? `<a href="https://solscan.io/tx/${r.sig}">Solscan</a>` : "")
        );
        return true;
      }
    } catch (e: any) {
      log(cfg.profile, `Ошибка доливки ${cand.entry.meta.pairKey}: ${e?.message || e}`);
    }
  }
  return false;
}

async function computeWalletTokensUsd(
  cfg: BotConfig,
  tokens: Record<string, number>,
  solPrice: number
): Promise<{ totalUsd: number; tokenPrices: Record<string, number>; priceErrors: number }> {
  const allowedPools = getProfilePools(cfg.profile);
  const directMints = getProfileDirectTokens(cfg.profile);
  let totalUsd = 0;
  let priceErrors = 0;
  const tokenPrices: Record<string, number> = {};
  for (const [sym, info] of Object.entries(directMints)) {
    const amt = tokens[sym] || 0;
    if (amt <= 0.0001) continue;
    const meta = allowedPools[info.poolAddress];
    if (!meta) continue;
    try {
      const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${info.poolAddress}`, {
        signal: AbortSignal.timeout(6000),
      });
      await sleep(100);
      if (!res.ok) {
        priceErrors += 1;
        continue;
      }
      const d = (await res.json()) as any;
      const tokenXPrice = Number(d?.token_x?.price || 0);
      const fallbackPrice =
        Number(d?.current_price || 0) * (meta.ySymbol === "SOL" ? solPrice : 1.0);
      const priceUsd = tokenXPrice > 0 ? tokenXPrice : fallbackPrice;
      if (priceUsd > 0) {
        tokenPrices[sym] = priceUsd;
        totalUsd += amt * priceUsd;
      } else {
        priceErrors += 1;
      }
    } catch {
      priceErrors += 1;
    }
  }
  return { totalUsd, tokenPrices, priceErrors };
}

async function tick(connection: Connection, user: Keypair, cfg: BotConfig, state: BotState) {
  const settings = loadUserSettings(cfg.profile);

  // Sync manual stop-loss / day-anchor resets written to disk by tg_bot.py
  const diskState = loadState(cfg.profile);
  if (state.stopLossTriggered && !diskState.stopLossTriggered) {
    state.stopLossTriggered = false;
    consecutiveStopLossTicks = 0;
    log(cfg.profile, "Обнаружен ручной сброс стоп-лосса — возобновляю торговлю.");
  }
  if (diskState.dayStartEquityUsd === 0) {
    state.dayStartEquityUsd = 0;
  }

  const solPrice = await fetchSolPriceUsd(connection);
  const btcPrice = await fetchBtcPriceUsd(connection);
  const balances = await getWalletBalances(connection, user.publicKey, cfg.profile);
  const { totalUsd: extraTokensUsd, tokenPrices, priceErrors } = await computeWalletTokensUsd(
    cfg,
    balances.tokens,
    solPrice
  );
  const { entries: activeEntries, rpcErrors } = await findAllActivePositions(
    connection,
    user.publicKey,
    cfg,
    solPrice,
    state
  );

  // Critical fix: NEVER evaluate equity/stop-loss if any pool RPC or token price failed
  if (rpcErrors > 0 || priceErrors > 0) {
    log(
      cfg.profile,
      `⚠️ Ошибка данных (RPC=${rpcErrors}, цены=${priceErrors}). Пропускаю тик без перезаписи капитала и проверки стоп-лосса.`
    );
    state.lastError = `Transient data error (rpc=${rpcErrors}, price=${priceErrors}) — tick skipped safely`;
    saveState(state);
    return;
  }

  const lpUsd = activeEntries.reduce((s, e) => s + e.lpUsd, 0);
  const unclaimedUsd = activeEntries.reduce((s, e) => s + e.unclaimedUsd, 0);
  const walletUsd = balances.sol * solPrice + balances.usdc + extraTokensUsd;
  const totalEquityUsd = walletUsd + lpUsd + unclaimedUsd;

  // Build full asset & price snapshot for honest deposit/withdrawal + HODL tracking
  const currPrices: Record<string, number> = {
    USDC: 1.0,
    SOL: solPrice,
    ...(btcPrice > 0 ? { cbBTC: btcPrice } : {}),
    ...tokenPrices,
  };
  const currAssets: Record<string, number> = {
    SOL: balances.sol,
    USDC: balances.usdc,
  };
  for (const [sym, qty] of Object.entries(balances.tokens)) {
    if (qty > 0.0001) currAssets[sym] = (currAssets[sym] || 0) + qty;
  }
  for (const e of activeEntries) {
    currPrices[e.meta.xSymbol] = e.xUsdPrice;
    currPrices[e.meta.ySymbol] = e.yUsdPrice;
    currAssets[e.meta.xSymbol] = (currAssets[e.meta.xSymbol] || 0) + e.xAmount + e.xFeeAmount;
    currAssets[e.meta.ySymbol] = (currAssets[e.meta.ySymbol] || 0) + e.yAmount + e.yFeeAmount;
  }

  // Detect external deposit/withdrawal by valuing previous assets at current prices
  let externalFlowUsd = 0;
  if (state.updatedAt > 0 && state.prevAssets && Object.keys(state.prevAssets).length > 0) {
    let prevAtCurr = 0;
    for (const [sym, qty] of Object.entries(state.prevAssets)) {
      const px = currPrices[sym] ?? state.prevPrices?.[sym] ?? 0;
      prevAtCurr += qty * px;
    }
    const rawDelta = totalEquityUsd - prevAtCurr;
    if (prevAtCurr > 0 && Math.abs(rawDelta) >= Math.max(10, prevAtCurr * 0.025)) {
      externalFlowUsd = rawDelta;
      state.netDepositsUsd = (state.netDepositsUsd || 0) + externalFlowUsd;
      log(
        cfg.profile,
        `💼 Обнаружен внешний поток капитала: ${externalFlowUsd >= 0 ? "+" : ""}$${externalFlowUsd.toFixed(2)} (база HODL и дня скорректированы)`
      );
    }
  }

  // Initialize or update honest HODL benchmarks (USDC, BTC, Original Basket)
  if (state.hodlUsdcUsd <= 0 && totalEquityUsd > 0) {
    state.hodlUsdcUsd = totalEquityUsd;
    state.hodlBtcUnits = btcPrice > 0 ? totalEquityUsd / btcPrice : 0;
    state.hodlBasket = { ...currAssets };
    state.hodlAnchorSol = totalEquityUsd / 2 / Math.max(solPrice, 1);
    state.hodlAnchorUsdc = totalEquityUsd / 2;
  } else if (externalFlowUsd !== 0) {
    state.hodlUsdcUsd = Math.max(0, state.hodlUsdcUsd + externalFlowUsd);
    if (btcPrice > 0) {
      state.hodlBtcUnits = Math.max(0, state.hodlBtcUnits + externalFlowUsd / btcPrice);
    }
    for (const [sym, qty] of Object.entries(currAssets)) {
      const prevQty = state.prevAssets?.[sym] || 0;
      const dq = qty - prevQty;
      if (Math.abs(dq) > 1e-8) {
        state.hodlBasket[sym] = Math.max(0, (state.hodlBasket[sym] || 0) + dq);
      }
    }
  }

  let hodlBasketUsd = 0;
  for (const [sym, qty] of Object.entries(state.hodlBasket || {})) {
    const px = currPrices[sym] ?? state.prevPrices?.[sym] ?? 0;
    hodlBasketUsd += qty * px;
  }
  const hodlUsd = hodlBasketUsd > 0 ? hodlBasketUsd : state.hodlUsdcUsd || totalEquityUsd;

  const totalFeesEver = state.totalFeesClaimedUsd + unclaimedUsd;
  const vsHodlUsd = totalEquityUsd - hodlUsd;
  const dragBeforeFees = totalFeesEver - vsHodlUsd;
  const lpQualityPct =
    dragBeforeFees > 0.01 && totalFeesEver > 0.01
      ? Number(((totalFeesEver / dragBeforeFees) * 100).toFixed(1))
      : null;

  const todayUtc = new Date().toISOString().slice(0, 10);
  if (state.dayAnchorUtc !== todayUtc || state.dayStartEquityUsd <= 0) {
    state.dayAnchorUtc = todayUtc;
    state.dayStartEquityUsd = totalEquityUsd;
    // IMPORTANT v2.3: Do NOT auto-reset stopLossTriggered on UTC day rollover!
    consecutiveStopLossTicks = 0;
  } else if (externalFlowUsd !== 0) {
    state.dayStartEquityUsd = Math.max(1, state.dayStartEquityUsd + externalFlowUsd);
  }

  const dayDropPct =
    state.dayStartEquityUsd > 0
      ? ((totalEquityUsd - state.dayStartEquityUsd) / state.dayStartEquityUsd) * 100
      : 0;

  const byCapital = cfg.maxPoolsOverride ?? recommendedMaxPools(totalEquityUsd);
  const modeCap =
    settings.allocation_mode === "smart_rotation"
      ? totalEquityUsd >= 300
        ? 2
        : 1
      : byCapital;
  const baseMaxPools = Math.max(1, Math.min(settings.enabled_pools.length, byCapital, modeCap));

  // If a slot is held by a direct token deposit (e.g. JUP/ANT) and plenty of free SOL+USDC remain, allow +1 slot
  const directTokenOpenCount = activeEntries.filter((e) => e.xUsd > e.yUsd * 2 && e.xUsd >= 15).length;
  const freeSolUsd = Math.max(0, balances.sol - cfg.minSolReserve) * solPrice;
  const freeMainUsd = freeSolUsd + balances.usdc;
  const maxPoolsTarget =
    directTokenOpenCount > 0 && freeMainUsd >= cfg.minDeployPerPositionUsd * 2
      ? Math.min(settings.enabled_pools.length, baseMaxPools + 1)
      : baseMaxPools;

  const posSnapshots: LivePositionSnapshot[] = activeEntries.map((e) => {
    const tr = state.pools[e.poolAddressStr];
    const oorMin = tr?.outOfRangeSince ? (Date.now() - tr.outOfRangeSince) / 60000 : 0;
    return {
      poolAddress: e.poolAddressStr,
      pair: e.meta.pairKey,
      label: e.meta.label,
      lpUsd: Number(e.lpUsd.toFixed(4)),
      unclaimedUsd: Number(e.unclaimedUsd.toFixed(4)),
      inRange: e.inRange,
      binRange: e.binRangeTxt,
      activeBinId: e.activeBin.binId,
      outOfRangeMinutes: Number(oorMin.toFixed(1)),
      priceLow: Number(e.priceLow.toFixed(6)),
      priceHigh: Number(e.priceHigh.toFixed(6)),
      currentPrice: Number(e.currentPrice.toFixed(6)),
      xSymbol: e.meta.xSymbol,
      ySymbol: e.meta.ySymbol,
      xAmount: Number(e.xAmount.toFixed(6)),
      yAmount: Number(e.yAmount.toFixed(6)),
      positionCount: e.userPositions.length,
    };
  });

  state.mode = cfg.dryRun ? "dry_run" : "live";
  state.walletAddress = user.publicKey.toBase58();
  state.updatedAt = Math.floor(Date.now() / 1000);
  state.solPriceUsd = Number(solPrice.toFixed(4));
  if (btcPrice > 0) state.btcPriceUsd = Number(btcPrice.toFixed(2));
  state.walletSol = Number(balances.sol.toFixed(6));
  state.walletUsdc = Number(balances.usdc.toFixed(4));
  state.walletTokens = Object.fromEntries(
    Object.entries(balances.tokens).filter(([, v]) => v > 0.0001)
  );
  state.walletFreeUsd = Number(walletUsd.toFixed(4));
  state.lpUsd = Number(lpUsd.toFixed(4));
  state.unclaimedUsd = Number(unclaimedUsd.toFixed(4));
  state.totalUsd = Number(totalEquityUsd.toFixed(4));
  state.hodlUsd = Number(hodlUsd.toFixed(4));
  state.lpQualityPct = lpQualityPct;
  state.maxPoolsTarget = maxPoolsTarget;
  state.entriesPaused = Boolean(settings.pause_entries);
  state.prevAssets = currAssets;
  state.prevPrices = currPrices;
  state.positions = posSnapshots;
  state.lastError = "";
  saveState(state);

  const inRangeCount = activeEntries.filter((e) => e.inRange).length;
  appendSnapshot(cfg.profile, {
    mode: cfg.dryRun ? "dry_run" : "live",
    solPrice,
    walletUsd,
    lpUsd,
    unclaimedUsd,
    totalUsd: totalEquityUsd,
    hodlUsd,
    inRangeCount,
    positionsCount: activeEntries.length,
    solBalance: balances.sol,
    usdcBalance: balances.usdc,
  });

  const qStr = lpQualityPct !== null ? ` | LP-Q=${lpQualityPct.toFixed(0)}%` : "";
  log(
    cfg.profile,
    `SOL=$${solPrice.toFixed(2)} | Оценка=$${totalEquityUsd.toFixed(2)} (${
      dayDropPct >= 0 ? "+" : ""
    }${dayDropPct.toFixed(2)}% за день) | Пулов=${activeEntries.length}/${maxPoolsTarget} | LP=$${lpUsd.toFixed(
      2
    )} | Комиссии=$${unclaimedUsd.toFixed(4)}${qStr}`
  );

  // Daily stop-loss protection with 2-tick consecutive confirmation
  const stopLossPct = settings.daily_stop_loss_pct || cfg.dailyStopLossPct;
  if (dayDropPct <= -stopLossPct) {
    if (state.stopLossTriggered && activeEntries.length === 0) {
      return;
    }
    consecutiveStopLossTicks += 1;
    if (consecutiveStopLossTicks < 2) {
      log(
        cfg.profile,
        `⚠️ Просадка ${dayDropPct.toFixed(2)}% <= -${stopLossPct}% (подтверждение 1/2). Жду следующий тик перед закрытием.`
      );
      return;
    }
    log(
      cfg.profile,
      `АВАРИЙНЫЙ СТОП-ЛОСС (2/2): просадка ${dayDropPct.toFixed(2)}% <= -${stopLossPct}%. Закрываю позиции.`
    );
    state.stopLossTriggered = true;
    for (const entry of activeEntries) {
      await closePoolPositions(connection, user, entry, cfg, state, "Дневной стоп-лосс");
    }
    saveState(state);
    await sendTelegram(
      cfg,
      `🛑 <b>Дневной стоп-лосс (-${stopLossPct}%)</b>\n` +
        `Просадка: <b>${dayDropPct.toFixed(2)}%</b>. Все позиции закрыты, средства возвращены на кошелёк.`
    );
    return;
  } else {
    consecutiveStopLossTicks = 0;
  }

  // Daily Telegram digest (once per UTC day after 18:00 UTC)
  const utcHour = new Date().getUTCHours();
  if (utcHour >= 18 && state.lastDailyReportUtc !== todayUtc) {
    state.lastDailyReportUtc = todayUtc;
    saveState(state);
    const posLines = activeEntries.length
      ? activeEntries
          .map(
            (e) =>
              `• <b>${e.meta.pairKey}</b>: $${e.lpUsd.toFixed(2)} | ${
                e.inRange ? "🟢 в диапазоне" : "🟡 вне диапазона"
              } | комиссии $${e.unclaimedUsd.toFixed(4)}`
          )
          .join("\n")
      : "• Нет открытых позиций";
    const qLine = lpQualityPct !== null ? `\nLP Quality Index: <b>${lpQualityPct.toFixed(0)}%</b>` : "";
    await sendTelegram(
      cfg,
      `📊 <b>Дневная сводка (${getProfileBadge(cfg.profile)})</b>\n` +
        `Оценка: <b>$${totalEquityUsd.toFixed(2)}</b> (${
          dayDropPct >= 0 ? "+" : ""
        }${dayDropPct.toFixed(2)}%)${qLine}\n` +
        `SOL: $${solPrice.toFixed(2)} | Кошелёк: ${balances.sol.toFixed(
          4
        )} SOL + $${balances.usdc.toFixed(2)} USDC\n\n` +
        posLines
    );
  }

  const openPoolAddrs = new Set(activeEntries.map((e) => e.poolAddressStr));
  const entriesAllowed = !state.stopLossTriggered && !settings.pause_entries;

  // 0) Direct token deposit check (single-sided X without swap, multi-pool & capped)
  if (entriesAllowed) {
    const openedDirect = await openDirectTokenPosition(
      connection,
      user,
      cfg,
      settings,
      solPrice,
      state,
      openPoolAddrs,
      totalEquityUsd,
      lpUsd
    );
    if (openedDirect) return;
  }

  // 1) Open new positions if enabled pools are below target count and enough free capital
  const enabledSet = new Set(settings.enabled_pools);
  const openEnabledCount = activeEntries.filter((e) => enabledSet.has(e.meta.pairKey)).length;
  let openedNew = false;
  if (openEnabledCount < maxPoolsTarget && entriesAllowed) {
    const remainingSlots = maxPoolsTarget - openEnabledCount;
    openedNew = await openBestPosition(
      connection,
      user,
      cfg,
      settings,
      solPrice,
      state,
      openPoolAddrs,
      remainingSlots
    );
  }

  // 1a) Top up active in-range positions if idle SOL/USDC remains
  if (!openedNew && entriesAllowed && activeEntries.length > 0) {
    await topUpActivePosition(
      connection,
      user,
      cfg,
      settings,
      solPrice,
      state,
      activeEntries,
      totalEquityUsd
    );
  }

  // 1b) Smart Rotation
  const hoursSinceRotation = (Date.now() - (state.lastRotationAt || 0)) / 3600000;
  if (
    settings.allocation_mode === "smart_rotation" &&
    activeEntries.length > 0 &&
    entriesAllowed &&
    hoursSinceRotation >= settings.rotation_cooldown_hours
  ) {
    for (const entry of activeEntries) {
      const domSymbol = entry.yUsd >= entry.xUsd ? entry.meta.ySymbol : entry.meta.xSymbol;
      const domAsset: "SOL" | "USDC" | "OTHER" =
        domSymbol === "SOL" ? "SOL" : domSymbol === "USDC" ? "USDC" : "OTHER";
      const target = await findBetterRotationTarget(
        cfg,
        entry.poolAddressStr,
        settings,
        openPoolAddrs,
        domAsset
      );
      if (!target) continue;

      log(
        cfg.profile,
        `[УМНЫЙ ПЕРЕЛИВ] ${entry.meta.pairKey} (${target.currentFeePct.toFixed(
          2
        )}%/д) -> ${target.targetMeta.pairKey} (${target.targetFeePct.toFixed(
          2
        )}%/д, без свапов). Переношу позицию...`
      );
      const closed = await closePoolPositions(
        connection,
        user,
        entry,
        cfg,
        state,
        `Умный перелив в ${target.targetMeta.pairKey}`
      );
      if (closed && !cfg.dryRun) {
        state.rotationsCount = (state.rotationsCount || 0) + 1;
        state.lastRotationAt = Date.now();
        saveState(state);
        appendEvent(cfg.profile, {
          mode: "live",
          event: "ROTATE",
          pool: `${entry.meta.pairKey}->${target.targetMeta.pairKey}`,
          amountUsd: entry.lpUsd,
          feesUsd: entry.unclaimedUsd,
          gasSol: EST_TX_GAS_SOL,
          note: `${target.currentFeePct.toFixed(2)}%/д -> ${target.targetFeePct.toFixed(2)}%/д`,
        });
        await sendTelegram(
          cfg,
          `🔄 <b>Умный перелив (без свапов)</b>\n` +
            `${entry.meta.pairKey} (${target.currentFeePct.toFixed(2)}%/д) → ` +
            `<b>${target.targetMeta.pairKey}</b> (${target.targetFeePct.toFixed(2)}%/д)`
        );
        const otherOpen = new Set(openPoolAddrs);
        otherOpen.delete(entry.poolAddressStr);
        await sleep(4000);
        await openBestPosition(connection, user, cfg, settings, solPrice, state, otherOpen, 1);
      }
      break;
    }
  }

  // 2) Maintain each active position (claim fees, monitor range, rebalance if needed)
  for (const entry of activeEntries) {
    const tr: { outOfRangeSince: number | null; lastRebalanceAt: number } =
      state.pools[entry.poolAddressStr] || { outOfRangeSince: null, lastRebalanceAt: 0 };

    if (entry.unclaimedUsd >= cfg.claimFeesMinUsd) {
      log(
        cfg.profile,
        `[${entry.meta.pairKey}] Накоплено $${entry.unclaimedUsd.toFixed(2)} комиссий. Собираю...`
      );
      const claimTxs = await entry.dlmm.claimAllRewardsByPosition({
        owner: user.publicKey,
        position: entry.userPositions[0],
      });
      let claimedOk = false;
      let lastClaimSig: string | undefined;
      for (const tx of claimTxs) {
        const r = await executeOrSimulate(
          connection,
          tx,
          [user],
          cfg.dryRun,
          cfg.profile,
          `Сбор комиссий ${entry.meta.pairKey}`
        );
        if (r.ok && !cfg.dryRun) {
          state.totalGasSol += EST_TX_GAS_SOL;
          claimedOk = true;
          lastClaimSig = r.sig;
        }
      }
      if (claimedOk && !cfg.dryRun) {
        await entry.dlmm.refetchStates().catch(() => {});
        state.totalFeesClaimedUsd += entry.unclaimedUsd;
        state.pendingFeeDigestUsd = (state.pendingFeeDigestUsd || 0) + entry.unclaimedUsd;
        state.pendingFeeDigestCount = (state.pendingFeeDigestCount || 0) + 1;
        state.pendingFeeDigestByPool = state.pendingFeeDigestByPool || {};
        state.pendingFeeDigestByPool[entry.meta.pairKey] =
          (state.pendingFeeDigestByPool[entry.meta.pairKey] || 0) + entry.unclaimedUsd;
        saveState(state);
        appendEvent(cfg.profile, {
          mode: "live",
          event: "CLAIM",
          pool: entry.meta.pairKey,
          feesUsd: entry.unclaimedUsd,
          gasSol: EST_TX_GAS_SOL,
          txSig: lastClaimSig,
          note: "Сбор комиссий",
        });
      }
    }

    if (entry.inRange) {
      if (tr.outOfRangeSince !== null) {
        log(cfg.profile, `[${entry.meta.pairKey}] Цена вернулась в коридор ${entry.binRangeTxt}.`);
        tr.outOfRangeSince = null;
        state.pools[entry.poolAddressStr] = tr;
        saveState(state);
      }
      continue;
    }

    const now = Date.now();
    if (tr.outOfRangeSince === null) {
      tr.outOfRangeSince = now;
      state.pools[entry.poolAddressStr] = tr;
      saveState(state);
      log(
        cfg.profile,
        `[${entry.meta.pairKey}] Цена вышла за пределы ${entry.binRangeTxt} (активный бин ${entry.activeBin.binId}). Ждём ${cfg.outOfRangeWaitMinutes} мин.`
      );
      continue;
    }

    const waitedMin = (now - tr.outOfRangeSince) / 60000;
    const hoursSinceRebal = (now - tr.lastRebalanceAt) / 3600000;
    log(
      cfg.profile,
      `[${entry.meta.pairKey}] Вне коридора ${waitedMin.toFixed(0)}/${
        cfg.outOfRangeWaitMinutes
      } мин (куллдаун ${hoursSinceRebal.toFixed(1)}/${cfg.rebalanceCooldownHours} ч)`
    );

    if (
      entriesAllowed &&
      waitedMin >= cfg.outOfRangeWaitMinutes &&
      hoursSinceRebal >= cfg.rebalanceCooldownHours
    ) {
      log(cfg.profile, `[${entry.meta.pairKey}] Выполняю авто-ребаланс (без свапов)...`);
      const closed = await closePoolPositions(
        connection,
        user,
        entry,
        cfg,
        state,
        "Авто-ребаланс"
      );
      if (closed && !cfg.dryRun) {
        tr.outOfRangeSince = null;
        tr.lastRebalanceAt = Date.now();
        state.rebalancesCount += 1;
        state.pools[entry.poolAddressStr] = tr;
        saveState(state);
        const otherOpen = new Set(openPoolAddrs);
        otherOpen.delete(entry.poolAddressStr);
        await sleep(4000);
        await openBestPosition(connection, user, cfg, settings, solPrice, state, otherOpen, 1);
      }
    }
  }

  // 3) 12-hour fee digest (replaces noisy per-claim messages)
  const nowMs = Date.now();
  const twelveHoursMs = 12 * 3600 * 1000;
  if (!state.lastFeeDigestAt) {
    state.lastFeeDigestAt = nowMs;
    saveState(state);
  } else if (nowMs - state.lastFeeDigestAt >= twelveHoursMs) {
    const sumUsd = state.pendingFeeDigestUsd || 0;
    const cnt = state.pendingFeeDigestCount || 0;
    const byPool = state.pendingFeeDigestByPool || {};
    state.lastFeeDigestAt = nowMs;
    state.pendingFeeDigestUsd = 0;
    state.pendingFeeDigestCount = 0;
    state.pendingFeeDigestByPool = {};
    saveState(state);
    if (sumUsd >= 0.01 && cnt > 0) {
      const poolLines = Object.entries(byPool)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `• <b>${k}</b>: +$${v.toFixed(2)}`)
        .join("\n");
      await sendTelegram(
        cfg,
        `💰 <b>Сводка комиссий за 12ч</b>\n` +
          `${poolLines}\n\n` +
          `Итого собрано: <b>+$${sumUsd.toFixed(2)}</b> (сборов: ${cnt})\n` +
          `К сбору сейчас: $${unclaimedUsd.toFixed(2)}`
      );
    }
  }
}

async function main() {
  const profile = resolveProfile();
  const cfg = loadConfig(profile);
  const user = parseKeypair(cfg.privateKey);
  if (!cfg.rpcUrl) {
    throw new Error("METEORA_RPC_URL пустой в .env");
  }
  const releaseLock = acquireProcessLock(profile);
  const connection = new Connection(cfg.rpcUrl, "confirmed");
  const state = loadState(profile);
  const once = process.argv.includes("--once");

  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      stopping = true;
      log(profile, `Получен ${sig}, завершаю работу...`);
      saveState(state);
      releaseLock();
      process.exit(0);
    });
  }
  process.on("exit", () => releaseLock());

  log(
    profile,
    `Старт Meteora Dual Bot [${getProfileBadge(profile)}] | Режим: ${
      cfg.dryRun ? "DRY_RUN (тест)" : "LIVE (реальные средства)"
    } | Кошелёк: ${user.publicKey.toBase58()}`
  );

  if (!once && cfg.startDelaySec > 0) {
    log(profile, `Пауза старта ${cfg.startDelaySec} сек для разнесения RPC-запросов...`);
    await sleep(cfg.startDelaySec * 1000);
  }

  if (once) {
    await tick(connection, user, cfg, state);
    return;
  }

  while (!stopping) {
    try {
      await tick(connection, user, cfg, state);
    } catch (e: any) {
      const msg = e?.message || String(e);
      log(profile, `Ошибка цикла: ${msg}`);
      state.lastError = msg;
      saveState(state);
    }
    await sleep(cfg.pollIntervalSeconds * 1000);
  }
}

main().catch((e) => {
  console.error("Фатальная ошибка Meteora Dual Bot:", e.message || e);
  process.exit(1);
});
