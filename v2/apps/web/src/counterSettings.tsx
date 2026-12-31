import { useRef, useState, type FormEvent } from 'react';
import { CelebrationSample, celebrationNames, celebrationStyles, type CelebrationChoice, type CelebrationStyle } from './counterCelebrations';
import { soundNames, type CounterSound, type useCounterAudio } from './counterAudio';

export interface ScreenSettings {
  brand: string;
  promo: string;
  privacy: 'shared' | 'private' | 'staff';
  style: CelebrationChoice;
  intensity: 'still' | 'gentle' | 'lively';
  sound: CounterSound;
  volume: number;
  muted: boolean;
}

// Trusted host input only; not a substitute for API authorization.
export interface ScreenPolicy {
  screenId: string;
  locked: boolean;
  defaults?: Partial<ScreenSettings>;
}

const defaults: ScreenSettings = {
  brand: 'confetti', promo: 'Thank you for shopping with us', privacy: 'shared',
  style: 'rotate', intensity: 'lively', sound: 'auto', volume: 65, muted: true,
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
    sound: input.sound && celebrationStyles.some(style => style === input.sound) ? input.sound : defaults.sound,
    volume: typeof input.volume === 'number' && Number.isFinite(input.volume) ? Math.min(100, Math.max(0, Math.round(input.volume))) : defaults.volume,
    muted: input.muted !== false,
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
  const [voice, setVoice] = useState({ enabled: false, amount: false });
  function save(input: ScreenSettings, speak: boolean, speakAmount: boolean) {
    if (policy.locked) return;
    const next = normalize(input);
    setSettings(next);
    setVoice({ enabled: speak, amount: speak && speakAmount && next.privacy !== 'private' });
    try {
      localStorage.setItem(key, JSON.stringify({ ...next, privacy: next.privacy === 'staff' ? 'shared' : next.privacy }));
      setTemporary(false);
    } catch { setTemporary(true); }
  }
  return { settings, temporary, voice, save };
}

type Controls = ReturnType<typeof useScreenSettings> & {
  audio: ReturnType<typeof useCounterAudio>; nextRotation: CelebrationStyle; onOpenChange: (open: boolean) => void;
};
export function ScreenControls({ settings, save, voice, audio, nextRotation, onOpenChange }: Controls) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(settings);
  const [speak, setSpeak] = useState(false);
  const [speakAmount, setSpeakAmount] = useState(false);
  const { voiceAvailable, state, previewStatus, stopPreview } = audio;
  const previewStyle = draft.sound !== 'auto' ? draft.sound : draft.style === 'rotate' ? nextRotation : draft.style;
  function updateSound(patch: Partial<ScreenSettings>) {
    stopPreview();
    setDraft({ ...draft, ...patch });
  }
  function open() {
    setDraft(settings);
    setSpeak(voice.enabled);
    setSpeakAmount(voice.amount);
    dialog.current?.showModal();
    onOpenChange(true);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft.muted && draft.volume > 0) audio.unlock();
    stopPreview();
    save(draft, voiceAvailable && speak, speakAmount);
    dialog.current?.close();
  }
  return <>
    <button aria-haspopup="dialog" onClick={open}>Settings</button>
    <dialog className="ctSettings" ref={dialog} onClose={() => { stopPreview(); onOpenChange(false); }} aria-labelledby="ctTitle">
      <form onSubmit={submit}>
        <h2 id="ctTitle">Screen settings</h2>
        <label>Display name<input maxLength={32} value={draft.brand} onChange={e => setDraft({ ...draft, brand: e.target.value })}/></label>
        <label>Idle message · blank to hide<input maxLength={92} value={draft.promo} onChange={e => setDraft({ ...draft, promo: e.target.value })}/></label>
        <label>Privacy<select aria-label="Privacy" value={draft.privacy} onChange={e => {
          const privacy = e.target.value as ScreenSettings['privacy'];
          if (privacy === 'private') setSpeakAmount(false);
          setDraft({ ...draft, privacy });
        }}>
          <option value="shared">Shared · hide payer and reference</option>
          <option value="private">Private · also hide amount</option>
          <option value="staff">Staff · show payer and short reference</option>
        </select></label>
        <label>Celebration<select aria-label="Celebration" value={draft.style} onChange={e => updateSound({ style: e.target.value as ScreenSettings['style'] })}>
          {(['rotate', ...celebrationStyles] as const).map(style => <option key={style} value={style}>{celebrationNames[style]}</option>)}
        </select></label>
        <CelebrationSample choice={draft.style}/>
        <label>Motion<select aria-label="Motion" value={draft.intensity} onChange={e => setDraft({ ...draft, intensity: e.target.value as ScreenSettings['intensity'] })}>
          <option value="lively">Lively</option><option value="gentle">Gentle</option><option value="still">Still</option>
        </select></label>
        <fieldset className="ctSoundSettings">
          <legend>Counter audio</legend>
          <label>Sound<select aria-label="Sound" value={draft.sound} onChange={e => updateSound({ sound: e.target.value as CounterSound })}>
            {(['auto', ...celebrationStyles] as const).map(sound => <option key={sound} value={sound}>{soundNames[sound]}</option>)}
          </select></label>
          <label><span>Volume · {draft.volume}%</span><input type="range" aria-label="Volume" aria-valuetext={draft.volume + '%'} min="0" max="100" value={draft.volume}
            onChange={e => updateSound({ volume: e.currentTarget.valueAsNumber })}/></label>
          <label className="ctVoice"><input type="checkbox" aria-label="Mute" checked={draft.muted} onChange={e => updateSound({ muted: e.target.checked })}/>
            Mute sound and voice</label>
          <p>Volume and Mute apply to effects and voice. Counter audio starts muted on new screens.</p>
          <div className="ctSoundPreview"><button type="button" onClick={() => audio.preview(previewStyle, draft.muted, draft.volume)}>Preview sound</button>
            <p role="status">{previewStatus || (state === 'unsupported' ? 'Sound effects are not supported in this browser.' : state === 'blocked' ? 'Sound is blocked. Try Preview sound after unmuting.' : '')}</p></div>
          <label className="ctVoice"><input type="checkbox" checked={voiceAvailable && speak} disabled={!voiceAvailable} onChange={e => {
            setSpeak(e.target.checked);
            if (!e.target.checked) setSpeakAmount(false);
          }}/>{voiceAvailable ? 'Announce success · local English voice only' : 'No local English voice available'}</label>
          <label className="ctVoice"><input type="checkbox" checked={speakAmount && speak && voiceAvailable && draft.privacy !== 'private'}
            disabled={!speak || !voiceAvailable || draft.privacy === 'private'} onChange={e => setSpeakAmount(e.target.checked)}/>
            Include the payment amount aloud for this session</label>
          <p>Amounts are never spoken in Private mode. Voice never reads payer details or references.</p>
        </fieldset>
        <p>Use public text only. Voice and staff mode reset on reload. Device reduced motion takes priority.</p>
        <div><button type="button" onClick={() => { updateSound(defaults); setSpeak(false); setSpeakAmount(false); }}>Defaults</button>
          <button type="button" onClick={() => dialog.current?.close()}>Cancel</button><button type="submit">Save</button></div>
      </form>
    </dialog>
  </>;
}
