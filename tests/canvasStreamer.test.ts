import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CanvasStreamer } from '../src/three/CanvasStreamer';

class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = 1;
  bufferedAmount = 0;
  send = vi.fn<(blob: Blob) => void>();
  close = vi.fn();
  onopen!: () => void;
  onclose!: (event: { code: number }) => void;
  onmessage!: (event: { data: string }) => void;

  constructor(readonly url: string) { Socket.current = this; }
  receive(message: object) { this.onmessage({ data: JSON.stringify(message) }); }
}

let clock: number;
let streamer: CanvasStreamer;
let finishEncode: BlobCallback;
let encodeQuality: number;
const drawImage = vi.fn();
const clips: number[][] = [];
const paintedLines: string[] = [];
const canvas = { width: 240, height: 320 } as HTMLCanvasElement;

function connect() {
  streamer.connect();
  const socket = Socket.current;
  socket.onopen();
  return socket;
}

beforeEach(() => {
  clock = 1000;
  vi.useFakeTimers();
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('WebSocket', Socket);
  const ctx = new Proxy({
    drawImage,
    measureText: (text: string) => ({ width: text.length * 10 }),
    rect: (...coords: number[]) => clips.push(coords),
    fillText: (text: string) => paintedLines.push(text),
  }, {
    get: (target, key) => Reflect.get(target, key) ?? (() => {}),
  });
  vi.stubGlobal('document', { createElement: () => ({
    getContext: () => ctx,
    toBlob: (cb: BlobCallback, _type: string, quality: number) => {
      finishEncode = cb;
      encodeQuality = quality;
    },
  }) });
  streamer = new CanvasStreamer();
});

afterEach(() => {
  streamer.disconnect();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  drawImage.mockClear();
  clips.length = paintedLines.length = 0;
});

it('follows a repeated word past the first two TFT lines and clears highlighting on finish', () => {
  connect().receive({ type: 'display_ready' });
  const sentence = 'Bạn đang học tiếng Việt hôm nay cùng với tôi. Bạn, bạn!';
  const start = sentence.lastIndexOf('bạn');
  streamer.setCaptions(sentence, 'You, you!', { start, end: start + 3 });
  streamer.captureAndSend(canvas);
  expect(paintedLines).toContain('tôi. Bạn, bạn!');
  expect(paintedLines).toContain('You, you!');
  expect(clips).toEqual([[100, 0, 30, 16]]);
  finishEncode(null);
  clips.length = 0;
  clock += 100;
  streamer.setCaptions(sentence, 'You, you!');
  streamer.captureAndSend(canvas);
  expect(clips).toEqual([]);
});

it('samples the current canvas only after the LCD finishes the preceding frame', async () => {
  const socket = connect();
  socket.receive({ type: 'display_ready' });
  streamer.captureAndSend(canvas);
  finishEncode(new Blob(['jpeg']));
  expect(await socket.send.mock.calls[0][0].text()).toBe('ACK1jpeg');
  clock += 100;
  streamer.captureAndSend(canvas);
  expect(drawImage).toHaveBeenCalledTimes(1);
  socket.receive({ type: 'frame_done', drawn: true });
  expect(streamer.getMetrics().captureToAckMs).toBe(100);
  const latest = { width: 320, height: 240 } as HTMLCanvasElement;
  streamer.captureAndSend(latest);
  expect(drawImage.mock.lastCall?.[0]).toBe(latest);
});

it('streams plain JPEG to legacy firmware and accepts a delayed capability message', async () => {
  const socket = connect();
  clock += 800;
  streamer.captureAndSend(canvas);
  finishEncode(new Blob(['jpeg']));
  expect(await socket.send.mock.calls[0][0].text()).toBe('jpeg');
  socket.receive({ type: 'display_ready' });
  clock += 100;
  streamer.captureAndSend(canvas);
  finishEncode(new Blob(['next']));
  expect(await socket.send.mock.calls[1][0].text()).toBe('ACK1next');
  socket.receive({ type: 'frame_done', drawn: false });
  clock += 100;
  streamer.captureAndSend(canvas);
  expect(drawImage).toHaveBeenCalledTimes(3);
});

it('ignores stale socket activity and resumes the live stream after a missing ACK', () => {
  const old = connect();
  old.receive({ type: 'display_ready' });
  streamer.captureAndSend(canvas);
  const staleEncode = finishEncode;
  const socket = connect();
  socket.receive({ type: 'display_ready' });
  streamer.captureAndSend(canvas);
  staleEncode(new Blob(['old']));
  old.onclose({ code: 1006 });
  finishEncode(new Blob(['new']));
  old.receive({ type: 'frame_done', drawn: true });
  vi.advanceTimersByTime(5000);
  expect(socket.send).toHaveBeenCalledTimes(1);
  expect(streamer.getMetrics()).toMatchObject({ status: 'reconnecting', disconnectReason: 'ack-timeout' });
  vi.advanceTimersByTime(1000);
  const recovered = Socket.current;
  expect(recovered).not.toBe(socket);
  expect(recovered.url).toBe(socket.url);
  recovered.onopen();
  recovered.receive({ type: 'display_ready' });
  streamer.captureAndSend(canvas);
  finishEncode(new Blob(['live']));
  expect(recovered.send).toHaveBeenCalledTimes(1);
});

it('skips a JPEG that exceeds the advertised limit once the ACK header is added', () => {
  streamer.updateConfig({ jpegQuality: 0.8 });
  const socket = connect();
  socket.receive({ type: 'display_ready', maxFrameBytes: 12000 });
  streamer.captureAndSend(canvas);
  expect(encodeQuality).toBe(0.8);
  finishEncode(new Blob([new Uint8Array(11997)]));
  expect(socket.send).not.toHaveBeenCalled();
  clock += 80;
  streamer.captureAndSend(canvas);
  expect(encodeQuality).toBe(0.65);
  finishEncode(new Blob([new Uint8Array(11996)]));
  expect(socket.send.mock.lastCall?.[0].size).toBe(12000);
});

it('caps frames for older firmware and cancels recovery when explicitly disconnected', () => {
  const socket = connect();
  clock += 800;
  streamer.captureAndSend(canvas);
  finishEncode(new Blob([new Uint8Array(15 * 1024 + 1)]));
  expect(socket.send).not.toHaveBeenCalled();
  socket.onclose({ code: 1009 });
  expect(streamer.getMetrics()).toMatchObject({ status: 'reconnecting', disconnectReason: 'frame-too-large' });
  streamer.disconnect();
  vi.advanceTimersByTime(30000);
  expect(Socket.current).toBe(socket);
  expect(streamer.getMetrics().status).toBe('disconnected');
});
