import DLMM, { StrategyType, autoFillYByStrategy } from "@meteora-ag/dlmm";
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
  ALLOWED_POOLS,
  DIRECT_TOKEN_MINTS,
  BotConfig,
  BotState,
  LivePositionSnapshot,
  PoolMeta,
  UserMeteoraSettings,
  getWalletBalances,
  loadConfig,
  loadState,
  loadUserSettings,
  parseKeypair,
  recommendedMaxPools,
  saveState,
} from "./config";
import { appendEvent, appendSnapshot } from "./journal";
import { findBetterRotationTarget, pickBestWhitelistedPool } from "./pool-selector";
import { sendTelegram } from "./telegram";

const PRIORITY_MICROLAMPORTS = 50_000;
const EST_TX_GAS_SOL = 0.0002;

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
  inRange: boolean;
  binRangeTxt: string;
}

function log(msg: string) {
  console.log(`${new Date().toISOString().replace("T", " ").slice(0, 19)} [METEORA] ${msg}`);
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
    const res = await fetch(
      "https://dlmm.datapi.meteora.ag/pools/BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
      { signal: AbortSignal.timeout(6000) }
    );
    if (res.ok) {
      const d = (await res.json()) as any;
      if (Number(d.current_price) > 0) return Number(d.current_price);
    }
  } catch {
    // fallback to on-chain active bin
  }
  const refPool = await DLMM.create(
    connection,
    new PublicKey("BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y")
  );
  const { activeBin } = await refPool.getPositionsByUserAndLbPair();
  return Number(refPool.fromPricePerLamport(Number(activeBin.price)));
}

async function executeOrSimulate(
  connection: Connection,
  tx: Transaction,
  signers: Keypair[],
  dryRun: boolean,
  label: string
): Promise<{ ok: boolean; sig?: string }> {
  attachPriorityFee(tx);
  tx.feePayer = signers[0].publicKey;
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;

  if (dryRun) {
    const sim = await connection.simulateTransaction(tx, signers);
    if (sim.value.err) {
      log(`[DRY_RUN] Симуляция "${label}" вернула ошибку: ${JSON.stringify(sim.value.err)}`);
      return { ok: false };
    }
    log(
      `[DRY_RUN] Симуляция "${label}" прошла УСПЕШНО (CU: ${sim.value.unitsConsumed ?? "?"}). Деньги НЕ списаны.`
    );
    return { ok: true };
  }

  const sig = await sendAndConfirmTransaction(connection, tx, signers, {
    commitment: "confirmed",
    skipPreflight: false,
  });
  log(`[LIVE] "${label}" выполнено! Tx: https://solscan.io/tx/${sig}`);
  return { ok: true, sig };
}

async function findAllActivePositions(
  connection: Connection,
  userPubkey: PublicKey,
  cfg: BotConfig,
  solPrice: number,
  state: BotState
): Promise<ActivePoolEntry[]> {
  // Poll only tracked pools + default pool to stay safely under Helius Free Tier limits
  const tracked = Object.keys(state.pools || {}).filter((a) => Boolean(ALLOWED_POOLS[a]));
  const poolAddrs = Array.from(
    new Set([
      ...(state.activePoolAddress && ALLOWED_POOLS[state.activePoolAddress]
        ? [state.activePoolAddress]
        : []),
      ...tracked,
      cfg.defaultPoolAddress.toBase58(),
    ])
  );

  const found: ActivePoolEntry[] = [];
  for (const addr of poolAddrs) {
    const meta = ALLOWED_POOLS[addr];
    if (!meta) continue;
    try {
      const pk = new PublicKey(addr);
      const dlmm = await DLMM.create(connection, pk);
      const { activeBin, userPositions } = await dlmm.getPositionsByUserAndLbPair(userPubkey);
      if (userPositions.length === 0) continue;

      const poolRatio = Number(dlmm.fromPricePerLamport(Number(activeBin.price)));
      const yUsdPrice = meta.ySymbol === "SOL" ? solPrice : 1.0;
      const xUsdPrice = poolRatio * yUsdPrice;

      let lpUsd = 0;
      let unclaimedUsd = 0;
      let xUsd = 0;
      let yUsd = 0;
      for (const pos of userPositions) {
        const d = pos.positionData;
        const px = (Number(d.totalXAmount) / 10 ** meta.xDecimals) * xUsdPrice;
        const py = (Number(d.totalYAmount) / 10 ** meta.yDecimals) * yUsdPrice;
        xUsd += px;
        yUsd += py;
        lpUsd += px + py;
        unclaimedUsd +=
          (Number(d.feeX) / 10 ** meta.xDecimals) * xUsdPrice +
          (Number(d.feeY) / 10 ** meta.yDecimals) * yUsdPrice;
      }

      const first = userPositions[0].positionData;
      const inRange = activeBin.binId >= first.lowerBinId && activeBin.binId <= first.upperBinId;
      found.push({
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
        inRange,
        binRangeTxt: `[${first.lowerBinId}..${first.upperBinId}]`,
      });
    } catch {
      // ignore transient RPC timeout on a single pool
    }
  }
  return found;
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
  const balances = await getWalletBalances(connection, user.publicKey);
  const spendableSol = Math.max(0, balances.sol - cfg.minSolReserve);
  const spendableSolUsd = spendableSol * solPrice;
  const spendableUsdc = balances.usdc;
  const totalAvailableUsd = spendableSolUsd + spendableUsdc;

  if (balances.sol < cfg.minSolReserve) {
    if (excludePools.size === 0) {
      log(
        `СТОП: Недостаточно SOL для безопасного резерва газа/залога (нужно >= ${cfg.minSolReserve} SOL, сейчас ${balances.sol.toFixed(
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

  // Split available balance across remaining slots only if each slot still meets minDeployPerPositionUsd
  const slots = Math.max(1, remainingSlots);
  const perSlotUsd = totalAvailableUsd / slots;
  const share = slots > 1 && perSlotUsd >= cfg.minDeployPerPositionUsd ? 1 / slots : 1.0;

  const deploySol = spendableSol * share;
  const deployUsdc = spendableUsdc * share;
  const deploySolUsd = deploySol * solPrice;
  const deployTotalUsd = deploySolUsd + deployUsdc;
  const minSideUsd = Math.min(deploySolUsd, deployUsdc);

  log(
    `Свободные средства для входа: ${spendableSol.toFixed(4)} SOL ($${spendableSolUsd.toFixed(
      2
    )}) + $${spendableUsdc.toFixed(2)} USDC (доля слота ${(share * 100).toFixed(0)}%, резерв ${
      cfg.minSolReserve
    } SOL защищён)`
  );

  let assetMode: "SOL_AND_USDC" | "USDC_ONLY" | "SOL_ONLY";
  if (excludePools.size === 0 && minSideUsd >= 5 && minSideUsd >= deployTotalUsd * 0.3) {
    assetMode = "SOL_AND_USDC";
  } else if (deployUsdc >= deploySolUsd && deployUsdc >= minRequired) {
    assetMode = "USDC_ONLY";
  } else if (deploySolUsd >= minRequired) {
    assetMode = "SOL_ONLY";
  } else {
    return false;
  }

  const picked = await pickBestWhitelistedPool(connection, cfg, settings, assetMode, excludePools);
  if (!picked) {
    log(`Нет свободного консервативного пула для режима ${assetMode}.`);
    return false;
  }
  log(`Автовыбор пула: ${picked.reason}`);

  const dlmm = await DLMM.create(connection, picked.address);
  const { activeBin } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
  const meta = picked.meta;
  const bins = cfg.rangeBinsEachSide;

  let minBinId: number;
  let maxBinId: number;
  let totalXAmount: BN;
  let totalYAmount: BN;
  let strategyType = StrategyType.Spot;
  let modeDesc = "";

  if (assetMode === "SOL_AND_USDC" && meta.xSymbol === "SOL" && meta.ySymbol === "USDC") {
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
    modeDesc = `Двусторонний Spot [${minBinId}..${maxBinId}] (${(
      Number(totalXAmount) / 1e9
    ).toFixed(4)} SOL + $${(Number(totalYAmount) / 1e6).toFixed(2)} USDC)`;
  } else if (assetMode === "USDC_ONLY" && meta.ySymbol === "USDC") {
    minBinId = activeBin.binId - bins;
    maxBinId = activeBin.binId;
    totalXAmount = new BN(0);
    totalYAmount = new BN(Math.floor(deployUsdc * 0.99 * 1e6));
    strategyType = StrategyType.BidAsk;
    modeDesc = `Односторонний USDC BidAsk [${minBinId}..${maxBinId}] ($${(
      Number(totalYAmount) / 1e6
    ).toFixed(2)} USDC в ${meta.label})`;
  } else if (meta.ySymbol === "SOL") {
    minBinId = activeBin.binId - bins;
    maxBinId = activeBin.binId;
    totalXAmount = new BN(0);
    totalYAmount = new BN(Math.floor(deploySol * 0.99 * 1e9));
    strategyType = StrategyType.BidAsk;
    modeDesc = `Односторонний SOL BidAsk [${minBinId}..${maxBinId}] (${(
      Number(totalYAmount) / 1e9
    ).toFixed(4)} SOL в ${meta.label})`;
  } else {
    minBinId = activeBin.binId;
    maxBinId = activeBin.binId + bins;
    totalXAmount = new BN(Math.floor(deploySol * 0.99 * 1e9));
    totalYAmount = new BN(0);
    strategyType = StrategyType.BidAsk;
    modeDesc = `Односторонний SOL BidAsk [${minBinId}..${maxBinId}] (${(
      Number(totalXAmount) / 1e9
    ).toFixed(4)} SOL в ${meta.label})`;
  }

  const singleSidedX = totalXAmount.gt(new BN(0)) && totalYAmount.isZero();
  const strategyParams = singleSidedX
    ? { minBinId, maxBinId, strategyType, singleSidedX: true }
    : { minBinId, maxBinId, strategyType };

  const quote = await dlmm.quoteCreatePosition({ strategy: strategyParams });
  log(
    `Предпроверка Meteora (${meta.label}): позиций=${quote.positionCount}, возвратный залог=${quote.positionCost.toFixed(
      4
    )} SOL, невозвратные binArrays=${quote.binArrayCost.toFixed(4)} SOL`
  );

  if (quote.binArrayCost > 0.001) {
    log(
      `ОТМЕНА БЕЗОПАСНОСТИ: неинициализированные бины (потеря ${quote.binArrayCost.toFixed(4)} SOL).`
    );
    return false;
  }
  if (quote.positionCount > 1) {
    log(`ОТМЕНА БЕЗОПАСНОСТИ: диапазон требует ${quote.positionCount} позиций вместо 1.`);
    return false;
  }

  const solSpent = totalYAmount.isZero()
    ? Number(totalXAmount) / 1e9
    : meta.ySymbol === "SOL"
    ? Number(totalYAmount) / 1e9
    : 0;
  if (balances.sol - solSpent - quote.positionCost < 0.03) {
    log("ОТМЕНА БЕЗОПАСНОСТИ: после оплаты залога позиции останется < 0.03 SOL на газ.");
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

  log(`Готовлю вход: ${modeDesc}`);
  const res = await executeOrSimulate(
    connection,
    tx,
    [user, posKp],
    cfg.dryRun,
    `Открытие позиции ${modeDesc}`
  );
  if (res.ok && !cfg.dryRun) {
    const addrStr = picked.address.toBase58();
    state.activePoolAddress = addrStr;
    state.pools[addrStr] = {
      outOfRangeSince: null,
      lastRebalanceAt: Date.now(),
    };
    state.totalGasSol += EST_TX_GAS_SOL;
    saveState(state);
    appendEvent({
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
  excludePools: Set<string>
): Promise<boolean> {
  const balances = await getWalletBalances(connection, user.publicKey);
  if (balances.sol < 0.09) return false;

  const enabledSet = new Set(settings.enabled_pools);
  const openPairs = new Set<string>();
  for (const ex of excludePools) {
    const m = ALLOWED_POOLS[ex];
    if (m) openPairs.add(m.pairKey);
  }

  for (const [sym, info] of Object.entries(DIRECT_TOKEN_MINTS)) {
    const amt = balances.tokens[sym] || 0;
    if (amt <= 0.0001) continue;
    const meta = ALLOWED_POOLS[info.poolAddress];
    if (!meta || !enabledSet.has(meta.pairKey)) continue;
    if (excludePools.has(info.poolAddress) || openPairs.has(meta.pairKey)) continue;

    try {
      const pk = new PublicKey(info.poolAddress);
      const dlmm = await DLMM.create(connection, pk);
      const { activeBin } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
      const poolRatio = Number(dlmm.fromPricePerLamport(Number(activeBin.price)));
      const yUsd = meta.ySymbol === "SOL" ? solPrice : 1.0;
      const xUsdPrice = poolRatio * yUsd;
      const tokenUsd = amt * xUsdPrice;

      if (tokenUsd < 15) {
        log(`На кошельке найден ${sym} (${amt.toFixed(4)} ≈ $${tokenUsd.toFixed(2)}), меньше минимума $15 — пропускаю.`);
        continue;
      }

      const bins = cfg.rangeBinsEachSide;
      const minBinId = activeBin.binId;
      const maxBinId = activeBin.binId + bins;
      const totalXAmount = new BN(Math.floor(amt * 0.99 * 10 ** info.decimals));
      const totalYAmount = new BN(0);
      const strategyParams = {
        minBinId,
        maxBinId,
        strategyType: StrategyType.BidAsk,
        singleSidedX: true,
      };

      const quote = await dlmm.quoteCreatePosition({ strategy: strategyParams });
      log(
        `Прямой вход ${sym} (${meta.label}): позиций=${quote.positionCount}, возвратный залог=${quote.positionCost.toFixed(4)} SOL, binArrays=${quote.binArrayCost.toFixed(4)} SOL`
      );
      if (quote.binArrayCost > 0.001 || quote.positionCount > 1) {
        log(`ОТМЕНА БЕЗОПАСНОСТИ (${sym}): binArrayCost=${quote.binArrayCost.toFixed(4)}, posCount=${quote.positionCount}`);
        continue;
      }
      if (balances.sol - quote.positionCost < 0.03) {
        log(`ОТМЕНА БЕЗОПАСНОСТИ (${sym}): после залога останется < 0.03 SOL на газ.`);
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

      const modeDesc = `Односторонний ${sym} BidAsk [${minBinId}..${maxBinId}] (${(amt * 0.99).toFixed(4)} ${sym} ≈ $${tokenUsd.toFixed(2)} в ${meta.label}, без свапа)`;
      log(`Готовлю прямой вход: ${modeDesc}`);
      const res = await executeOrSimulate(connection, tx, [user, posKp], cfg.dryRun, `Прямое открытие ${modeDesc}`);
      if (res.ok && !cfg.dryRun) {
        state.pools[info.poolAddress] = {
          outOfRangeSince: null,
          lastRebalanceAt: Date.now(),
        };
        state.totalGasSol += EST_TX_GAS_SOL;
        saveState(state);
        appendEvent({
          mode: "live",
          event: "OPEN",
          pool: meta.pairKey,
          amountUsd: tokenUsd,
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
      log(`Ошибка прямого входа ${sym}: ${e?.message || e}`);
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
        `Закрытие ${entry.meta.label} (${reason})`
      );
      if (!r.ok) {
        allOk = false;
      } else if (!cfg.dryRun) {
        state.totalGasSol += EST_TX_GAS_SOL;
        state.totalFeesClaimedUsd += entry.unclaimedUsd;
        appendEvent({
          mode: "live",
          event: "CLOSE",
          pool: entry.meta.pairKey,
          amountUsd: entry.lpUsd,
          feesUsd: entry.unclaimedUsd,
          gasSol: EST_TX_GAS_SOL,
          txSig: r.sig,
          note: reason,
        });
      }
    }
  }
  return allOk;
}

async function computeWalletTokensUsd(
  tokens: Record<string, number>,
  solPrice: number
): Promise<number> {
  let total = 0;
  for (const [sym, info] of Object.entries(DIRECT_TOKEN_MINTS)) {
    const amt = tokens[sym] || 0;
    if (amt <= 0.0001) continue;
    const meta = ALLOWED_POOLS[info.poolAddress];
    if (!meta) continue;
    try {
      const res = await fetch(
        `https://dlmm.datapi.meteora.ag/pools/${info.poolAddress}`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (!res.ok) continue;
      const d = (await res.json()) as any;
      const tokenXPrice = Number(d?.token_x?.price || 0);
      const fallbackPrice =
        Number(d?.current_price || 0) * (meta.ySymbol === "SOL" ? solPrice : 1.0);
      const priceUsd = tokenXPrice > 0 ? tokenXPrice : fallbackPrice;
      if (priceUsd > 0) {
        total += amt * priceUsd;
      }
    } catch {
      // skip on transient network timeout so tick never crashes
    }
  }
  return total;
}

async function tick(connection: Connection, user: Keypair, cfg: BotConfig, state: BotState) {
  const settings = loadUserSettings();
  const solPrice = await fetchSolPriceUsd(connection);
  const balances = await getWalletBalances(connection, user.publicKey);
  const extraTokensUsd = await computeWalletTokensUsd(balances.tokens, solPrice);
  const activeEntries = await findAllActivePositions(
    connection,
    user.publicKey,
    cfg,
    solPrice,
    state
  );

  const lpUsd = activeEntries.reduce((s, e) => s + e.lpUsd, 0);
  const unclaimedUsd = activeEntries.reduce((s, e) => s + e.unclaimedUsd, 0);
  const walletUsd = balances.sol * solPrice + balances.usdc + extraTokensUsd;
  const totalEquityUsd = walletUsd + lpUsd + unclaimedUsd;

  if (state.hodlAnchorSol <= 0 && state.hodlAnchorUsdc <= 0 && totalEquityUsd > 0) {
    // Establish initial HODL benchmark (50/50 equivalent of starting equity)
    state.hodlAnchorSol = (totalEquityUsd / 2) / Math.max(solPrice, 1);
    state.hodlAnchorUsdc = totalEquityUsd / 2;
  }
  const hodlUsd =
    state.hodlAnchorSol > 0 || state.hodlAnchorUsdc > 0
      ? state.hodlAnchorSol * solPrice + state.hodlAnchorUsdc
      : totalEquityUsd;

  const todayUtc = new Date().toISOString().slice(0, 10);
  if (state.dayAnchorUtc !== todayUtc || state.dayStartEquityUsd <= 0) {
    state.dayAnchorUtc = todayUtc;
    state.dayStartEquityUsd = totalEquityUsd;
    state.stopLossTriggered = false;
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
  const maxPoolsTarget = Math.max(1, Math.min(settings.enabled_pools.length, byCapital, modeCap));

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
    };
  });

  state.mode = cfg.dryRun ? "dry_run" : "live";
  state.walletAddress = user.publicKey.toBase58();
  state.updatedAt = Math.floor(Date.now() / 1000);
  state.solPriceUsd = Number(solPrice.toFixed(4));
  state.walletSol = Number(balances.sol.toFixed(6));
  state.walletUsdc = Number(balances.usdc.toFixed(4));
  state.walletFreeUsd = Number(walletUsd.toFixed(4));
  state.lpUsd = Number(lpUsd.toFixed(4));
  state.unclaimedUsd = Number(unclaimedUsd.toFixed(4));
  state.totalUsd = Number(totalEquityUsd.toFixed(4));
  state.hodlUsd = Number(hodlUsd.toFixed(4));
  state.maxPoolsTarget = maxPoolsTarget;
  state.positions = posSnapshots;
  state.lastError = "";
  saveState(state);

  const inRangeCount = activeEntries.filter((e) => e.inRange).length;
  appendSnapshot({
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

  log(
    `SOL=$${solPrice.toFixed(2)} | Оценка=$${totalEquityUsd.toFixed(2)} (${
      dayDropPct >= 0 ? "+" : ""
    }${dayDropPct.toFixed(2)}% за день) | Пулов=${activeEntries.length}/${maxPoolsTarget} | LP=$${lpUsd.toFixed(
      2
    )} | Комиссии=$${unclaimedUsd.toFixed(4)}`
  );

  // Daily stop-loss protection
  if (dayDropPct <= -cfg.dailyStopLossPct) {
    if (state.stopLossTriggered && activeEntries.length === 0) {
      return;
    }
    log(
      `АВАРИЙНЫЙ СТОП-ЛОСС: просадка ${dayDropPct.toFixed(2)}% <= -${cfg.dailyStopLossPct}%. Закрываю позиции.`
    );
    state.stopLossTriggered = true;
    for (const entry of activeEntries) {
      await closePoolPositions(connection, user, entry, cfg, state, "Дневной стоп-лосс");
    }
    saveState(state);
    await sendTelegram(
      cfg,
      `🛑 <b>Дневной стоп-лосс (-${cfg.dailyStopLossPct}%)</b>\n` +
        `Просадка: <b>${dayDropPct.toFixed(2)}%</b>. Все позиции закрыты, деньги возвращены на ваш кошелёк.`
    );
    return;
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
    await sendTelegram(
      cfg,
      `📊 <b>Дневная сводка</b>\n` +
        `Оценка: <b>$${totalEquityUsd.toFixed(2)}</b> (${
          dayDropPct >= 0 ? "+" : ""
        }${dayDropPct.toFixed(2)}%)\n` +
        `SOL: $${solPrice.toFixed(2)} | Кошелёк: ${balances.sol.toFixed(
          4
        )} SOL + $${balances.usdc.toFixed(2)} USDC\n\n` +
        posLines
    );
  }

  const openPoolAddrs = new Set(activeEntries.map((e) => e.poolAddressStr));

  // 0) Direct token deposit check (JUP, JLP, WBTC, cbBTC on wallet -> single-sided X without swap)
  if (!state.stopLossTriggered) {
    const openedDirect = await openDirectTokenPosition(
      connection,
      user,
      cfg,
      settings,
      solPrice,
      state,
      openPoolAddrs
    );
    if (openedDirect) return;
  }

  // 1) Open new positions if enabled pools are below target count and enough free capital
  const enabledSet = new Set(settings.enabled_pools);
  const openEnabledCount = activeEntries.filter((e) => enabledSet.has(e.meta.pairKey)).length;
  if (openEnabledCount < maxPoolsTarget && !state.stopLossTriggered) {
    const remainingSlots = maxPoolsTarget - openEnabledCount;
    await openBestPosition(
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

  // 1b) Smart Rotation: once per cooldown (default 24h), check if another enabled pool
  // yields >= 2x more and can be entered WITHOUT ANY SWAP using the dominant asset.
  const hoursSinceRotation = (Date.now() - (state.lastRotationAt || 0)) / 3600000;
  if (
    settings.allocation_mode === "smart_rotation" &&
    activeEntries.length > 0 &&
    !state.stopLossTriggered &&
    hoursSinceRotation >= settings.rotation_cooldown_hours
  ) {
    for (const entry of activeEntries) {
      const domSymbol = entry.yUsd >= entry.xUsd ? entry.meta.ySymbol : entry.meta.xSymbol;
      const domAsset: "SOL" | "USDC" | "OTHER" =
        domSymbol === "SOL" ? "SOL" : domSymbol === "USDC" ? "USDC" : "OTHER";
      const target = await findBetterRotationTarget(
        entry.poolAddressStr,
        settings,
        openPoolAddrs,
        domAsset
      );
      if (!target) continue;

      log(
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
        appendEvent({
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
        await new Promise((r) => setTimeout(r, 4000));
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
        `[${entry.meta.pairKey}] Накоплено $${entry.unclaimedUsd.toFixed(2)} комиссий. Собираю...`
      );
      const claimTxs = await entry.dlmm.claimAllRewardsByPosition({
        owner: user.publicKey,
        position: entry.userPositions[0],
      });
      for (const tx of claimTxs) {
        const r = await executeOrSimulate(
          connection,
          tx,
          [user],
          cfg.dryRun,
          `Сбор комиссий ${entry.meta.pairKey}`
        );
        if (r.ok && !cfg.dryRun) {
          state.totalGasSol += EST_TX_GAS_SOL;
          state.totalFeesClaimedUsd += entry.unclaimedUsd;
          appendEvent({
            mode: "live",
            event: "CLAIM",
            pool: entry.meta.pairKey,
            feesUsd: entry.unclaimedUsd,
            gasSol: EST_TX_GAS_SOL,
            txSig: r.sig,
            note: "Сбор комиссий",
          });
          await sendTelegram(
            cfg,
            `💸 <b>Собраны комиссии (${entry.meta.pairKey})</b>: +$${entry.unclaimedUsd.toFixed(2)}`
          );
        }
      }
    }

    if (entry.inRange) {
      if (tr.outOfRangeSince !== null) {
        log(`[${entry.meta.pairKey}] Цена вернулась в коридор ${entry.binRangeTxt}.`);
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
        `[${entry.meta.pairKey}] Цена вышла за пределы ${entry.binRangeTxt} (активный бин ${entry.activeBin.binId}). Ждём ${cfg.outOfRangeWaitMinutes} мин.`
      );
      continue;
    }

    const waitedMin = (now - tr.outOfRangeSince) / 60000;
    const hoursSinceRebal = (now - tr.lastRebalanceAt) / 3600000;
    log(
      `[${entry.meta.pairKey}] Вне коридора ${waitedMin.toFixed(0)}/${
        cfg.outOfRangeWaitMinutes
      } мин (куллдаун ${hoursSinceRebal.toFixed(1)}/${cfg.rebalanceCooldownHours} ч)`
    );

    if (waitedMin >= cfg.outOfRangeWaitMinutes && hoursSinceRebal >= cfg.rebalanceCooldownHours) {
      log(`[${entry.meta.pairKey}] Выполняю авто-ребаланс (без свопов)...`);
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
        await new Promise((r) => setTimeout(r, 4000));
        await openBestPosition(connection, user, cfg, settings, solPrice, state, otherOpen, 1);
      }
    }
  }
}

async function main() {
  const cfg = loadConfig();
  const user = parseKeypair(cfg.privateKey);
  const connection = new Connection(cfg.rpcUrl, "confirmed");
  const state = loadState();
  const once = process.argv.includes("--once");

  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      stopping = true;
      log(`Получен ${sig}, завершаю работу...`);
      saveState(state);
      process.exit(0);
    });
  }

  log(
    `Старт Meteora LP Bot | Режим: ${
      cfg.dryRun ? "DRY_RUN (тест)" : "LIVE (реальные средства)"
    } | Кошелёк: ${user.publicKey.toBase58()}`
  );

  if (once) {
    await tick(connection, user, cfg, state);
    return;
  }

  while (!stopping) {
    try {
      await tick(connection, user, cfg, state);
    } catch (e: any) {
      const msg = e?.message || String(e);
      log(`Ошибка цикла: ${msg}`);
      state.lastError = msg;
      saveState(state);
    }
    await new Promise((r) => setTimeout(r, cfg.pollIntervalSeconds * 1000));
  }
}

main().catch((e) => {
  console.error("Фатальная ошибка Meteora LP Bot:", e.message || e);
  process.exit(1);
});
