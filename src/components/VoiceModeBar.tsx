import { AudioLines, Loader2, Mic, MicOff, Send, Square, Volume2, X } from 'lucide-react';
import type { VoiceModeState } from '../lib/voiceEngine';

interface VoiceModeBarProps {
  isOpen: boolean;
  voiceState: VoiceModeState;
  micLevel: number;
  transcript: string;
  notice: string | null;
  isMuted: boolean;
  onToggleMute: () => void;
  onInterrupt: () => void;
  onSendTranscriptNow: () => void;
  onClose: () => void;
}

const WAVEFORM_WEIGHTS = [
  0.35, 0.55, 0.78, 0.92, 0.68, 0.85, 1.0, 0.74, 0.88, 0.64, 0.94, 0.72, 0.58, 0.82, 0.5, 0.36,
];

export function VoiceModeBar({
  isOpen,
  voiceState,
  micLevel,
  transcript,
  notice,
  isMuted,
  onToggleMute,
  onInterrupt,
  onSendTranscriptNow,
  onClose,
}: VoiceModeBarProps) {
  if (!isOpen) return null;

  const isSpeaking = voiceState === 'speaking';
  const isThinking = voiceState === 'thinking';
  const isListening = voiceState === 'listening';
  const isMutedState = voiceState === 'muted' || isMuted;

  const statusMeta = (() => {
    if (isMutedState) {
      return {
        label: 'Muted',
        icon: <MicOff className="h-3.5 w-3.5 text-[#A1A1AA]" aria-hidden="true" />,
        textClass: 'text-[#A1A1AA]',
        barColor: 'bg-[#3F3F46]',
      };
    }
    if (isThinking) {
      return {
        label: 'Thinking',
        icon: <Loader2 className="h-3.5 w-3.5 animate-spin text-[#FBBF24]" aria-hidden="true" />,
        textClass: 'text-[#FCD34D]',
        barColor: 'bg-[#FBBF24]',
      };
    }
    if (isSpeaking) {
      return {
        label: 'Speaking',
        icon: <Volume2 className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />,
        textClass: 'text-[#BEF264]',
        barColor: 'bg-[#A3E635]',
      };
    }
    if (isListening) {
      return {
        label: 'Listening',
        icon: <Mic className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />,
        textClass: 'text-[#A3E635]',
        barColor: 'bg-[#84CC16]',
      };
    }
    return {
      label: 'Ready',
      icon: <AudioLines className="h-3.5 w-3.5 text-[#A1A1AA]" aria-hidden="true" />,
      textClass: 'text-[#E4E4E7]',
      barColor: 'bg-[#52525B]',
    };
  })();

  const clampedMic = Math.max(0.08, Math.min(1, micLevel));

  return (
    <section
      aria-label="Voice conversation mode"
      data-voice-state={voiceState}
      className="mb-2.5 rounded-xl border border-[#2A3123] bg-[#131712] px-3.5 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="inline-flex items-center gap-2 whitespace-nowrap shrink-0">
            {statusMeta.icon}
            <span className={`text-xs font-semibold tracking-tight ${statusMeta.textClass}`}>
              {statusMeta.label}
            </span>
          </div>

          <div
            className="flex h-6 items-center gap-[3px]"
            aria-hidden="true"
            data-testid="voice-waveform"
          >
            {WAVEFORM_WEIGHTS.map((weight, idx) => {
              let heightPct = 20;
              if (isMutedState) {
                heightPct = 18;
              } else if (isListening) {
                heightPct = Math.round(18 + clampedMic * weight * 78);
              } else if (isSpeaking) {
                heightPct = Math.round(28 + weight * 62);
              } else if (isThinking) {
                heightPct = Math.round(24 + ((idx % 3) + 1) * 14);
              }

              return (
                <span
                  key={idx}
                  style={{ height: `${Math.min(100, heightPct)}%` }}
                  className={`w-[3px] rounded-full transition-[height] duration-150 ${statusMeta.barColor} ${
                    isSpeaking || isThinking ? 'animate-pulse' : ''
                  }`}
                />
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {transcript.trim().length > 0 && isListening && (
            <button
              type="button"
              onClick={onSendTranscriptNow}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#84CC16] px-2.5 text-xs font-semibold text-[#090B08] hover:bg-[#A3E635] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A3E635] whitespace-nowrap shrink-0"
            >
              <Send className="h-3 w-3" aria-hidden="true" />
              <span>Send now</span>
            </button>
          )}

          {(isThinking || isSpeaking) && (
            <button
              type="button"
              onClick={onInterrupt}
              aria-label="Interrupt response"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#3F3F46] bg-[#1E2028] px-2.5 text-xs font-medium text-[#F4F4F6] hover:border-[#84CC16]/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
            >
              <Square className="h-3 w-3 fill-current text-[#A3E635]" aria-hidden="true" />
              <span>Interrupt</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleMute}
            aria-label={isMutedState ? 'Unmute microphone' : 'Mute microphone'}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0 ${
              isMutedState
                ? 'border-[#5B2121] bg-[#1D1214] text-[#FCA5A5] hover:bg-[#2A171A]'
                : 'border-[#23272F] bg-[#161920] text-[#E4E4E7] hover:border-[#343A46]'
            }`}
          >
            {isMutedState ? (
              <>
                <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Unmute</span>
              </>
            ) : (
              <>
                <Mic className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
                <span>Mute</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Exit voice mode"
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#23272F] bg-[#161920] px-2.5 text-xs font-medium text-[#A1A1AA] hover:border-[#343A46] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Exit</span>
          </button>
        </div>
      </div>

      <div className="mt-2 flex flex-col gap-1">
        <p className="text-xs leading-relaxed text-[#D4D4D8]" aria-live="polite">
          {transcript.trim()
            ? transcript
            : isMutedState
              ? 'Microphone is muted. Click Unmute to resume hands-free listening.'
              : 'Speak naturally — pausing sends your message automatically. Speak during playback to interrupt.'}
        </p>

        {notice && (
          <p role="status" className="text-xs text-[#FBBF24]">
            {notice}
          </p>
        )}
      </div>
    </section>
  );
}
