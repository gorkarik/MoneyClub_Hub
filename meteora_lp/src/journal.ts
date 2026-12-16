import fs from "fs";
import path from "path";
import { BotProfile, getDataDir } from "./config";

const EVENTS_HEADER =
  "ts,iso,mode,event,pool,amount_usd,fees_usd,gas_sol,tx_sig,note\n";
const SNAPSHOTS_HEADER =
  "ts,iso,mode,sol_price,wallet_usd,lp_usd,unclaimed_usd,total_usd,hodl_usd,in_range_count,positions_count,sol_balance,usdc_balance\n";

function csvEscape(v: string | number | undefined | null): string {
  const s = String(v ?? "");
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function ensureFile(dir: string, filePath: string, header: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, header, "utf-8");
  }
}

export function appendEvent(
  profile: BotProfile,
  params: {
    mode: "live" | "dry_run";
    event: string;
    pool: string;
    amountUsd?: number;
    feesUsd?: number;
    gasSol?: number;
    txSig?: string;
    note?: string;
  }
): void {
  const dir = getDataDir(profile);
  const filePath = path.join(dir, "events.csv");
  ensureFile(dir, filePath, EVENTS_HEADER);
  const ts = Math.floor(Date.now() / 1000);
  const iso = new Date(ts * 1000).toISOString();
  const row = [
    ts,
    iso,
    params.mode,
    params.event,
    params.pool,
    (params.amountUsd ?? 0).toFixed(4),
    (params.feesUsd ?? 0).toFixed(4),
    (params.gasSol ?? 0).toFixed(6),
    params.txSig ?? "",
    params.note ?? "",
  ]
    .map(csvEscape)
    .join(",");
  fs.appendFileSync(filePath, row + "\n", "utf-8");
}

export function appendSnapshot(
  profile: BotProfile,
  params: {
    mode: "live" | "dry_run";
    solPrice: number;
    walletUsd: number;
    lpUsd: number;
    unclaimedUsd: number;
    totalUsd: number;
    hodlUsd: number;
    inRangeCount: number;
    positionsCount: number;
    solBalance: number;
    usdcBalance: number;
  }
): void {
  const dir = getDataDir(profile);
  const filePath = path.join(dir, "snapshots.csv");
  ensureFile(dir, filePath, SNAPSHOTS_HEADER);
  const ts = Math.floor(Date.now() / 1000);
  const iso = new Date(ts * 1000).toISOString();
  const row = [
    ts,
    iso,
    params.mode,
    params.solPrice.toFixed(4),
    params.walletUsd.toFixed(4),
    params.lpUsd.toFixed(4),
    params.unclaimedUsd.toFixed(4),
    params.totalUsd.toFixed(4),
    params.hodlUsd.toFixed(4),
    params.inRangeCount,
    params.positionsCount,
    params.solBalance.toFixed(6),
    params.usdcBalance.toFixed(4),
  ]
    .map(csvEscape)
    .join(",");
  fs.appendFileSync(filePath, row + "\n", "utf-8");
}
