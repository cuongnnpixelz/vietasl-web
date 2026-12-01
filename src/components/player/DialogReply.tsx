import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import { SpeechLanguageSelect } from './SpeechLanguageSelect';
import { SpeechService } from '../../services/speech';
import { useAppStore } from '../../stores/appStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useTranslationStore } from '../../stores/translationStore';
import { globalRigController } from '../../three/AvatarCanvas';
import { canvasStreamer, type ReplySource, type Turn } from '../../three/CanvasStreamer';

import type { ASLCompilationResult } from '../../types';

interface RenderedReply {
  text: string;
  result: ASLCompilationResult;
}

interface ActiveReply {
  id: number;
  source: ReplySource;
  speech?: SpeechService;
  processing?: boolean;
  rendered?: RenderedReply;
  playing?: boolean;
}

export function useDialogReply(onText: (value: string) => void) {
  const [pending, setPending] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [lastReply, setLastReply] = useState<RenderedReply | null>(null);
  const active = useRef<ActiveReply | null>(null);
  const request = useRef(0);

  const close = useCallback((notify: boolean, retry = false, completed = false) => {
    const reply = active.current;
    if (!reply) return;
    active.current = null;
    setTranscript('');
    reply.speech?.abort();
    const player = usePlayerStore.getState();
    if (reply.playing && (player.status === 'playing' || player.status === 'paused')) {
      globalRigController?.stop();
      player.setStatus('idle');
    }
    if (completed && reply.rendered) setLastReply(reply.rendered);
    if (notify) canvasStreamer.replyCommand('end', reply.id, retry, completed);
  }, []);

  const translate = useCallback(async (reply: ActiveReply, input: string) => {
    if (active.current !== reply || reply.processing) return;
    const text = input.trim();
    if (!text) { close(true, true); return; }
    reply.processing = true;
    onText(text);
    if (reply.source === 'browser') canvasStreamer.replyCommand('processing', reply.id);
    try {
      const result = await useTranslationStore.getState().translateText(text, true);
      if (active.current !== reply) return;
      if (!result.clip || !result.segments.some(segment => segment.status !== 'unsupported')) {
        useAppStore.getState().showToast('Chưa có ký hiệu cho câu này. Bạn có thể thử câu khác.');
        close(true);
        return;
      }
      reply.rendered = { text, result };
      canvasStreamer.replyCommand('play', reply.id);
    } catch {
      if (active.current !== reply) return;
      useAppStore.getState().showToast('Chưa dịch được câu trả lời. Hãy thử lại.');
      close(true);
    }
  }, [close, onText]);

  useEffect(() => {
    const offTurn = canvasStreamer.subscribe(({ turn }) => {
      const reply = active.current;
      if (!reply) return;
      if (!turn || turn.id !== reply.id) { close(false); return; }
      if (turn.phase === 'avatar' && reply.rendered && !reply.playing) {
        reply.playing = true;
        const { result, text } = reply.rendered;
        usePlayerStore.getState().playClipNow(result.clip, text, result.segments[0]?.gloss, result.tokens);
      }
    });
    const offSpeech = canvasStreamer.subscribeSpeech(text => {
      const reply = active.current;
      if (reply?.source === 'board') void translate(reply, text);
    });
    const offPlayer = usePlayerStore.subscribe(({ status }) => {
      if (active.current?.playing && (status === 'finished' || status === 'idle')) close(true, false, status === 'finished');
    });
    return () => {
      ++request.current;
      offTurn(); offSpeech(); offPlayer();
      close(true);
    };
  }, [close, translate]);

  async function start(source: ReplySource, input = '', replay?: RenderedReply) {
    if (active.current || pending) return;
    const attempt = ++request.current;
    setPending(true);
    const id = await canvasStreamer.startReply(source);
    if (attempt !== request.current) {
      if (id !== null) canvasStreamer.replyCommand('end', id);
      return;
    }
    setPending(false);
    if (id === null || canvasStreamer.getMetrics().turn?.id !== id) {
      useAppStore.getState().showToast('Chờ găng sẵn sàng rồi thử lại.');
      return;
    }
    const reply: ActiveReply = { id, source };
    active.current = reply;
    if (replay) {
      reply.rendered = replay;
      canvasStreamer.replyCommand('play', id);
      return;
    }
    if (source === 'text') { void translate(reply, input); return; }
    if (source === 'board') return;
    const { settings } = useSettingsStore.getState();
    const lang = settings.speechLanguage || (settings.inputLanguage === 'vi' ? 'vi-VN' : 'en-US');
    reply.speech = new SpeechService();
    reply.speech.startListening(lang, {
      onStart: () => {},
      onResult: value => { if (active.current === reply) { setTranscript(value); onText(value); } },
      onFinal: value => { if (active.current === reply) void translate(reply, value); },
      onEnd: () => {},
      onProcessing: () => { if (active.current === reply) setTranscript('Đang nhận giọng nói…'); },
      onError: message => {
        if (active.current !== reply) return;
        useAppStore.getState().showToast(message);
        close(true, true);
      }
    }, settings.geminiApiKey);
  }

  return { pending, transcript, start, finishSpeech: () => active.current?.speech?.stop(),
    replay: lastReply ? () => start('text', '', lastReply) : null, cancel: () => close(true) };
}

export function DialogReply({ turn, controls }: { turn: Turn; controls: ReturnType<typeof useDialogReply> }) {
  const [preferred, setPreferred] = useState<'board' | 'browser'>(() =>
    localStorage.getItem('vietasl_reply_source') === 'browser' ? 'browser' : 'board');
  const boardAvailable = canvasStreamer.getMetrics().boardMic;
  const source = boardAvailable ? preferred : 'browser';
  const labels = {
    warmup: 'Đang chuẩn bị găng tay', ready: turn.retry ? 'Chưa nghe rõ. Mời nói lại.' : 'Găng sẵn sàng',
    signing: 'Găng đang nhận ký hiệu', speaking: 'Găng đang đọc câu',
    board: 'Mời nói vào micro trên găng', browser: 'Mời nói vào micro trình duyệt',
    processing: 'Đang dịch câu', avatar: 'Avatar đang làm ký hiệu'
  };
  const inReply = ['board', 'browser', 'processing', 'avatar'].includes(turn.phase);
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-2xl bg-white px-3 py-2 shadow-lg text-xs text-[#373F41]">
      <span role="status" className="grow font-medium">{labels[turn.phase]}</span>
      {turn.phase === 'browser' && controls.transcript && <span>{controls.transcript}</span>}
      {turn.phase === 'browser' && <button type="button" onClick={controls.finishSpeech}>Nói xong</button>}
      {inReply ? <button type="button" className="rounded-lg px-3 py-2 font-semibold" onClick={controls.cancel}>Hủy</button> : <>
        <select aria-label="Nguồn micro" value={source} disabled={controls.pending}
          className="max-w-full rounded-lg border border-black/15 py-2 px-1"
          onChange={e => {
            const value = e.target.value === 'board' ? 'board' : 'browser';
            setPreferred(value);
            localStorage.setItem('vietasl_reply_source', value);
          }}>
          {boardAvailable && <option value="board">Micro trên găng</option>}
          <option value="browser">Micro trình duyệt</option>
        </select>
        {source === 'browser' && <SpeechLanguageSelect disabled={controls.pending} />}
        {controls.replay && <button type="button" disabled={controls.pending || turn.phase !== 'ready'}
          className="rounded-lg border border-black/15 px-3 py-2 font-semibold disabled:opacity-45"
          onClick={controls.replay}>Xem lại</button>}
        <button type="button" disabled={controls.pending || turn.phase !== 'ready'}
          className="flex items-center gap-1.5 rounded-lg bg-[#1447A6] px-3 py-2 font-semibold text-white disabled:opacity-45"
          onClick={() => void controls.start(source)}><Mic size={15}/> Nói trả lời</button>
      </>}
    </div>
  );
}
