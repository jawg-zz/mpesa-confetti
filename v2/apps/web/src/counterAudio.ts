import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CelebrationStyle } from './counterCelebrations';

export type CounterSound = 'auto' | CelebrationStyle;
export const soundNames: Record<CounterSound, string> = {
  auto: 'Auto · match celebration', pulse: 'Golden Pulse · chime', sparkle: 'Sparkle · twinkle',
  coins: 'Gold Coins · dropping clinks', balloons: 'Balloons · pops',
  fireworks: 'Fireworks · whistle and burst', trophy: 'Gold Trophy · fanfare',
};

type Part = [at: number, duration: number, wave: OscillatorType, from: number, to: number, gain: number];
type Noise = [at: number, duration: number, band: number, gain: number];
const sounds: Record<CelebrationStyle, { tones: Part[]; noise?: Noise[] }> = {
  pulse: { tones: [[0,.33,'sine',523,523,.29],[.085,.4,'sine',784,784,.22],[.155,.44,'sine',1047,1047,.15]] },
  sparkle: { tones: [[0,.19,'sine',1319,1319,.23],[.055,.19,'sine',1976,1976,.19],[.13,.2,'sine',1568,1568,.18],[.2,.29,'sine',2349,2349,.19],[.27,.26,'sine',2637,2637,.12]] },
  coins: { tones: [[0,.12,'triangle',2200,1730,.19],[.13,.15,'triangle',1630,1240,.27],[.26,.14,'triangle',1920,1430,.25],[.34,.12,'triangle',1140,1060,.22],[.4,.1,'triangle',1370,1260,.16],[.45,.09,'triangle',970,920,.12]], noise: [[.13,.047,4100,.16],[.26,.059,3650,.16],[.34,.04,3100,.12]] },
  balloons: { tones: [[0,.1,'sine',390,72,.32],[.15,.11,'sine',515,89,.31],[.33,.09,'sine',330,61,.32]], noise: [[0,.089,1700,.46],[.15,.1,2040,.41],[.33,.078,1120,.46]] },
  fireworks: { tones: [[0,.37,'sine',490,1660,.2],[.37,.31,'sine',112,46,.34],[.43,.17,'triangle',470,180,.1]], noise: [[.37,.34,820,.54],[.48,.19,3100,.22],[.6,.12,1900,.13]] },
  trophy: { tones: [[0,.21,'triangle',392,392,.23],[.12,.22,'triangle',494,494,.23],[.24,.35,'triangle',587,587,.25],[.36,.44,'triangle',784,784,.23],[.36,.46,'sine',494,494,.13],[.36,.45,'sine',587,587,.14]] },
};

function contextClass() {
  return window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

function playEffect(ctx: AudioContext, style: CelebrationStyle, volume: number) {
  const start = ctx.currentTime + .012;
  const master = ctx.createGain();
  master.gain.value = volume * .59;
  master.connect(ctx.destination);
  const sources: AudioScheduledSourceNode[] = [];
  let end = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    master.disconnect();
    for (const source of sources) {
      source.onended = null;
      try { source.stop(); } catch { /* A source may not have started. */ }
      source.disconnect();
    }
  };
  function envelope(source: AudioScheduledSourceNode, at: number, duration: number, level: number, filter?: BiquadFilterNode) {
    const time = start + at;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(.0001, time);
    gain.gain.exponentialRampToValueAtTime(level, time + (filter ? .004 : .016));
    gain.gain.exponentialRampToValueAtTime(.0001, time + duration);
    if (filter) { source.connect(filter); filter.connect(gain); }
    else source.connect(gain);
    gain.connect(master);
    sources.push(source);
    source.onended = () => { source.disconnect(); filter?.disconnect(); gain.disconnect(); };
    source.start(time);
    source.stop(time + duration + .008);
    end = Math.max(end, at + duration);
  }
  try {
    const mix = sounds[style];
    for (const [at, duration, type, from, to, gain] of mix.tones) {
      const oscillator = ctx.createOscillator();
      oscillator.type = type;
      oscillator.frequency.setValueAtTime(from, start + at);
      oscillator.frequency.exponentialRampToValueAtTime(to, start + at + duration);
      envelope(oscillator, at, duration, gain);
    }
    if (mix.noise) {
      const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * .36), ctx.sampleRate);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
      for (const [at, duration, band, gain] of mix.noise) {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = band;
        filter.Q.value = .75;
        envelope(source, at, duration, gain, filter);
      }
    }
  } catch (error) { stop(); throw error; }
  return { stop, milliseconds: Math.ceil((end + .11) * 1000) };
}

function localEnglish() {
  try {
    if (typeof SpeechSynthesisUtterance === 'undefined') return;
    const local = window.speechSynthesis?.getVoices().filter(voice => voice.localService === true && /^en(-|_|$)/i.test(voice.lang));
    return local?.find(voice => /^en[-_]ke$/i.test(voice.lang)) ?? local?.[0];
  } catch { return undefined; }
}

function announcement(real: boolean, amountMinor?: number) {
  const prefix = real ? 'Payment received.' : 'Simulated payment received.';
  if (amountMinor === undefined || !Number.isSafeInteger(amountMinor) || amountMinor < 0) return prefix;
  const shillings = Math.floor(amountMinor / 100);
  const cents = amountMinor % 100;
  return prefix + ' ' + shillings + ' Kenyan ' + (shillings === 1 ? 'shilling' : 'shillings') +
    (cents ? ' and ' + cents + (cents === 1 ? ' cent.' : ' cents.') : '.');
}

type AudioState = 'unsupported' | 'unlock' | 'blocked' | 'ready';
type Presentation = {
  id?: string; style: CelebrationStyle; muted: boolean; volume: number;
  voice: boolean; real: boolean; amountMinor?: number; previewAllowed: boolean;
};

export function useCounterAudio({ id, style, muted, volume, voice, real, amountMinor, previewAllowed }: Presentation) {
  const context = useRef<AudioContext>();
  const [state, setState] = useState<AudioState>(() => contextClass() ? 'unlock' : 'unsupported');
  const [voiceAvailable, setVoiceAvailable] = useState(() => !!localEnglish());
  const [voiceFailed, setVoiceFailed] = useState(false);
  const [previewStatus, setPreviewStatus] = useState('');
  const last = useRef<string>();
  const observed = useRef<string>();
  const stopPayment = useRef<() => void>();
  const stopSample = useRef<() => void>();

  const stopPreview = useCallback(() => {
    stopSample.current?.();
    stopSample.current = undefined;
    setPreviewStatus('');
  }, []);

  const unlock = useCallback(() => {
    if (document.hidden) return;
    try {
      const Audio = contextClass();
      if (!Audio) return;
      const existing = context.current;
      const ctx = existing && existing.state !== 'closed' ? existing : new Audio();
      if (ctx !== existing) {
        context.current = ctx;
        let running = ctx.state === 'running';
        ctx.onstatechange = () => {
          if (ctx !== context.current) return;
          const ready = ctx.state === 'running';
          if (running && !ready) { stopPayment.current?.(); stopPreview(); }
          running = ready;
          setState(ready ? 'ready' : 'unlock');
        };
      }
      if (ctx.state === 'running') setState('ready');
      else void ctx.resume().then(() => {
        if (ctx === context.current) setState(ctx.state === 'running' ? 'ready' : 'blocked');
      }, () => { if (ctx === context.current) setState('blocked'); });
      return ctx;
    } catch { setState('blocked'); }
  }, [stopPreview]);

  useEffect(() => {
    const synth = window.speechSynthesis;
    const update = () => setVoiceAvailable(!!localEnglish());
    synth?.addEventListener('voiceschanged', update);
    update();
    return () => synth?.removeEventListener('voiceschanged', update);
  }, []);

  useEffect(() => {
    if (muted || volume === 0) return;
    const onGesture = (event: Event) => { if (event.isTrusted) unlock(); };
    window.addEventListener('click', onGesture, true);
    window.addEventListener('keydown', onGesture, true);
    return () => {
      window.removeEventListener('click', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
    };
  }, [muted, volume, unlock]);

  useLayoutEffect(() => {
    if (!previewAllowed) stopPreview();
    return () => { stopSample.current?.(); };
  }, [previewAllowed, stopPreview]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) { stopPayment.current?.(); stopPreview(); }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      const ctx = context.current;
      context.current = undefined;
      if (ctx) { ctx.onstatechange = null; void ctx.close().catch(() => {}); }
    };
  }, [stopPreview]);

  useLayoutEffect(() => {
    // If the receipt disappears before the deferred start, it is still a
    // spent presentation: reopening it must not start a delayed sound.
    if (!id && observed.current) last.current = observed.current;
    observed.current = id;
  }, [id]);

  useLayoutEffect(() => {
    if (!id || last.current === id) return;
    let effect: ReturnType<typeof playEffect> | undefined;
    let speech: SpeechSynthesisUtterance | undefined;
    let speakTimer: ReturnType<typeof setTimeout> | undefined;
    let voiceTimeout: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const stop = () => {
      cancelled = true;
      clearTimeout(start);
      clearTimeout(speakTimer);
      clearTimeout(voiceTimeout);
      effect?.stop();
      if (speech) {
        speech.onstart = speech.onend = speech.onerror = null;
        window.speechSynthesis?.cancel();
        speech = undefined;
      }
    };
    // Commit playback after the effect is installed. StrictMode's setup/cleanup
    // probe cancels this callback without consuming or playing the payment.
    const start = setTimeout(() => {
      last.current = id;
      if (document.hidden || cancelled || muted || volume === 0) return;
      const ctx = context.current;
      if (ctx?.state === 'running') {
        try { effect = playEffect(ctx, style, volume / 100); } catch { setState('blocked'); }
      } else if (contextClass()) setState('blocked');
      if (!voice) return;
      function speak() {
        const selected = localEnglish();
        if (cancelled || document.hidden || !selected) return;
        try {
          setVoiceFailed(false);
          const utterance = new SpeechSynthesisUtterance(announcement(real, amountMinor));
          speech = utterance;
          utterance.voice = selected;
          utterance.lang = selected.lang;
          utterance.volume = volume / 100;
          utterance.onstart = () => clearTimeout(voiceTimeout);
          utterance.onend = () => { clearTimeout(voiceTimeout); speech = undefined; };
          utterance.onerror = () => { clearTimeout(voiceTimeout); speech = undefined; setVoiceFailed(true); };
          voiceTimeout = setTimeout(() => { if (speech) { setVoiceFailed(true); stop(); } }, 1600);
          window.speechSynthesis.speak(utterance);
        } catch { setVoiceFailed(true); stop(); }
      }
      if (effect) speakTimer = setTimeout(speak, effect.milliseconds);
      else speak();
    }, 0);
    const discard = () => { last.current = id; stop(); };
    stopPayment.current = discard;
    return () => { stop(); if (stopPayment.current === discard) stopPayment.current = undefined; };
  }, [id, style, muted, volume, voice, real, amountMinor]);

  function preview(style: CelebrationStyle, muted: boolean, volume: number) {
    stopPreview();
    if (!previewAllowed || document.hidden) return;
    if (muted || volume === 0) { setPreviewStatus('Unmute and raise Volume to preview sound.'); return; }
    if (!contextClass()) { setPreviewStatus('Sound effects are not supported in this browser.'); return; }
    // Resume only inside the preview gesture, and abandon a delayed/blocked
    // preview rather than letting it start after the dialog is closed.
    const ctx = unlock();
    let effect: ReturnType<typeof playEffect> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function finish() {
      if (stopSample.current !== stop || document.hidden) return;
      if (ctx?.state === 'running') {
        clearTimeout(timer);
        ctx.removeEventListener('statechange', finish);
        try { effect = playEffect(ctx, style, volume / 100); setPreviewStatus('Playing sample.'); }
        catch { setPreviewStatus('Could not play the sample. Try Preview sound again.'); return; }
        timer = setTimeout(() => { stopPreview(); }, effect.milliseconds);
      }
    }
    function stop() { clearTimeout(timer); ctx?.removeEventListener('statechange', finish); effect?.stop(); }
    stopSample.current = stop;
    if (!ctx) { setPreviewStatus('Sound is blocked. Try Preview sound again.'); return; }
    setPreviewStatus('Preparing sound sample…');
    timer = setTimeout(() => { stop(); setPreviewStatus('Sound is blocked. Try Preview sound again.'); }, 850);
    ctx.addEventListener('statechange', finish);
    finish();
  }

  return { state, voiceAvailable, voiceFailed, preview, previewStatus, stopPreview, unlock };
}
