import { openAuthedSocket, type SocketFactory } from '../api/ws';

export interface CameraFrame {
  kind: number;
  stream: number;
  seq: number;
  data: ArrayBuffer;
}

export interface LocationLike {
  protocol: string;
  hostname: string;
  host: string;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/**
 * Build the WebSocket URL for `/api/camera`.
 *
 * Production `8.138.129.114` exposes `/wind-v2/api/camera` ONLY over TLS 443 (`wss:`);
 * HTTP port 80 explicitly returns 403 for camera routes even when the frontend page
 * itself is served from `http://8.138.129.114/data`. Browsers allow upgrading `http:`
 * pages to `wss://8.138.129.114/...` (valid Let's Encrypt IP certificate).
 * Plaintext `ws:` is used only on loopback (`localhost` / `127.0.0.1`) for local Vite proxy debugging.
 */
export function cameraWsUrl(
  apiBase: string,
  gatewayId = 'rpi5',
  loc: LocationLike = window.location
): string {
  const proto = loc.protocol === 'https:' || !isLoopbackHost(loc.hostname) ? 'wss:' : 'ws:';
  const base = apiBase.replace(/\/+$/, '');
  const params = new URLSearchParams({ gateway_id: gatewayId });
  return `${proto}//${loc.host}${base}/api/camera?${params.toString()}`;
}

export function cameraFrame(data: ArrayBuffer): CameraFrame {
  if (data.byteLength <= 9) throw new Error('相机分片为空或不完整');
  const view = new DataView(data);
  const kind = view.getUint8(0);
  const seq = view.getUint32(5);
  if (kind > 1 || (kind === 0 && (seq !== 0 || data.byteLength > 65545)) || data.byteLength > 2097161) {
    throw new Error('相机分片无效或超出上限');
  }
  return { kind, stream: view.getUint32(1), seq, data: data.slice(9) };
}

/** Select the latest playable range after startup or a skipped GOP. */
export function livePosition(ranges: TimeRanges, current: number): number {
  if (!ranges.length) return current;
  const last = ranges.length - 1;
  const start = ranges.start(last);
  const end = ranges.end(last);
  return current < start || current >= end || end - current > 3 ? Math.max(start, end - 0.25) : current;
}

export type CameraLifecycleState = 'connecting' | 'buffering' | 'playing' | 'error';

export interface CameraStatusEvent {
  state: CameraLifecycleState;
  message: string;
  closeCode?: number;
}

export interface CameraPlayerController {
  dispose: () => void;
  /** 开始录制当前观看的实时流（原始 fMP4 分片，无损保存为 MP4）。 */
  startRecording: () => void;
  /** 停止录制并返回已录制的 MP4 Blob；无有效数据时返回 null。 */
  stopRecording: () => Blob | null;
}

export function startCameraPlayer(
  video: HTMLVideoElement,
  url: string,
  token: string,
  onStatus: (ev: CameraStatusEvent) => void,
  factory?: SocketFactory
): CameraPlayerController {
  if (!token.trim()) {
    onStatus({ state: 'error', message: '请先在连接设置中填写生产只读 token（勿使用本地默认 wind-dev-token）' });
    return { dispose: () => {}, startRecording: () => {}, stopRecording: () => null };
  }
  if (typeof MediaSource === 'undefined') {
    onStatus({ state: 'error', message: '此浏览器不支持 MSE 实时视频（iOS Safari 等请改用桌面 Chrome/Edge）' });
    return { dispose: () => {}, startRecording: () => {}, stopRecording: () => null };
  }
  const source = new MediaSource();
  const objectUrl = URL.createObjectURL(source);
  video.src = objectUrl;
  let stopped = false;
  let buffer: SourceBuffer | null = null;
  let stream: number | null = null;
  let initialized = false;
  let lastSeq = 0;
  let pending: CameraFrame | null = null;
  let appending: CameraFrame | null = null;
  let operation: 'append' | 'remove' | null = null;
  let socket: ReturnType<typeof openAuthedSocket> | null = null;
  // 保留初始分片（ftyp+moov），保证中途开始录制时仍能生成可独立播放的 MP4。
  let initSegment: CameraFrame | null = null;
  let recording = false;
  let recordHasInit = false;
  const recordChunks: Blob[] = [];

  const fail = (message: string, closeCode?: number) => {
    if (stopped) return;
    onStatus({ state: 'error', message, closeCode });
    socket?.close();
    stopped = true;
  };
  const pump = () => {
    if (stopped || !buffer || buffer.updating) return;
    try {
      if (buffer.buffered.length) {
        const end = buffer.buffered.end(buffer.buffered.length - 1);
        if (buffer.buffered.start(0) < end - 15) {
          operation = 'remove';
          buffer.remove(0, end - 15);
          return;
        }
      }
      if (pending) {
        appending = pending;
        pending = null;
        operation = 'append';
        buffer.appendBuffer(appending.data);
      }
    } catch {
      fail('视频缓冲失败，请点击重新连接');
    }
  };
  const updated = () => {
    if (stopped || !buffer) return;
    if (operation === 'append' && appending?.kind === 1) {
      video.currentTime = livePosition(buffer.buffered, video.currentTime);
      socket?.send({ type: 'ack', stream: appending.stream, seq: appending.seq });
      onStatus({ state: 'playing', message: '实时画面（H.264 fMP4）' });
      void video.play().catch(() => onStatus({ state: 'playing', message: '已收到视频帧，请点击播放器播放按钮' }));
    }
    appending = null;
    operation = null;
    pump();
  };
  const bufferError = () => fail('视频解码失败，请点击重新连接');
  const opened = () => {
    if (stopped) return;
    onStatus({ state: 'buffering', message: '已建立加密通道，等待网关相机关键帧…' });
    socket = openAuthedSocket(
      url,
      token,
      {
        onMessage(msg) {
          if (stopped) return;
          if (msg.type !== 'init' || stream !== null || !Number.isInteger(msg.stream) || typeof msg.mime !== 'string') {
            fail('相机初始化消息无效');
            return;
          }
          if (!MediaSource.isTypeSupported(msg.mime)) {
            fail(`此浏览器不支持相机编码 ${msg.mime}`);
            return;
          }
          try {
            stream = msg.stream as number;
            buffer = source.addSourceBuffer(msg.mime);
            buffer.addEventListener('updateend', updated);
            buffer.addEventListener('error', bufferError);
          } catch {
            fail('无法初始化浏览器 MSE 解码缓冲');
          }
        },
        onBinary(data) {
          if (stopped) return;
          try {
            const frame = cameraFrame(data);
            if (
              !buffer ||
              frame.stream !== stream ||
              pending ||
              (frame.kind === 0 && initialized) ||
              (frame.kind === 1 && (!initialized || frame.seq <= lastSeq))
            ) {
              throw new Error();
            }
            if (frame.kind === 0) {
              initialized = true;
              initSegment = frame;
            } else {
              lastSeq = frame.seq;
            }
            pending = frame;
            pump();
            if (recording) {
              recordChunks.push(new Blob([frame.data]));
              if (frame.kind === 0) recordHasInit = true;
            }
          } catch {
            fail('相机分片顺序或大小无效');
          }
        },
        onClose(info) {
          if (stopped) return;
          const msg =
            info.code === 1011
              ? '网关相机当前离线或连接超时（code 1011，现场树莓派未在线时不推流）'
              : info.detail;
          onStatus({ state: 'error', message: msg, closeCode: info.code });
          stopped = true;
        },
      },
      factory
    );
  };
  source.addEventListener('sourceopen', opened, { once: true });
  onStatus({ state: 'connecting', message: '正在连接相机通道…' });
  return {
    dispose() {
      stopped = true;
      recording = false;
      recordChunks.length = 0;
      socket?.close();
      source.removeEventListener('sourceopen', opened);
      if (buffer) {
        buffer.removeEventListener('updateend', updated);
        buffer.removeEventListener('error', bufferError);
        if (source.readyState === 'open') buffer.abort();
      }
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(objectUrl);
    },
    startRecording() {
      if (stopped || recording) return;
      recordChunks.length = 0;
      recordHasInit = false;
      if (initSegment) {
        recordChunks.push(new Blob([initSegment.data]));
        recordHasInit = true;
      }
      recording = true;
    },
    stopRecording() {
      if (!recording) return null;
      recording = false;
      if (!recordHasInit || recordChunks.length < 2) return null;
      return new Blob(recordChunks, { type: 'video/mp4' });
    },
  };
}