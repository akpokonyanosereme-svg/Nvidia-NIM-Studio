import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceSettings } from '../types/chat';
import {
  createBrowserSpeechRecognition,
  SpeechSentenceSplitter,
  stripMarkdownForSpeech,
  synthesizeSpeechWithBackend,
  transcribeAudioWithBackend,
  type SpeechRecognitionLike,
  type VoiceModeState,
} from './voiceEngine';

interface UseVoiceConversationOptions {
  voiceSettings: VoiceSettings;
  isStreaming: boolean;
  onSendTranscript: (transcript: string) => void;
  onInterruptChat: () => void;
}

const VAD_SPEECH_RMS_THRESHOLD = 0.045;
const VAD_SILENCE_COMMIT_MS = 1200;
const BARGE_IN_SUSTAIN_MS = 220;

export function useVoiceConversation({
  voiceSettings,
  isStreaming,
  onSendTranscript,
  onInterruptChat,
}: UseVoiceConversationOptions) {
  const [isVoiceModeOpen, setIsVoiceModeOpen] = useState(false);
  const [isVoiceMuted, setIsVoiceMuted] = useState(false);
  const [voiceState, setVoiceState] = useState<VoiceModeState>('idle');
  const [micLevel, setMicLevel] = useState(0);
  const [voiceTranscript, setVoiceTranscript] = useState('');
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);

  const isOpenRef = useRef(isVoiceModeOpen);
  const isMutedRef = useRef(isVoiceMuted);
  const voiceStateRef = useRef<VoiceModeState>(voiceState);
  const voiceSettingsRef = useRef(voiceSettings);
  const isStreamingRef = useRef(isStreaming);

  isOpenRef.current = isVoiceModeOpen;
  isMutedRef.current = isVoiceMuted;
  voiceStateRef.current = voiceState;
  voiceSettingsRef.current = voiceSettings;
  isStreamingRef.current = isStreaming;

  const splitterRef = useRef(new SpeechSentenceSplitter());
  const ttsQueueRef = useRef<string[]>([]);
  const isSpeakingLoopRef = useRef(false);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);

  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const liveTranscriptRef = useRef('');
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastSpeechAtRef = useRef<number>(0);
  const speechStartedRef = useRef(false);
  const bargeInStartRef = useRef<number | null>(null);
  const committingUtteranceRef = useRef(false);

  const updateVoiceState = useCallback((next: VoiceModeState) => {
    voiceStateRef.current = next;
    setVoiceState(next);
  }, []);

  const stopSpeechPlayback = useCallback(() => {
    ttsQueueRef.current = [];
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    if (activeAudioRef.current) {
      try {
        activeAudioRef.current.pause();
        activeAudioRef.current.src = '';
      } catch {
        // Ignore cleanup errors
      }
      activeAudioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore browser speech cleanup errors
      }
    }
    isSpeakingLoopRef.current = false;
  }, []);

  const stopCaptureResources = useCallback(() => {
    if (vadTimerRef.current) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {
        // Ignore recognition abort errors
      }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore recorder stop errors
      }
    }
    mediaRecorderRef.current = null;
    recordedChunksRef.current = [];

    if (audioContextRef.current) {
      try {
        void audioContextRef.current.close();
      } catch {
        // Ignore context close errors
      }
      audioContextRef.current = null;
    }

    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }

    speechStartedRef.current = false;
    bargeInStartRef.current = null;
    setMicLevel(0);
  }, []);

  const speakSingleSentence = useCallback(async (sentence: string): Promise<boolean> => {
    const clean = stripMarkdownForSpeech(sentence);
    if (!clean) return true;

    const settings = voiceSettingsRef.current;
    const ctrl = new AbortController();
    ttsAbortRef.current = ctrl;

    // 1. Try NVIDIA NIM TTS backend when provider is auto
    const audioBlob = await synthesizeSpeechWithBackend(clean, settings, ctrl.signal);
    if (ctrl.signal.aborted) return false;

    if (audioBlob && typeof Audio !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(audioBlob);
      try {
        const played = await new Promise<boolean>((resolve) => {
          const audio = new Audio(url);
          activeAudioRef.current = audio;
          audio.playbackRate = settings.ttsSpeed;
          audio.onended = () => resolve(true);
          audio.onerror = () => resolve(false);
          const onAbort = () => resolve(false);
          ctrl.signal.addEventListener('abort', onAbort, { once: true });
          Promise.resolve(audio.play()).catch(() => resolve(false));
        });
        activeAudioRef.current = null;
        if (played || ctrl.signal.aborted) return played;
      } finally {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore URL revoke failures
        }
      }
    }

    // 2. Fall back to browser SpeechSynthesis
    if (
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      typeof SpeechSynthesisUtterance !== 'undefined'
    ) {
      return await new Promise<boolean>((resolve) => {
        try {
          const utterance = new SpeechSynthesisUtterance(clean);
          utterance.rate = settings.ttsSpeed;
          const voices = window.speechSynthesis.getVoices();
          const matched = voices.find((v) => v.name === settings.voiceName);
          if (matched) utterance.voice = matched;
          utterance.onend = () => resolve(true);
          utterance.onerror = () => resolve(true);
          ctrl.signal.addEventListener(
            'abort',
            () => {
              try {
                window.speechSynthesis.cancel();
              } catch {
                // Ignore
              }
              resolve(false);
            },
            { once: true }
          );
          window.speechSynthesis.speak(utterance);
        } catch {
          resolve(true);
        }
      });
    }

    return true;
  }, []);

  const drainSpeechQueue = useCallback(async () => {
    if (isSpeakingLoopRef.current) return;
    isSpeakingLoopRef.current = true;

    try {
      while (ttsQueueRef.current.length > 0 && isOpenRef.current) {
        updateVoiceState('speaking');
        const nextSentence = ttsQueueRef.current.shift()!;
        const ok = await speakSingleSentence(nextSentence);
        if (!ok || !isOpenRef.current) break;
      }
    } finally {
      isSpeakingLoopRef.current = false;
      if (!isOpenRef.current) {
        updateVoiceState('idle');
      } else if (isMutedRef.current) {
        updateVoiceState('muted');
      } else if (isStreamingRef.current) {
        updateVoiceState('thinking');
      } else {
        updateVoiceState('listening');
      }
    }
  }, [speakSingleSentence, updateVoiceState]);

  const feedAssistantToken = useCallback(
    (token: string) => {
      if (!isOpenRef.current || !voiceSettingsRef.current.autoSpeak) return;
      const sentences = splitterRef.current.feed(token);
      if (sentences.length > 0) {
        ttsQueueRef.current.push(...sentences);
        void drainSpeechQueue();
      }
    },
    [drainSpeechQueue]
  );

  const finishAssistantStream = useCallback(() => {
    if (!isOpenRef.current || !voiceSettingsRef.current.autoSpeak) {
      splitterRef.current.reset();
      if (isOpenRef.current && !isSpeakingLoopRef.current) {
        updateVoiceState(isMutedRef.current ? 'muted' : 'listening');
      }
      return;
    }

    const tail = splitterRef.current.flush();
    if (tail.length > 0) {
      ttsQueueRef.current.push(...tail);
      void drainSpeechQueue();
    } else if (!isSpeakingLoopRef.current && ttsQueueRef.current.length === 0) {
      updateVoiceState(isMutedRef.current ? 'muted' : 'listening');
    }
  }, [drainSpeechQueue, updateVoiceState]);

  const interruptVoice = useCallback(() => {
    stopSpeechPlayback();
    splitterRef.current.reset();
    onInterruptChat();
    if (isOpenRef.current) {
      updateVoiceState(isMutedRef.current ? 'muted' : 'listening');
    }
  }, [onInterruptChat, stopSpeechPlayback, updateVoiceState]);

  const commitCurrentUtterance = useCallback(async () => {
    if (committingUtteranceRef.current || !isOpenRef.current) return;
    committingUtteranceRef.current = true;
    speechStartedRef.current = false;

    try {
      const recorder = mediaRecorderRef.current;
      let audioBlob: Blob | null = null;
      if (recorder && recorder.state === 'recording') {
        audioBlob = await new Promise<Blob | null>((resolve) => {
          recorder.onstop = () => {
            const chunks = recordedChunksRef.current.splice(0);
            resolve(chunks.length > 0 ? new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }) : null);
          };
          try {
            recorder.stop();
          } catch {
            resolve(null);
          }
        });
      }

      const interimFallback = liveTranscriptRef.current.trim();
      liveTranscriptRef.current = '';
      setVoiceTranscript('');

      let finalTranscript = '';
      if (audioBlob && audioBlob.size > 0 && voiceSettingsRef.current.voiceProvider !== 'browser') {
        finalTranscript =
          (await transcribeAudioWithBackend(audioBlob, voiceSettingsRef.current.asrModel)) ?? '';
      }
      if (!finalTranscript) {
        finalTranscript = interimFallback;
      }

      if (finalTranscript.trim()) {
        splitterRef.current.reset();
        updateVoiceState('thinking');
        onSendTranscript(finalTranscript.trim());
      }

      // Restart recorder cleanly if still listening
      if (
        isOpenRef.current &&
        !isMutedRef.current &&
        mediaStreamRef.current &&
        typeof MediaRecorder !== 'undefined'
      ) {
        try {
          const nextRecorder = new MediaRecorder(mediaStreamRef.current);
          recordedChunksRef.current = [];
          nextRecorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              recordedChunksRef.current.push(ev.data);
            }
          };
          nextRecorder.start();
          mediaRecorderRef.current = nextRecorder;
        } catch {
          // Ignore recorder restart errors
        }
      }
    } finally {
      committingUtteranceRef.current = false;
    }
  }, [onSendTranscript, updateVoiceState]);

  const startCapturePipeline = useCallback(async () => {
    setVoiceNotice(null);

    const startSpeechRecognition = () => {
      const rec = createBrowserSpeechRecognition();
      if (!rec) return false;
      rec.onresult = (event) => {
        let combined = '';
        let hasFinal = false;
        for (let i = 0; i < event.results.length; i++) {
          const res = event.results[i];
          if (res?.[0]?.transcript) {
            combined += res[0].transcript + ' ';
            if (res.isFinal) hasFinal = true;
          }
        }
        const trimmed = combined.trim();
        liveTranscriptRef.current = trimmed;
        setVoiceTranscript(trimmed);

        if (trimmed && (voiceStateRef.current === 'speaking' || voiceStateRef.current === 'thinking')) {
          interruptVoice();
        }
        if (trimmed) {
          speechStartedRef.current = true;
          lastSpeechAtRef.current = Date.now();
        }
        if (hasFinal && trimmed && !mediaRecorderRef.current) {
          void commitCurrentUtterance();
        }
      };
      rec.onerror = () => {
        // Ignore transient recognition errors cleanly
      };
      try {
        rec.start();
        recognitionRef.current = rec;
        return true;
      } catch {
        return false;
      }
    };

    const hasRec = startSpeechRecognition();

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      if (!hasRec) {
        setVoiceNotice('Microphone input is unavailable in this browser. Voice playback stays active.');
      }
      updateVoiceState(isMutedRef.current ? 'muted' : 'listening');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!isOpenRef.current || isMutedRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      mediaStreamRef.current = stream;

      if (typeof MediaRecorder !== 'undefined') {
        try {
          const recorder = new MediaRecorder(stream);
          recordedChunksRef.current = [];
          recorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              recordedChunksRef.current.push(ev.data);
            }
          };
          recorder.start();
          mediaRecorderRef.current = recorder;
        } catch {
          // Recorder unsupported; rely on SpeechRecognition fallback
        }
      }

      const AudioCtx =
        typeof window !== 'undefined'
          ? (window.AudioContext ||
              (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
          : undefined;

      if (AudioCtx) {
        const ctx = new AudioCtx();
        audioContextRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);

        const data = new Uint8Array(analyser.fftSize);
        vadTimerRef.current = setInterval(() => {
          if (!isOpenRef.current || isMutedRef.current) return;
          analyser.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            const norm = (data[i] - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / data.length);
          setMicLevel(Math.min(1, rms * 5));

          const now = Date.now();
          if (rms > VAD_SPEECH_RMS_THRESHOLD) {
            lastSpeechAtRef.current = now;
            if (voiceStateRef.current === 'speaking' || voiceStateRef.current === 'thinking') {
              if (bargeInStartRef.current === null) {
                bargeInStartRef.current = now;
              } else if (now - bargeInStartRef.current >= BARGE_IN_SUSTAIN_MS) {
                bargeInStartRef.current = null;
                interruptVoice();
              }
            } else {
              speechStartedRef.current = true;
            }
          } else {
            bargeInStartRef.current = null;
            if (
              voiceStateRef.current === 'listening' &&
              speechStartedRef.current &&
              now - lastSpeechAtRef.current >= VAD_SILENCE_COMMIT_MS
            ) {
              void commitCurrentUtterance();
            }
          }
        }, 70);
      }

      updateVoiceState('listening');
    } catch {
      if (!hasRec) {
        setVoiceNotice('Microphone permission was denied or unavailable.');
      }
      updateVoiceState(isMutedRef.current ? 'muted' : 'listening');
    }
  }, [commitCurrentUtterance, interruptVoice, updateVoiceState]);

  const toggleVoiceMode = useCallback(() => {
    setIsVoiceModeOpen((prev) => {
      const next = !prev;
      if (!next) {
        isOpenRef.current = false;
        stopSpeechPlayback();
        stopCaptureResources();
        splitterRef.current.reset();
        liveTranscriptRef.current = '';
        setVoiceTranscript('');
        setVoiceNotice(null);
        setIsVoiceMuted(false);
        updateVoiceState('idle');
      } else {
        isOpenRef.current = true;
        setIsVoiceMuted(false);
        isMutedRef.current = false;
        updateVoiceState('listening');
        void startCapturePipeline();
      }
      return next;
    });
  }, [startCapturePipeline, stopCaptureResources, stopSpeechPlayback, updateVoiceState]);

  const toggleVoiceMute = useCallback(() => {
    setIsVoiceMuted((prev) => {
      const nextMuted = !prev;
      isMutedRef.current = nextMuted;
      if (nextMuted) {
        stopCaptureResources();
        updateVoiceState('muted');
      } else if (isOpenRef.current) {
        updateVoiceState('listening');
        void startCapturePipeline();
      }
      return nextMuted;
    });
  }, [startCapturePipeline, stopCaptureResources, updateVoiceState]);

  const sendTranscriptNow = useCallback(() => {
    if (liveTranscriptRef.current.trim()) {
      void commitCurrentUtterance();
    }
  }, [commitCurrentUtterance]);

  useEffect(() => {
    return () => {
      stopSpeechPlayback();
      stopCaptureResources();
    };
  }, [stopCaptureResources, stopSpeechPlayback]);

  return {
    isVoiceModeOpen,
    voiceState,
    micLevel,
    voiceTranscript,
    voiceNotice,
    isVoiceMuted,
    toggleVoiceMode,
    toggleVoiceMute,
    interruptVoice,
    sendTranscriptNow,
    feedAssistantToken,
    finishAssistantStream,
    stopSpeechPlayback,
  };
}
