import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CelebrationSample, celebrationNames, celebrationStyles, type CelebrationChoice } from './counterCelebrations';

export interface ScreenSettings {
  brand: string;
  promo: string;
  privacy: 'shared' | 'private' | 'staff';
  style: CelebrationChoice;
  intensity: 'still' | 'gentle' | 'lively';
}

// Trusted host input only; not a substitute for API authorization.
export interface ScreenPolicy {
  screenId: string;
  locked: boolean;
  defaults?: Partial<ScreenSettings>;
}

const defaults: ScreenSettings = {
  brand: 'confetti', promo: 'Thank you for shopping with us', privacy: 'shared',
  style: 'rotate', intensity: 'lively',
};

function plain(value: unknown, limit: number, fallback: string) {
  if (typeof value !== 'string') return fallback;
  return Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim()).slice(0, limit).join('');
}

function normalize(input: Partial<ScreenSettings>): ScreenSettings {
  return {
    brand: plain(input.brand, 32, defaults.brand) || defaults.brand,
    promo: plain(input.promo, 92, defaults.promo),
    privacy: input.privacy === 'private' || input.privacy === 'staff' ? input.privacy : 'shared',
    style: input.style && celebrationStyles.some(style => style === input.style) ? input.style : defaults.style,
    intensity: input.intensity === 'still' || input.intensity === 'gentle' ? input.intensity : 'lively',
  };
}

export function useScreenSettings(policy: ScreenPolicy) {
  const key = `confetti:counter:v1:${policy.screenId}`;
  const [settings, setSettings] = useState(() => {
    if (!policy.locked) {
      try {
        const saved = JSON.parse(localStorage.getItem(key) || 'null');
        if (saved && typeof saved === 'object') return normalize({ ...saved, privacy: saved.privacy === 'private' ? 'private' : 'shared' });
      } catch { /* Storage may be disabled on kiosks. */ }
    }
    return normalize(policy.defaults ?? defaults);
  });
  const [temporary, setTemporary] = useState(false);
  const [voice, setVoice] = useState(false);
  function save(input: ScreenSettings, speak: boolean) {
    if (policy.locked) return;
    const next = normalize(input);
    setSettings(next);
    setVoice(speak);
    try {
      localStorage.setItem(key, JSON.stringify({ ...next, privacy: next.privacy === 'staff' ? 'shared' : next.privacy }));
      setTemporary(false);
    } catch { setTemporary(true); }
  }
  return { settings, temporary, voice, save };
}

function localEnglish() {
  try {
    if (typeof SpeechSynthesisUtterance === 'undefined') return;
    return window.speechSynthesis?.getVoices().find(v => v.localService === true && /^en(-|_|$)/i.test(v.lang));
  } catch { return undefined; }
}

export function useAnnouncement(id: string | undefined, enabled: boolean, real: boolean) {
  const [available, setAvailable] = useState(() => !!localEnglish());
  const [failed, setFailed] = useState(false);
  const last = useRef<string>();
  useEffect(() => {
    const update = () => setAvailable(!!localEnglish());
    window.speechSynthesis?.addEventListener('voiceschanged', update);
    update();
    return () => window.speechSynthesis?.removeEventListener('voiceschanged', update);
  }, []);
  useEffect(() => {
    setFailed(false);
    if (!id || last.current === id) return;
    last.current = id;
    if (!enabled || !available) return;
    const voice = localEnglish();
    if (!voice) { setAvailable(false); return; }
    try {
      const message = new SpeechSynthesisUtterance(real ? 'Payment received.' : 'Simulated payment received.');
      message.voice = voice;
      message.lang = voice.lang;
      message.onerror = () => setFailed(true);
      window.speechSynthesis.speak(message);
      return () => {
        message.onerror = null;
        window.speechSynthesis.cancel();
      };
    } catch { setFailed(true); }
  }, [id, enabled, real, available]);
  return { available, failed };
}

type Controls = ReturnType<typeof useScreenSettings> & { available: boolean; onOpenChange: (open: boolean) => void };
export function ScreenControls({ settings, save, voice, available, onOpenChange }: Controls) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(settings);
  const [speak, setSpeak] = useState(false);
  function open() {
    setDraft(settings);
    setSpeak(voice);
    dialog.current?.showModal();
    onOpenChange(true);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    save(draft, available && speak);
    dialog.current?.close();
  }
  return <>
    <button aria-haspopup="dialog" onClick={open}>Settings</button>
    <dialog className="ctSettings" ref={dialog} onClose={() => onOpenChange(false)} aria-labelledby="ctTitle">
      <form onSubmit={submit}>
        <h2 id="ctTitle">Screen settings</h2>
        <label>Display name<input maxLength={32} value={draft.brand} onChange={e => setDraft({ ...draft, brand: e.target.value })}/></label>
        <label>Idle message · blank to hide<input maxLength={92} value={draft.promo} onChange={e => setDraft({ ...draft, promo: e.target.value })}/></label>
        <label>Privacy<select aria-label="Privacy" value={draft.privacy} onChange={e => setDraft({ ...draft, privacy: e.target.value as ScreenSettings['privacy'] })}>
          <option value="shared">Shared · hide payer and reference</option>
          <option value="private">Private · also hide amount</option>
          <option value="staff">Staff · show payer and short reference</option>
        </select></label>
        <label>Celebration<select aria-label="Celebration" value={draft.style} onChange={e => setDraft({ ...draft, style: e.target.value as ScreenSettings['style'] })}>
          {(['rotate', ...celebrationStyles] as const).map(style => <option key={style} value={style}>{celebrationNames[style]}</option>)}
        </select></label>
        <CelebrationSample choice={draft.style}/>
        <label>Motion<select aria-label="Motion" value={draft.intensity} onChange={e => setDraft({ ...draft, intensity: e.target.value as ScreenSettings['intensity'] })}>
          <option value="lively">Lively</option><option value="gentle">Gentle</option><option value="still">Still</option>
        </select></label>
        <label className="ctVoice"><input type="checkbox" checked={available && speak} disabled={!available} onChange={e => setSpeak(e.target.checked)}/>
          {available ? 'Announce success · local voice only' : 'No local English voice available'}</label>
        <p>Use public text only. Voice and staff mode reset on reload. Device reduced motion takes priority.</p>
        <div><button type="button" onClick={() => { setDraft(defaults); setSpeak(false); }}>Defaults</button>
          <button type="button" onClick={() => dialog.current?.close()}>Cancel</button><button type="submit">Save</button></div>
      </form>
    </dialog>
  </>;
}
