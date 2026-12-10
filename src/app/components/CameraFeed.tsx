// ============================================================
// CameraFeed.tsx — 海康固定机位 H.264 fMP4 按需实时监控组件（v2 协议版）
// ============================================================
// 适用仓库：/var/www/digital-twin/src/app/components/CameraFeed.tsx
// 数据链路：海康 192.168.1.64 子码流 102 (H.264 640x360@25fps)
//          → 树莓派 5 wind-camera (按需零转码 fMP4 封装)
//          → 云端 WSS /wind-v2/api/camera?gateway_id=rpi5 (5s 首消息鉴权 + 单分片 ACK 流控)
//          → 浏览器原生 MSE (MediaSource) <video> 播放
//
// 红线约束：
//   1. 严禁把 token 写入源码或拼入 URL 查询参数；直接复用 useWindV2() 的 settings.token。
//   2. 生产 http://8.138.129.114 页面必须通过 cameraWsUrl() 升级连 wss://8.138.129.114/...（HTTP 80 相机路由固定 403）。
//   3. 组件挂载时开流，卸载时立即 close WebSocket（触发树莓派自动回收空闲 FFmpeg）。
//   4. 离线（1011）或鉴权失败（1008）时如实展示原因并提供手动「重新连接」按钮，禁止后台轮询重连。
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Camera, Circle, Maximize, Minimize, RefreshCw, Square, Wifi, WifiOff } from "lucide-react";
import { useWindV2 } from "../context/WindV2Context";
import {
  cameraWsUrl,
  startCameraPlayer,
  type CameraPlayerController,
  type CameraStatusEvent,
} from "@/lib/camera/player";

interface CameraFeedProps {
  /** 指定网关 ID；默认优先取当前选中的真实网关，回退 'rpi5' */
  gatewayId?: string;
  title?: string;
}

export function CameraFeed({
  gatewayId,
  title = "固定机位实时监控（H.264）",
}: CameraFeedProps) {
  const { settings, hasToken, selectedGatewayId } = useWindV2();
  const targetGateway = gatewayId || selectedGatewayId || "rpi5";

  const [status, setStatus] = useState<CameraStatusEvent>({
    state: "connecting",
    message: "正在初始化视频通道…",
  });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [recordError, setRecordError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<CameraPlayerController | null>(null);

  const endpointUrl = cameraWsUrl(settings.apiBase, targetGateway);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (!hasToken) {
      setStatus({
        state: "error",
        message: "尚未配置读取 token，请先点击右上角「连接设置」填入生产只读 token",
      });
      return;
    }
    const controller = startCameraPlayer(el, endpointUrl, settings.token, setStatus);
    playerRef.current = controller;
    return () => {
      playerRef.current = null;
      controller.dispose();
    };
  }, [endpointUrl, settings.token, hasToken, reloadNonce]);

  useEffect(() => {
    if (!recording) {
      setRecordSeconds(0);
      return;
    }
    const startedAt = Date.now();
    setRecordSeconds(0);
    const timer = window.setInterval(() => {
      setRecordSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 250);
    return () => window.clearInterval(timer);
  }, [recording]);

  const formatSeconds = useCallback(
    (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`,
    []
  );

  const downloadRecording = useCallback(
    (blob: Blob) => {
      const url = URL.createObjectURL(blob);
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const a = document.createElement("a");
      a.href = url;
      a.download = `camera-${targetGateway}-${ts}.mp4`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    [targetGateway]
  );

  const toggleRecording = useCallback(() => {
    const controller = playerRef.current;
    if (!controller) return;
    if (recording) {
      const blob = controller.stopRecording();
      setRecording(false);
      if (blob) {
        setRecordError(null);
        downloadRecording(blob);
      } else {
        setRecordError("录制时长过短，未捕获到有效视频分片，请重新录制");
      }
    } else {
      setRecordError(null);
      controller.startRecording();
      setRecording(true);
    }
  }, [recording, downloadRecording]);

  const handleReconnect = useCallback(() => {
    setRecording(false);
    setRecordError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      containerRef.current?.requestFullscreen().catch(() => {});
      setIsFullscreen(true);
    } else {
      document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  }, []);

  useEffect(() => {
    const handler = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", handler);
    return () => document.removeEventListener("fullscreenchange", handler);
  }, []);

  const isPlaying = status.state === "playing";
  const isError = status.state === "error";

  return (
    <div
      ref={containerRef}
      className={`rounded-lg border bg-[#1a3c31]/50 overflow-hidden transition-all ${
        isFullscreen
          ? "fixed inset-0 z-50 rounded-none border-0 bg-black flex flex-col"
          : "border-[#27684f]/30"
      }`}
    >
      {/* 标题栏 */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-[#27684f]/20 bg-[#132e25]/80">
        <div className="flex items-center gap-2">
          <Camera className="h-4 w-4 text-[#7bb896]" />
          <span className="text-sm font-medium text-[#e2f1ea]">{title}</span>
          <span className="rounded bg-[#0f251d] px-1.5 py-0.5 text-[11px] font-mono text-[#81a898]">
            {targetGateway}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-mono ${
              isPlaying
                ? "bg-emerald-500/15 text-emerald-300"
                : isError
                  ? "bg-red-500/15 text-red-300"
                  : "bg-amber-500/15 text-amber-300"
            }`}
          >
            {isPlaying ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
            {isPlaying ? "实时推流中" : isError ? "未连接" : "握手中"}
          </span>

          <button
            type="button"
            onClick={toggleRecording}
            disabled={!isPlaying}
            title={recording ? "停止并下载当前录制的视频" : "录制当前观看的实时画面并下载"}
            className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-xs font-mono transition-colors ${
              recording
                ? "bg-red-500/20 text-red-300 hover:bg-red-500/30"
                : "bg-[#27684f]/15 text-[#7bb896] hover:bg-[#27684f]/30 disabled:opacity-40 disabled:cursor-not-allowed"
            }`}
          >
            {recording ? (
              <>
                <Square className="h-3 w-3" />
                {formatSeconds(recordSeconds)}
              </>
            ) : (
              <>
                <Circle className="h-3 w-3" />
                录制
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleReconnect}
            title="手动重连相机通道"
            className="p-1.5 rounded hover:bg-[#27684f]/20 text-[#81a898] hover:text-[#e2f1ea] transition-colors"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            title={isFullscreen ? "退出全屏" : "全屏查看"}
            className="p-1.5 rounded hover:bg-[#27684f]/20 text-[#81a898] hover:text-[#e2f1ea] transition-colors"
          >
            {isFullscreen ? <Minimize className="h-3.5 w-3.5" /> : <Maximize className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {recordError && (
        <div className="px-4 py-1.5 border-b border-red-500/20 bg-red-500/10 text-red-300 text-xs font-mono">
          {recordError}
        </div>
      )}

      {/* 视频主体 */}
      <div className={`relative bg-[#0a1f1a] ${isFullscreen ? "flex-1" : "aspect-video"}`}>
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          controls
          onError={() =>
            setStatus({ state: "error", message: "浏览器视频解码异常，请点击重新连接" })
          }
          className={`w-full h-full object-contain bg-black ${isPlaying ? "block" : "opacity-0"}`}
        />

        {recording && (
          <div className="absolute top-2 left-2 z-10 flex items-center gap-1.5 rounded bg-red-500/85 px-2 py-0.5 text-[11px] font-mono text-white pointer-events-none">
            <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
            REC {formatSeconds(recordSeconds)}
          </div>
        )}

        {!isPlaying && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#0a1f1a]/95 gap-3 px-6 text-center">
            {isError ? (
              <>
                <AlertCircle className="h-10 w-10 text-red-400/70" />
                <span className="text-red-300 text-sm font-mono">相机通道未就绪</span>
                <span className="text-[#81a898] text-xs max-w-md leading-relaxed">
                  {status.message}
                </span>
                <button
                  type="button"
                  onClick={handleReconnect}
                  className="mt-1 inline-flex items-center text-xs bg-[#27684f]/15 hover:bg-[#27684f]/30 text-[#7bb896] px-4 py-2 rounded transition-colors border border-[#27684f]/40"
                >
                  <RefreshCw className="h-3 w-3 mr-1.5" /> 重新连接
                </button>
              </>
            ) : (
              <>
                <div className="h-10 w-10 animate-spin rounded-full border-2 border-[#27684f] border-t-transparent" />
                <span className="text-[#7bb896] text-sm font-mono">{status.message}</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* 底部协议状态栏 */}
      <div className="flex items-center justify-between px-4 py-1.5 border-t border-[#27684f]/15 bg-[#132e25]/60 text-[11px] text-[#6d8f80] font-mono">
        <span className="truncate">{endpointUrl}</span>
        <span className="shrink-0 ml-3">WSS · H.264 fMP4 (MSE)</span>
      </div>
    </div>
  );
}