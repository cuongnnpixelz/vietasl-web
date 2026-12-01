/**
 * Real-time Canvas Streamer for ESP32 Smart Display
 * Captures Three.js WebGL canvas, downscales to display resolution (320x240),
 * compresses to lightweight JPEG, and streams binary frames over WebSockets.
 * 
 * Features:
 * - Smart frame-dropping (backpressure handling) to prevent lag accumulation
 * - Adaptive FPS throttling (15-25 FPS) to conserve phone battery and bandwidth
 * - Automatic reconnection and network metrics tracking (FPS, latency, KB/s)
 */


import type { SubtitleRange } from '../asl/subtitleRanges';

export type StreamStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
type DisconnectReason = 'ack-timeout' | 'frame-too-large' | 'receiver-error' | 'connection-lost';

export type ReplySource = 'browser' | 'board' | 'text';
export type TurnPhase = 'warmup' | 'ready' | 'signing' | 'speaking' | 'browser' | 'board' | 'processing' | 'avatar';
export interface Turn { phase: TurnPhase; id: number; retry: boolean; live?: boolean }

export interface StreamMetrics {
  turn: Turn | null;
  boardMic: boolean;
  status: StreamStatus;
  displayMode: 'detecting' | 'ack' | 'legacy';
  captureToAckMs: number | null;
  frameTiming: { encodeMs: number; prepMs: number; spiMs: number } | null;
  displayedFps: number;
  disconnectReason: DisconnectReason | null;
  effectiveJpegQuality: number;
  fps: number;
  kbps: number;
  framesSent: number;
  framesDropped: number;
  espIp: string;
  audioPacketsReceived: number;
  audioLevel: number; // 0 - 100% volume level
  orientation: 'portrait' | 'landscape';
}

export interface StreamConfig {
  espIp: string;
  port: number;
  targetWidth: number;
  targetHeight: number;
  targetFps: number;
  jpegQuality: number;
  orientation: 'portrait' | 'landscape';
}

const DEFAULT_CONFIG: StreamConfig = {
  espIp: '192.168.1.50',
  port: 81,
  targetWidth: 240,
  targetHeight: 320,
  targetFps: 20,
  jpegQuality: 0.65,
  orientation: 'portrait'
};

// Links2004 WebSockets defaults to a 15 KiB receive limit on ESP32.
const DEFAULT_FRAME_LIMIT = 15 * 1024;
const ACK_HEADER = 'ACK1';
const MIN_JPEG_QUALITY = 0.20;

export class CanvasStreamer {
  private config: StreamConfig;
  private ws: WebSocket | null = null;
  private turn: Turn | null = null;
  private boardMic = false;
  private replyRequest = 0;
  private pendingReply: ((id: number | null) => void) | null = null;
  private status: StreamStatus = 'disconnected';

  // Offscreen downscaler
  private offCanvas: HTMLCanvasElement | null = null;
  private offCtx: CanvasRenderingContext2D | null = null;

  // Transmission flow control
  private isSending: boolean = false;
  private caption = '';
  private activeRange: SubtitleRange | null = null;
  private captionLayout = { text: '', width: 0, lines: [] as SubtitleRange[] };
  private translation = '';
  private displayMode: StreamMetrics['displayMode'] = 'detecting';
  private detectUntil = 0;
  private pendingCapture: number | null = null;
  private prepared: { payload: Blob; capturedAt: number; encodeMs: number } | null = null;
  private captureGeneration = 0;
  private pendingEncodeMs = 0;
  private frameTiming: StreamMetrics['frameTiming'] = null;
  private displayedPeriod = 0;
  private displayedFps = 0;
  private captureToAckMs: number | null = null;
  private disconnectReason: DisconnectReason | null = null;
  private frameLimit = DEFAULT_FRAME_LIMIT;
  private effectiveJpegQuality: number;
  private retryAttempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private responseTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFrameTime: number = 0;
  private minFrameInterval: number;

  // Metrics
  private framesSent: number = 0;
  private framesDropped: number = 0;
  private bytesSentPeriod: number = 0;
  private framesSentPeriod: number = 0;
  private currentFps: number = 0;
  private currentKbps: number = 0;
  private metricsTimer: ReturnType<typeof setInterval> | null = null;

  // Audio stream from INMP441 on ESP32
  private audioPacketsReceived: number = 0;
  private audioLevel: number = 0;
  private audioListeners: Set<(pcm: Int16Array) => void> = new Set();
  private speechListeners: Set<(text: string) => void> = new Set();

  private listeners: Set<(metrics: StreamMetrics) => void> = new Set();

  constructor(customConfig: Partial<StreamConfig> = {}) {
    const savedIp = typeof window !== 'undefined' ? localStorage.getItem('vietasl_esp_ip') : null;
    this.config = {
      ...DEFAULT_CONFIG,
      ...customConfig,
      espIp: savedIp || customConfig.espIp || DEFAULT_CONFIG.espIp
    };
    this.minFrameInterval = 1000 / this.config.targetFps;
    this.effectiveJpegQuality = this.config.jpegQuality;
    this.initOffscreenCanvas();
  }

  private initOffscreenCanvas(): void {
    if (typeof document === 'undefined') return;
    this.offCanvas = document.createElement('canvas');
    this.offCanvas.width = this.config.targetWidth;
    this.offCanvas.height = this.config.targetHeight;
    this.offCtx = this.offCanvas.getContext('2d', { alpha: false });
  }

  public updateConfig(newConfig: Partial<StreamConfig>): void {
    if (newConfig.orientation) {
      if (newConfig.orientation === 'portrait') {
        newConfig.targetWidth = 240;
        newConfig.targetHeight = 320;
      } else {
        newConfig.targetWidth = 320;
        newConfig.targetHeight = 240;
      }
    }
    this.config = { ...this.config, ...newConfig };
    if (newConfig.jpegQuality !== undefined) this.effectiveJpegQuality = newConfig.jpegQuality;
    this.minFrameInterval = 1000 / this.config.targetFps;
    if (newConfig.espIp && typeof window !== 'undefined') {
      localStorage.setItem('vietasl_esp_ip', newConfig.espIp);
    }
    if (this.offCanvas && (newConfig.targetWidth || newConfig.targetHeight)) {
      this.resetPreparedFrame();
      this.offCanvas.width = this.config.targetWidth;
      this.offCanvas.height = this.config.targetHeight;
    }
    this.notifyMetrics();
  }

  public getConfig(): StreamConfig {
    return { ...this.config };
  }

  public connect(targetIp?: string): void {
    this.disconnect();
    if (targetIp) {
      this.updateConfig({ espIp: targetIp });
    }

    const cleanIp = this.config.espIp.replace(/^http(s)?:\/\//, '').replace(/\/.*$/, '');
    const wsUrl = `ws://${cleanIp}:${this.config.port}/ws`;

    this.setStatus('connecting');
    this.openSocket(wsUrl);
  }

  private openSocket(wsUrl: string): void {
    this.displayMode = 'detecting';
    this.lastFrameTime = -Infinity;
    try {
      const socket = new WebSocket(wsUrl);
      let openedAt: number | null = null;
      this.ws = socket;
      socket.binaryType = 'arraybuffer';
      this.responseTimer = setTimeout(() => this.scheduleReconnect(wsUrl, 'connection-lost'), 8000);

      socket.onopen = () => {
        if (socket !== this.ws) return;
        this.clearResponseTimer();
        this.detectUntil = performance.now() + 750;
        openedAt = performance.now();
        this.setStatus('connected');
        this.startMetricsTimer();
      };

      socket.onmessage = (event: MessageEvent) => {
        if (socket !== this.ws) return;
        if (typeof event.data === 'string') {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'display_ready') {
              this.displayMode = 'ack';
              if (data.dialog === true) {
                this.resetPreparedFrame();
                this.turn = { phase: 'warmup', id: 0, retry: false };
                this.boardMic = data.boardMic === true;
                this.notifyMetrics();
              }
              if (Number.isInteger(data.maxFrameBytes) && data.maxFrameBytes >= 1024) {
                this.frameLimit = Math.min(this.frameLimit, data.maxFrameBytes);
              }
            } else if (data.type === 'frame_done' && this.pendingCapture !== null) {
              this.clearResponseTimer();
              if (data.drawn === true) {
                this.captureToAckMs = Math.round(performance.now() - this.pendingCapture);
                this.displayedPeriod++;
                this.frameTiming = Number.isFinite(data.prepUs) && Number.isFinite(data.spiUs)
                  ? { encodeMs: this.pendingEncodeMs, prepMs: Math.round(data.prepUs / 1000), spiMs: Math.round(data.spiUs / 1000) }
                  : null;
                this.retryAttempts = 0;
              } else {
                this.framesDropped++;
              }
              this.pendingCapture = null;
              this.flushPreparedFrame(socket);
            } else if (data.type === 'turn' && this.turn && Number.isInteger(data.id)) {
              const previously = this.turn;
              this.turn = { id: data.id, phase: data.phase, live: data.live === true || data.phase === 'avatar', retry: data.retry === true };
              if (previously.id !== this.turn.id || !!previously.live !== !!this.turn.live)
                this.resetPreparedFrame();
              if (data.id !== previously.id && ['browser', 'board', 'processing'].includes(data.phase)) {
                if (this.pendingReply && data.request === this.replyRequest) this.pendingReply(data.id);
                else this.replyCommand('end', data.id);
              }
              this.notifyMetrics();
            } else if (data.type === 'reply_denied' && data.request === this.replyRequest) {
              this.pendingReply?.(null);
            } else if (data.type === 'audio_level') {
              this.audioPacketsReceived++;
              // data.rms typically 30 - 1500
              const normalized = Math.min(100, Math.max(0, Math.round(((data.rms - 35) / 350) * 100)));
              this.audioLevel = normalized;
              this.notifyMetrics();
            } else if (data.type === 'speech' && typeof data.text === 'string') {
              const spoken = data.text.trim();
              if (spoken && (!this.turn || (data.id === this.turn.id && this.turn.phase === 'processing'))) {
                console.log('[CanvasStreamer] Received speech from ESP32:', spoken);
                this.speechListeners.forEach((fn) => fn(spoken));
              }
            }
          } catch {}
        } else if (event.data instanceof ArrayBuffer) {
          const buffer = event.data;
          if (buffer.byteLength >= 8) {
            const header = new Uint8Array(buffer, 0, 4);
            // Check for 'A', 'U', 'D', 'O'
            if (header[0] === 0x41 && header[1] === 0x55 && header[2] === 0x44 && header[3] === 0x4f) {
              this.audioPacketsReceived++;
              const pcm16 = new Int16Array(buffer, 4);
              let sumSquares = 0;
              for (let i = 0; i < pcm16.length; i++) {
                sumSquares += pcm16[i] * pcm16[i];
              }
              const rms = Math.sqrt(sumSquares / pcm16.length);
              this.audioLevel = Math.min(100, Math.round((rms / 2500) * 100));
              this.audioListeners.forEach((fn) => fn(pcm16));
              this.notifyMetrics();
            }
          }
        }
      };

      socket.onclose = (event) => {
        if (socket !== this.ws) return;
        if (openedAt !== null && performance.now() - openedAt >= 10000) this.retryAttempts = 0;
        const reason = event.code === 1009 ? 'frame-too-large'
          : event.code === 1011 ? 'receiver-error' : 'connection-lost';
        if (event.code === 1009) this.frameLimit = Math.min(this.frameLimit, 12 * 1024);
        this.scheduleReconnect(wsUrl, reason);
      };

      socket.onerror = (e) => {
        if (socket !== this.ws) return;
        console.warn('[CanvasStreamer] WebSocket error:', e);
      };
    } catch (err) {
      console.error('[CanvasStreamer] Connection attempt failed:', err);
      this.scheduleReconnect(wsUrl, 'connection-lost');
    }
  }

  public disconnect(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryAttempts = 0;
    this.disconnectReason = null;
    this.frameLimit = DEFAULT_FRAME_LIMIT;
    this.effectiveJpegQuality = this.config.jpegQuality;
    this.closeSocket();
    this.setStatus('disconnected');
  }

  private scheduleReconnect(wsUrl: string, reason: DisconnectReason): void {
    this.closeSocket();
    this.disconnectReason = reason;
    const delay = 1000 * 2 ** Math.min(this.retryAttempts++, 3);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.openSocket(wsUrl);
    }, delay);
    this.setStatus('reconnecting');
  }

  private clearResponseTimer(): void {
    if (this.responseTimer !== null) clearTimeout(this.responseTimer);
    this.responseTimer = null;
  }

  public startReply(source: ReplySource): Promise<number | null> {
    if (!this.isConnected() || this.turn?.phase !== 'ready' || this.pendingReply ||
        (source === 'board' && !this.boardMic)) return Promise.resolve(null);
    return new Promise(resolve => {
      const request = ++this.replyRequest;
      const timer = setTimeout(() => this.pendingReply?.(null), 3500);
      this.pendingReply = id => {
        clearTimeout(timer);
        this.pendingReply = null;
        resolve(id);
      };
      try { this.ws!.send(JSON.stringify({ type: 'reply_start', source, request })); }
      catch { this.pendingReply?.(null); }
    });
  }

  public replyCommand(action: 'processing' | 'play' | 'end', id: number, retry = false, completed = false): void {
    if (this.isConnected() && this.turn?.id === id) {
      this.ws!.send(JSON.stringify({ type: 'reply_' + action, id, retry, completed: completed || undefined, live: completed || undefined }));
    }
  }

  private closeSocket(): void {
    this.pendingReply?.(null);
    this.turn = null;
    this.boardMic = false;
    this.clearResponseTimer();
    const socket = this.ws;
    this.ws = null;
    socket?.close();
    this.pendingCapture = null;
    this.resetPreparedFrame();
    this.frameTiming = null;
    this.displayedPeriod = this.displayedFps = 0;
    this.captureToAckMs = null;
    this.isSending = false;
    this.stopMetricsTimer();
    this.framesSentPeriod = this.bytesSentPeriod = 0;
  }

  public isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  private resetPreparedFrame(): void {
    this.captureGeneration++;
    this.prepared = null;
  }

  private flushPreparedFrame(socket: WebSocket): void {
    const frame = this.prepared;
    if (!frame || this.pendingCapture !== null) return;
    this.prepared = null;
    if (socket.bufferedAmount > 2048 || performance.now() - frame.capturedAt > Math.max(150, 2 * this.minFrameInterval)) {
      this.framesDropped++;
      return;
    }
    try {
      socket.send(frame.payload);
      if (this.displayMode === 'ack') {
        this.pendingCapture = frame.capturedAt;
        this.pendingEncodeMs = frame.encodeMs;
        this.responseTimer = setTimeout(() => this.scheduleReconnect(socket.url, 'ack-timeout'), 5000);
      }
      this.framesSent++;
      this.framesSentPeriod++;
      this.bytesSentPeriod += frame.payload.size;
    } catch (err) {
      this.framesDropped++;
      console.warn('[CanvasStreamer] Failed to send frame:', err);
    }
  }

  /**
   * Main capture hook called from Three.js render loop.
   * If streaming is active, draws the source WebGL canvas into the 320x240 buffer,
   * compresses to JPEG, and sends over WebSockets.
   */
  public captureAndSend(sourceCanvas: HTMLCanvasElement): void {
    const socket = this.ws;
    if (!socket || !this.isConnected() || !this.offCanvas || !this.offCtx) return;

    const turn = this.turn;
    if (turn && !turn.live) return;
    const now = performance.now();
    if (this.displayMode === 'detecting') {
      if (now < this.detectUntil) return;
      this.displayMode = 'legacy';
    }
    // 1. Throttle frame rate (e.g. max 22 FPS)
    if (now - this.lastFrameTime < this.minFrameInterval) {
      return;
    }

    // Encode ahead of the LCD acknowledgement, keeping only the latest candidate.
    if (this.isSending || socket.bufferedAmount > 2048) {
      this.framesDropped++;
      return;
    }

    const elapsed = now - this.lastFrameTime;
    this.lastFrameTime = Number.isFinite(elapsed) ? now - (elapsed % this.minFrameInterval) : now;
    this.isSending = true;
    const generation = this.captureGeneration;

    try {
      const sw = sourceCanvas.width;
      const sh = sourceCanvas.height;
      const tw = this.config.targetWidth;
      const th = this.config.targetHeight;

      const ctx = this.offCtx;
      ctx.fillStyle = '#e5e5e5';
      ctx.fillRect(0, 0, tw, th);
      const captionBottom = this.drawCaptions(ctx, tw);
      const top = Math.max(32, captionBottom + 4);
      const viewHeight = th - top;
      // Keep the full head in frame with a gentler crop than the previous 1.38x.
      const cropHeight = Math.max(sh * 0.74, Math.min(sh / 1.16, sw * th / tw));
      const scale = viewHeight / cropHeight;
      const cropWidth = Math.min(sw, tw / scale);
      const drawWidth = cropWidth * scale;
      ctx.drawImage(sourceCanvas, (sw - cropWidth) / 2, (sh - cropHeight) * 0.26,
        cropWidth, cropHeight, (tw - drawWidth) / 2, top, drawWidth, viewHeight);

      // 4. Compress to JPEG Blob
      const quality = this.effectiveJpegQuality;
      this.offCanvas.toBlob((blob) => {
        if (socket !== this.ws) return;
        this.isSending = false;
        if (this.captureGeneration !== generation) return;
        if (!blob || socket.readyState !== WebSocket.OPEN) return;

        const wantsAck = this.displayMode === 'ack';
        const payloadBytes = blob.size + (wantsAck ? ACK_HEADER.length : 0);
        if (payloadBytes > this.frameLimit) {
          // Skip the oversized frame and encode the next live frame at a lower quality.
          this.framesDropped++;
          if (quality === this.effectiveJpegQuality && quality > MIN_JPEG_QUALITY) {
            this.effectiveJpegQuality = Math.max(MIN_JPEG_QUALITY, (Math.round(quality * 100) - 15) / 100);
          }
          return;
        }

        if (this.prepared) this.framesDropped++;
        this.prepared = {
          payload: wantsAck ? new Blob([ACK_HEADER, blob]) : blob,
          capturedAt: now,
          encodeMs: Math.round(performance.now() - now),
        };
        this.flushPreparedFrame(socket);
      }, 'image/jpeg', quality);
    } catch (err) {
      this.isSending = false;
    }
  }

  public setCaptions(sentence: string, translation: string, range: SubtitleRange | null = null): void {
    this.caption = sentence;
    this.translation = translation;
    this.activeRange = range;
  }

  private drawSentence(ctx: CanvasRenderingContext2D, width: number): number {
    const maxWidth = width - 12;
    ctx.font = 'bold 13px sans-serif';
    if (this.captionLayout.text !== this.caption || this.captionLayout.width !== width) {
      // Wrap using original string offsets so repeated words and punctuation keep their identity.
      const lines: SubtitleRange[] = [];
      for (const match of this.caption.matchAll(/\S+/gu)) {
        const start = match.index!;
        const end = start + match[0].length;
        const last = lines[lines.length - 1];
        if (last && ctx.measureText(this.caption.slice(last.start, end)).width <= maxWidth) {
          last.end = end;
        } else {
          lines.push({ start, end });
        }
      }
      this.captionLayout = { text: this.caption, width, lines };
    }

    const { lines } = this.captionLayout;
    const range = this.activeRange;
    const activeLine = range ? lines.findIndex(line => line.end > range.start && line.start < range.end) : 0;
    const first = Math.min(Math.max(0, activeLine), Math.max(0, lines.length - 2));
    let y = 4;
    for (const line of lines.slice(first, first + 2)) {
      const text = this.caption.slice(line.start, line.end);
      const naturalWidth = ctx.measureText(text).width;
      const scale = naturalWidth > maxWidth ? maxWidth / naturalWidth : 1;
      ctx.save();
      ctx.translate((width - naturalWidth * scale) / 2, y);
      ctx.scale(scale, 1);
      ctx.textAlign = 'left';
      ctx.fillStyle = '#000';
      ctx.fillText(text, 0, 0);
      if (range && range.start < line.end && range.end > line.start) {
        const from = Math.max(range.start, line.start);
        const to = Math.min(range.end, line.end);
        const left = ctx.measureText(this.caption.slice(line.start, from)).width;
        const right = ctx.measureText(this.caption.slice(line.start, to)).width;
        ctx.beginPath();
        ctx.rect(left, 0, right - left, 16);
        ctx.clip();
        ctx.fillStyle = '#15803d';
        ctx.fillText(text, 0, 0);
      }
      ctx.restore();
      y += 16;
    }
    return y;
  }

  private drawCaptions(ctx: CanvasRenderingContext2D, width: number): number {
    ctx.fillStyle = '#000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const maxWidth = width - 12;
    let y = this.drawSentence(ctx, width);
    const drawText = (text: string, font: string, lineHeight: number) => {
      if (!text.trim()) return;
      ctx.font = font;
      const words = text.trim().split(/\s+/);
      let line = words[0];
      let next = 1;
      while (next < words.length && ctx.measureText(line + ' ' + words[next]).width <= maxWidth) {
        line += ' ' + words[next++];
      }
      ctx.fillText(line, width / 2, y, maxWidth);
      y += lineHeight;
      if (next === words.length) return;
      let rest = words.slice(next).join(' ');
      if (ctx.measureText(rest).width > maxWidth) {
        let low = 0;
        let high = rest.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (ctx.measureText(rest.slice(0, mid) + '…').width <= maxWidth) low = mid;
          else high = mid - 1;
        }
        rest = rest.slice(0, low).trimEnd() + '…';
      }
      ctx.fillText(rest, width / 2, y, maxWidth);
      y += lineHeight;
    };
    drawText(this.translation, '12px sans-serif', 15);
    return y;
  }

  private setStatus(s: StreamStatus): void {
    this.status = s;
    this.notifyMetrics();
  }

  private startMetricsTimer(): void {
    this.stopMetricsTimer();
    this.metricsTimer = setInterval(() => {
      this.currentFps = this.framesSentPeriod;
      this.displayedFps = this.displayedPeriod;
      this.displayedPeriod = 0;
      this.currentKbps = Math.round((this.bytesSentPeriod * 8) / 1000);
      this.framesSentPeriod = 0;
      this.bytesSentPeriod = 0;
      this.notifyMetrics();
    }, 1000);
  }

  private stopMetricsTimer(): void {
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }
    this.currentFps = 0;
    this.currentKbps = 0;
  }

  public subscribe(fn: (metrics: StreamMetrics) => void): () => void {
    this.listeners.add(fn);
    fn(this.getMetrics());
    return () => this.listeners.delete(fn);
  }

  private notifyMetrics(): void {
    const metrics = this.getMetrics();
    this.listeners.forEach((fn) => fn(metrics));
  }

  public subscribeAudio(fn: (pcm: Int16Array) => void): () => void {
    this.audioListeners.add(fn);
    return () => this.audioListeners.delete(fn);
  }

  public subscribeSpeech(fn: (text: string) => void): () => void {
    this.speechListeners.add(fn);
    return () => this.speechListeners.delete(fn);
  }

  public getMetrics(): StreamMetrics {
    return {
      turn: this.turn,
      boardMic: this.boardMic,
      status: this.status,
      displayMode: this.displayMode,
      captureToAckMs: this.captureToAckMs,
      frameTiming: this.frameTiming,
      displayedFps: this.displayedFps,
      disconnectReason: this.disconnectReason,
      effectiveJpegQuality: this.effectiveJpegQuality,
      fps: this.currentFps,
      kbps: this.currentKbps,
      framesSent: this.framesSent,
      framesDropped: this.framesDropped,
      espIp: this.config.espIp,
      audioPacketsReceived: this.audioPacketsReceived,
      audioLevel: this.audioLevel,
      orientation: this.config.orientation
    };
  }
}

// Global Singleton Instance
export const canvasStreamer = new CanvasStreamer();
