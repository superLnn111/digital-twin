// ============================================================
// CsvExportDialog.tsx — 历史有效帧导出 CSV 弹窗
// ============================================================
// 按通道 / 会话 / 时间范围 / 消息类型筛选，游标翻页拉取并生成 CSV 下载。
// 数据源为 GET /api/frames（读取 token 认证），不依赖树莓派实时链路。
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, FileDown, Loader2, X } from "lucide-react";
import { CHANNELS, CHANNEL_LABEL, type ChannelId, type SessionSummary } from "@/lib/api/types";
import { api } from "@/lib/api/client";
import { exportFramesCsv, type ExportResult } from "@/lib/csv/export";
import { useWindV2 } from "../context/WindV2Context";

interface Props {
  initialChannel: ChannelId;
  onClose: () => void;
}

/** datetime-local 输入（本地时区）转 UTC 纳秒字符串。 */
function dtToNs(value: string): string | undefined {
  if (!value) return undefined;
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) return undefined;
  return (BigInt(ms) * 1000000n).toString();
}

type Status = "idle" | "loading" | "done" | "error" | "aborted";

export function CsvExportDialog({ initialChannel, onClose }: Props) {
  const { settings, snapshot, selectedGatewayId } = useWindV2();
  const gatewayId = snapshot?.gateway_id ?? selectedGatewayId ?? "rpi5";
  const range = useMemo(
    () => ({ accRangeG: settings.accRangeG, gyroRangeDps: settings.gyroRangeDps }),
    [settings.accRangeG, settings.gyroRangeDps]
  );

  const [channel, setChannel] = useState<ChannelId>(initialChannel);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionId, setSessionId] = useState("");
  const [messageFilter, setMessageFilter] = useState<"six_axis" | "all">("six_axis");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [maxFrames, setMaxFrames] = useState(50000);
  const [status, setStatus] = useState<Status>("idle");
  const [fetched, setFetched] = useState(0);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // 打开时拉取会话列表（用于「按会话」筛选）
  useEffect(() => {
    let alive = true;
    api
      .sessions({ base: settings.apiBase, token: settings.token }, gatewayId)
      .then((ss) => alive && setSessions(ss))
      .catch(() => alive && setSessions([]));
    return () => {
      alive = false;
    };
  }, [settings.apiBase, settings.token, gatewayId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const handleExport = useCallback(async () => {
    setStatus("loading");
    setFetched(0);
    setResult(null);
    setErrorMsg(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const r = await exportFramesCsv(
        { base: settings.apiBase, token: settings.token },
        {
          gatewayId,
          channelId: channel,
          sessionId: sessionId || undefined,
          sinceNs: dtToNs(since),
          untilNs: dtToNs(until),
          messageId: messageFilter === "six_axis" ? 0x03 : undefined,
          maxFrames,
          range,
          onProgress: (n) => setFetched(n),
        },
        controller.signal
      );
      setResult(r);
      setStatus("done");
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") setStatus("aborted");
      else {
        setStatus("error");
        setErrorMsg(e instanceof Error ? e.message : String(e));
      }
    } finally {
      abortRef.current = null;
    }
  }, [settings.apiBase, settings.token, gatewayId, channel, sessionId, since, until, messageFilter, maxFrames, range]);

  const handleCancel = () => abortRef.current?.abort();

  const busy = status === "loading";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-[#27684f]/40 bg-[#132e25] p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-base font-semibold text-[#47a87a]">
            <FileDown className="h-5 w-5" /> 导出历史数据 CSV
          </h3>
          <button onClick={onClose} className="text-[#81a898] hover:text-[#d6e8d8]">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4">
          {/* 通道选择 */}
          <div>
            <label className="mb-1 block text-xs text-[#81a898]">通道</label>
            <div className="flex gap-1">
              {CHANNELS.map((c) => (
                <button
                  key={c}
                  onClick={() => setChannel(c)}
                  disabled={busy}
                  className={`rounded px-3 py-1.5 text-xs transition-colors ${
                    channel === c
                      ? "bg-[#47a87a] text-[#0f251d]"
                      : "bg-[#27684f]/20 text-[#81a898] hover:bg-[#27684f]/40"
                  }`}
                >
                  {CHANNEL_LABEL[c]}
                </button>
              ))}
            </div>
          </div>

          {/* 会话 + 消息类型 */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs text-[#81a898]">会话（实验标签）</label>
              <select
                value={sessionId}
                onChange={(e) => setSessionId(e.target.value)}
                disabled={busy}
                className="w-full rounded-md border border-[#27684f]/40 bg-[#0f251d] px-3 py-2 text-sm text-[#d6e8d8] outline-none focus:border-[#47a87a]"
              >
                <option value="">全部会话</option>
                {sessions.map((s) => (
                  <option key={s.session_id} value={s.session_id}>
                    {s.session_id}（{s.frames} 帧）
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[#81a898]">消息类型</label>
              <select
                value={messageFilter}
                onChange={(e) => setMessageFilter(e.target.value as "six_axis" | "all")}
                disabled={busy}
                className="w-full rounded-md border border-[#27684f]/40 bg-[#0f251d] px-3 py-2 text-sm text-[#d6e8d8] outline-none focus:border-[#47a87a]"
              >
                <option value="six_axis">仅六轴（0x03）</option>
                <option value="all">全部消息</option>
              </select>
            </div>
          </div>

          {/* 时间范围 */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs text-[#81a898]">开始时间（可选）</label>
              <input
                type="datetime-local"
                value={since}
                onChange={(e) => setSince(e.target.value)}
                disabled={busy}
                style={{ colorScheme: "dark" }}
                className="w-full rounded-md border border-[#27684f]/40 bg-[#0f251d] px-3 py-2 text-sm text-[#d6e8d8] outline-none focus:border-[#47a87a]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[#81a898]">结束时间（可选）</label>
              <input
                type="datetime-local"
                value={until}
                onChange={(e) => setUntil(e.target.value)}
                disabled={busy}
                style={{ colorScheme: "dark" }}
                className="w-full rounded-md border border-[#27684f]/40 bg-[#0f251d] px-3 py-2 text-sm text-[#d6e8d8] outline-none focus:border-[#47a87a]"
              />
            </div>
          </div>

          {/* 帧数上限 */}
          <div>
            <label className="mb-1 block text-xs text-[#81a898]">最大导出帧数</label>
            <input
              type="number"
              min={1}
              max={200000}
              value={maxFrames}
              onChange={(e) => setMaxFrames(Math.max(1, Math.min(200000, Number(e.target.value) || 1)))}
              disabled={busy}
              className="w-full rounded-md border border-[#27684f]/40 bg-[#0f251d] px-3 py-2 text-sm text-[#d6e8d8] outline-none focus:border-[#47a87a]"
            />
            <p className="mt-1 text-[11px] text-[#6d8f80]">
              历史数据总量大（已达数千万帧），建议按时间范围或会话筛选，避免导出文件过大。
            </p>
          </div>

          {/* 状态提示 */}
          {status !== "idle" && (
            <div className="rounded border border-[#27684f]/30 bg-[#0f251d] px-3 py-2 text-xs text-[#d6e8d8]">
              {status === "loading" && (
                <span className="flex items-center gap-2 text-[#81a898]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在拉取，已 {fetched.toLocaleString()} 帧…
                </span>
              )}
              {status === "done" && result && (
                <span className="text-green-400">
                  已导出 {result.frames.toLocaleString()} 帧到 {result.filename}
                  {result.truncated ? "（已达帧数上限，结果被截断）" : "（完整）"}
                </span>
              )}
              {status === "aborted" && <span className="text-yellow-400">已取消导出</span>}
              {status === "error" && <span className="text-red-400">导出失败：{errorMsg}</span>}
            </div>
          )}
        </div>

        <div className="mt-6 flex justify-end gap-2">
          {busy ? (
            <button
              onClick={handleCancel}
              className="rounded-md border border-[#27684f]/40 px-4 py-2 text-sm text-[#81a898] transition-colors hover:bg-[#27684f]/20"
            >
              取消
            </button>
          ) : (
            <button
              onClick={onClose}
              className="rounded-md border border-[#27684f]/40 px-4 py-2 text-sm text-[#81a898] transition-colors hover:bg-[#27684f]/20"
            >
              关闭
            </button>
          )}
          <button
            onClick={handleExport}
            disabled={busy}
            className="flex items-center gap-2 rounded-md bg-[#47a87a] px-4 py-2 text-sm font-medium text-[#0f251d] transition-colors hover:bg-[#5cc08f] disabled:opacity-50"
          >
            <Download className="h-4 w-4" /> 导出
          </button>
        </div>
      </div>
    </div>
  );
}