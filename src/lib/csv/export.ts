// ============================================================
// export.ts — 历史有效帧导出为 CSV（浏览器端）
// ============================================================
// 数据源：GET /api/frames（读取 token + 游标分页，limit 最大 1000）。
// 对每帧 raw_hex 做 ATK-IMU901 解析，六轴帧展开为物理量；其它消息
// 类型保留原始字段。所有 *_ns 用十进制字符串，不经过 Number 精度丢失。
// ============================================================

import { api, type ApiConfig } from "@/lib/api/client";
import type { FrameRecord, FramesQuery } from "@/lib/api/types";
import { parseImuFrameHex, type SensorRangeConfig } from "@/lib/protocol/imu";
import { formatWallClockNs, parseNs } from "@/lib/utils/ns";

const CSV_HEADER = [
  "gateway_id",
  "channel_id",
  "session_id",
  "utc_ns",
  "utc_time_utc",
  "monotonic_ns",
  "message_id",
  "message_name",
  "ax_m_s2",
  "ay_m_s2",
  "az_m_s2",
  "gx_dps",
  "gy_dps",
  "gz_dps",
  "acc_mag_m_s2",
  "gyro_mag_dps",
  "raw_hex",
].join(",");

export const MESSAGE_NAMES: Record<number, string> = {
  0x01: "attitude",
  0x02: "quaternion",
  0x03: "six_axis",
  0x06: "port_status",
};

export interface ExportOptions {
  gatewayId: string;
  channelId: string;
  sessionId?: string;
  sinceNs?: string;
  untilNs?: string;
  /** 省略时保留所有有效消息；六轴为 0x03。 */
  messageId?: number;
  /** 帧数上限，防止浏览器一次性累积过多行导致内存膨胀。 */
  maxFrames: number;
  range: SensorRangeConfig;
  onProgress?: (fetched: number, done: boolean) => void;
}

export interface ExportResult {
  frames: number;
  truncated: boolean;
  filename: string;
}

function csvField(value: string | number): string {
  const s = String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function frameRow(
  f: FrameRecord,
  gatewayId: string,
  channelId: string,
  range: SensorRangeConfig
): string {
  const parsed = parseImuFrameHex(f.raw_hex, range);
  const name = MESSAGE_NAMES[f.message_id] ?? "unknown";
  let ax = "";
  let ay = "";
  let az = "";
  let gx = "";
  let gy = "";
  let gz = "";
  let acc = "";
  let gyr = "";
  if (parsed.valid && parsed.payload.kind === "six_axis") {
    const s = parsed.payload;
    ax = s.ax.toFixed(6);
    ay = s.ay.toFixed(6);
    az = s.az.toFixed(6);
    gx = s.gx.toFixed(4);
    gy = s.gy.toFixed(4);
    gz = s.gz.toFixed(4);
    acc = s.accMagnitude.toFixed(6);
    gyr = s.gyroMagnitude.toFixed(4);
  }
  const wall = (() => {
    const ns = parseNs(f.utc_ns);
    return ns !== null ? formatWallClockNs(ns) : "";
  })();

  return [
    gatewayId,
    channelId,
    f.session_id,
    f.utc_ns,
    wall,
    f.monotonic_ns,
    f.message_id,
    name,
    ax,
    ay,
    az,
    gx,
    gy,
    gz,
    acc,
    gyr,
    f.raw_hex,
  ]
    .map(csvField)
    .join(",");
}

function exportFilename(gatewayId: string, channelId: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const ts =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `imu_${gatewayId}_${channelId}_${ts}.csv`;
}

/** 触发浏览器下载文本文件（带 UTF-8 BOM，避免 Excel 打开中文乱码）。 */
export function downloadTextFile(filename: string, text: string, mime = "text/csv"): void {
  const blob = new Blob(["\uFEFF" + text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 游标翻页拉取有效帧并导出 CSV。返回导出统计，便于 UI 提示「完整 / 截断」。
 */
export async function exportFramesCsv(
  cfg: ApiConfig,
  opts: ExportOptions,
  signal?: AbortSignal
): Promise<ExportResult> {
  const q: FramesQuery = {
    gateway_id: opts.gatewayId,
    channel_id: opts.channelId,
    limit: 1000,
  };
  if (opts.sessionId) q.session_id = opts.sessionId;
  if (opts.sinceNs) q.since_ns = opts.sinceNs;
  if (opts.untilNs) q.until_ns = opts.untilNs;
  if (opts.messageId !== undefined) q.message_id = opts.messageId;

  const rows: string[] = [CSV_HEADER];
  let cursor: string | null = null;
  let fetched = 0;
  let truncated = false;

  for (;;) {
    if (signal?.aborted) throw new DOMException("已取消", "AbortError");
    const page = await api.framesPage(cfg, q, cursor, signal);
    for (const f of page.frames) {
      rows.push(frameRow(f, opts.gatewayId, opts.channelId, opts.range));
      fetched++;
      if (fetched >= opts.maxFrames) {
        truncated = true;
        break;
      }
    }
    opts.onProgress?.(fetched, false);
    if (truncated) break;
    if (page.next_cursor === null) break;
    cursor = page.next_cursor;
  }

  const filename = exportFilename(opts.gatewayId, opts.channelId);
  downloadTextFile(filename, rows.join("\r\n"));
  return { frames: fetched, truncated, filename };
}