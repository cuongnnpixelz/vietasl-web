import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { listenBilingual } from './bilingualSpeech';

export interface SpeechListenerCallbacks {
  onResult: (transcript: string) => void;
  onFinal: (transcript: string) => void;
  onError: (error: string) => void;
  onEnd: () => void;
  onStart: () => void;
  onProcessing?: () => void;
}

type NativeEvent = { id: number; type: 'start' | 'partial' | 'final' | 'error'; text?: string };
interface NativeSpeechPlugin {
  requestPermissions(): Promise<{ microphone: string }>;
  start(options: { id: number; lang: string; silenceMs: number }): Promise<void>;
  stop(options: { id: number }): Promise<void>;
  cancel(options: { id: number }): Promise<void>;
  addListener(event: 'speech', listener: (value: NativeEvent) => void): Promise<PluginListenerHandle>;
}
const nativeSpeech = registerPlugin<NativeSpeechPlugin>('VietASLSpeech');
const silenceMs = 1000;
let nextSession = 0;

export class SpeechService {
  private session = 0;
  private cancelCapture?: () => void;
  private stopCapture?: () => void;

  public startListening(lang: string, callbacks: SpeechListenerCallbacks, key = ''): boolean {
    this.abort();
    const id = ++nextSession;
    this.session = id;
    const active = () => this.session === id;
    let lastText = '';
    const result = (text: string, final: boolean) => {
      if (!active()) return;
      lastText = text.trim();
      callbacks.onResult(lastText);
      if (final) {
        this.abort();
        callbacks.onEnd();
        if (lastText) callbacks.onFinal(lastText);
        else callbacks.onError('Chưa nghe rõ câu. Mời bạn nói lại.');
      }
    };
    const fail = (message: string) => {
      if (!active()) return;
      this.abort();
      callbacks.onError(message);
    };
    if (lang === 'auto' && (Capacitor.getPlatform() !== 'android' || key.trim())) {
      const capture = listenBilingual(key.trim(), callbacks.onStart, () => callbacks.onProcessing?.(), text => result(text, true), fail);
      this.cancelCapture = capture.cancel;
      this.stopCapture = capture.stop;
      return true;
    }
    if (Capacitor.getPlatform() === 'android') {
      let listener: PluginListenerHandle | undefined;
      let requested = false;
      this.cancelCapture = () => {
        if (listener) void listener.remove();
        if (requested) void nativeSpeech.cancel({ id }).catch(() => {});
      };
      this.stopCapture = () => { void nativeSpeech.stop({ id }).catch(() => fail('Không dừng được micro.')); };
      void (async () => {
        const permission = await nativeSpeech.requestPermissions();
        if (!active()) return;
        if (permission.microphone !== 'granted') { fail('Hãy cho phép VietASL sử dụng micro.'); return; }
        listener = await nativeSpeech.addListener('speech', event => {
          if (event.id !== id || !active()) return;
          if (event.type === 'start') callbacks.onStart();
          else if (event.type === 'error') fail(event.text || 'Không thể nhận giọng nói.');
          else result(event.text || '', event.type === 'final');
        });
        if (!active()) { await listener.remove(); return; }
        requested = true;
        await nativeSpeech.start({ id, lang, silenceMs });
      })().catch(error => fail(error.message || 'Không thể bật nhận giọng nói Android.'));
      return true;
    }

    const Recognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!Recognition) { fail('Trình duyệt chưa hỗ trợ nhận diện giọng nói.'); return false; }
    const rec = new Recognition();
    rec.lang = lang;
    rec.continuous = false;
    rec.interimResults = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let meter: ReturnType<typeof setInterval> | undefined;
    let mic: MediaStream | undefined;
    let audio: AudioContext | undefined;
    let stopping = false;
    const stop = () => {
      if (!active() || stopping) return;
      stopping = true;
      try { rec.stop(); } catch { fail('Không thể chốt câu. Hãy thử lại.'); }
    };
    this.stopCapture = stop;
    this.cancelCapture = () => {
      clearTimeout(timer);
      clearInterval(meter);
      mic?.getTracks().forEach(track => track.stop());
      if (audio) void audio.close().catch(() => {});
      rec.onresult = rec.onend = rec.onerror = rec.onstart = null;
      rec.onspeechstart = rec.onspeechend = rec.onsoundstart = rec.onsoundend = null;
      try { rec.abort(); } catch { /* Session already closed. */ }
    };
    const watchSilence = async () => {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) return;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!active()) { stream.getTracks().forEach(track => track.stop()); return; }
        mic = stream;
        audio = new AudioContext();
        const analyser = audio.createAnalyser();
        analyser.fftSize = 1024;
        audio.createMediaStreamSource(stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        let lastVoice = 0;
        meter = setInterval(() => {
          if (audio?.state !== 'running' || stopping) return;
          analyser.getFloatTimeDomainData(samples);
          let power = 0;
          for (const sample of samples) power += sample * sample;
          const now = performance.now();
          if (Math.sqrt(power / samples.length) > 0.012) lastVoice = now;
          else if (lastText && lastVoice && now - lastVoice >= silenceMs) stop();
        }, 80);
      } catch { /* The recognizer can still detect the end of speech on its own. */ }
    };
    rec.onstart = () => {
      if (!active()) return;
      callbacks.onStart();
      void watchSilence();
    };
    rec.onspeechstart = rec.onsoundstart = () => clearTimeout(timer);
    rec.onspeechend = rec.onsoundend = () => {
      clearTimeout(timer);
      if (lastText) timer = setTimeout(stop, silenceMs);
    };
    rec.onresult = (event: any) => {
      const parts = Array.from(event.results) as { isFinal: boolean; 0: { transcript: string } }[];
      if (parts.length) result(parts.map(p => p[0].transcript.trim()).join(' '), parts.every(p => p.isFinal));
    };
    rec.onerror = (event: any) => fail(event.error === 'not-allowed' ? 'Hãy cho phép trình duyệt sử dụng micro.'
      : event.error === 'no-speech' ? 'Chưa nghe rõ câu. Mời bạn nói lại.' : 'Lỗi nhận diện giọng nói: ' + event.error);
    rec.onend = () => result(lastText, true);
    try { rec.start(); return true; }
    catch { fail('Không thể bắt đầu ghi âm. Vui lòng thử lại.'); return false; }
  }

  public abort(): void {
    this.session = 0;
    this.cancelCapture?.();
    this.cancelCapture = this.stopCapture = undefined;
  }

  public stop(): void { this.stopCapture?.(); }
}

export const speechService = new SpeechService();
