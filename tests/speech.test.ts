import { afterEach, expect, it, vi } from 'vitest';
import { SpeechService } from '../src/services/speech';

class Recognizer {
  static current: Recognizer;
  constructor() { Recognizer.current = this; }
  start() {}
  stop = vi.fn();
  abort = vi.fn();
  onresult!: (event: unknown) => void;
  onspeechend!: () => void;
  onspeechstart!: () => void;
  onend!: () => void;
}

function listen() {
  vi.stubGlobal('window', { SpeechRecognition: Recognizer });
  const callbacks = { onFinal: vi.fn(), onResult: vi.fn(), onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
  const service = new SpeechService();
  service.startListening('vi-VN', callbacks);
  return { service, callbacks, rec: Recognizer.current };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('shows a partial sentence and delivers the final correction once before end', () => {
  const { rec, callbacks } = listen();
  const end = rec.onend;
  rec.onresult({ results: [{ 0: { transcript: 'xin' }, isFinal: false }] });
  expect(callbacks.onResult).toHaveBeenCalledWith('xin');
  expect(callbacks.onFinal).not.toHaveBeenCalled();
  rec.onresult({ results: [{ 0: { transcript: 'xin chào' }, isFinal: true }] });
  expect(callbacks.onFinal).toHaveBeenCalledWith('xin chào');
  end();
  expect(callbacks.onFinal).toHaveBeenCalledTimes(1);
});

it('allows a short pause and finishes listening after sustained silence', () => {
  vi.useFakeTimers();
  const { rec, service } = listen();
  rec.onspeechend();
  vi.advanceTimersByTime(1500);
  expect(rec.stop).not.toHaveBeenCalled();
  rec.onresult({ results: [{ 0: { transcript: 'xin' }, isFinal: false }] });
  rec.onspeechend();
  vi.advanceTimersByTime(600);
  rec.onspeechstart();
  vi.advanceTimersByTime(600);
  expect(rec.stop).not.toHaveBeenCalled();
  rec.onspeechend();
  vi.advanceTimersByTime(1000);
  expect(rec.stop).toHaveBeenCalledTimes(1);
  service.abort();
});

it('ignores a late result from a cancelled recording', () => {
  const { rec, callbacks, service } = listen();
  const result = rec.onresult;
  service.abort();
  result({ results: [{ 0: { transcript: 'stale' }, isFinal: true }] });
  expect(callbacks.onFinal).not.toHaveBeenCalled();
});
