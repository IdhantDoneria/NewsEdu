'use client';

import { useId } from 'react';

import { CheckIcon } from './icons';
import { TOPICS } from '@/lib/intelligence/topics.mjs';
import { pausedLabel } from '@/lib/alerts/client-logic.mjs';
import { unblockHelp } from '@/lib/client/alerts';

const TOPIC_LABELS = Object.fromEntries(TOPICS.map((t) => [t.id, t.label]));
export const topicLabel = (id) => TOPIC_LABELS[id] || id;

export const MODE_CARDS = [
  { id: 'breaking', title: 'Only the big ones', body: 'Breaking and critical stories only.', volume: 'Typically 0 to 3 a day, often none.' },
  { id: 'balanced', title: 'Balanced', body: 'The big ones, plus notable stories in your topics.', volume: 'Typically 1 to 4 a day, never over your daily limit.' },
  { id: 'more', title: 'More', body: 'Every notable story as well.', volume: 'Busy days can reach your daily limit. Quiet days stay quiet.' },
];

/* ----------------------------- switch ----------------------------- */

export function Switch({ checked, onChange, label, hint, disabled }) {
  const id = useId();
  return (
    <div className="al-switch-row">
      <div className="al-switch-text">
        <label htmlFor={id}>{label}</label>
        {hint && <p id={`${id}-hint`}>{hint}</p>}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className="al-switch"
        data-on={checked ? 'true' : 'false'}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span className="al-switch-thumb" />
      </button>
    </div>
  );
}

/* ----------------------------- sensitivity ----------------------------- */

export function SensitivityCards({ value, onChange }) {
  const name = useId();
  return (
    <div className="al-radio-grid" role="radiogroup" aria-label="How often should we alert you?">
      {MODE_CARDS.map((m) => (
        <label key={m.id} className="al-radio-card" data-checked={value === m.id ? 'true' : 'false'}>
          <input type="radio" name={name} value={m.id} checked={value === m.id} onChange={() => onChange(m.id)} />
          <span className="al-radio-title">
            {m.title}
            <span className="al-radio-tick" aria-hidden="true">
              <CheckIcon size={13} />
            </span>
          </span>
          <span className="al-radio-body">{m.body}</span>
          <span className="al-radio-volume">{m.volume}</span>
        </label>
      ))}
    </div>
  );
}

/* ----------------------------- topics ----------------------------- */

export function TopicChips({ value, onChange, interests = [] }) {
  const toggle = (id) => onChange(value.includes(id) ? value.filter((t) => t !== id) : [...value, id].slice(0, 12));
  return (
    <div>
      <div className="al-chips" role="group" aria-label="Topics to prioritise">
        {TOPICS.map((t) => (
          <button key={t.id} type="button" className="al-chip" aria-pressed={value.includes(t.id)} onClick={() => toggle(t.id)}>
            {value.includes(t.id) && <CheckIcon size={11} />}
            {t.label}
          </button>
        ))}
      </div>
      <p className="al-hint">
        {value.length
          ? `${value.length} selected. Notable stories in these topics can reach you.`
          : interests.length
            ? `None selected: we use the topics you read (${interests.slice(0, 3).map(topicLabel).join(', ')}${interests.length > 3 ? '…' : ''}).`
            : 'None selected: we will learn from what you read.'}
      </p>
    </div>
  );
}

/* ----------------------------- quiet hours ----------------------------- */

export function QuietHours({ quiet, onChange }) {
  const startId = useId();
  const endId = useId();
  return (
    <div className="al-quiet">
      <Switch
        checked={quiet.on}
        onChange={(on) => onChange({ on })}
        label="Quiet hours"
        hint="No interruptions while you are likely asleep."
      />
      {quiet.on && (
        <div className="al-quiet-body">
          <div className="al-time-row">
            <div>
              <label htmlFor={startId}>From</label>
              <input id={startId} type="time" value={quiet.start} onChange={(e) => e.target.value && onChange({ start: e.target.value })} />
            </div>
            <div>
              <label htmlFor={endId}>Until</label>
              <input id={endId} type="time" value={quiet.end} onChange={(e) => e.target.value && onChange({ end: e.target.value })} />
            </div>
          </div>
          <Switch
            checked={quiet.criticalBypass}
            onChange={(criticalBypass) => onChange({ criticalBypass })}
            label="Critical alerts can still come through"
            hint="Reserved for the rare story worth waking you for."
          />
        </div>
      )}
    </div>
  );
}

/* ----------------------------- daily limit ----------------------------- */

export function CapStepper({ value, onChange }) {
  return (
    <div className="al-stepper">
      <div className="al-switch-text">
        <span id="al-cap-label">Daily limit</span>
        <p>Most system notifications in 24 hours. Critical alerts ignore it.</p>
      </div>
      <div className="al-stepper-ctl" role="group" aria-labelledby="al-cap-label">
        <button type="button" className="al-step" onClick={() => onChange(value - 1)} disabled={value <= 1} aria-label="Fewer alerts per day">
          −
        </button>
        <output aria-live="polite">{value}</output>
        <button type="button" className="al-step" onClick={() => onChange(value + 1)} disabled={value >= 8} aria-label="More alerts per day">
          +
        </button>
      </div>
    </div>
  );
}

/* ----------------------------- pause ----------------------------- */

export function PauseField({ prefs, onPause }) {
  const label = pausedLabel(prefs);
  return (
    <div className="al-pause">
      <div className="al-switch-text">
        <span>Pause alerts</span>
        <p>{label || 'Silence interruptions for a while. Alerts still collect in the bell.'}</p>
      </div>
      <div className="al-pause-btns">
        {label ? (
          <button type="button" className="al-btn-quiet" onClick={() => onPause(null)}>
            Resume now
          </button>
        ) : (
          <>
            <button type="button" className="al-btn-quiet" onClick={() => onPause('1h')}>
              1 hour
            </button>
            <button type="button" className="al-btn-quiet" onClick={() => onPause('8h')}>
              8 hours
            </button>
            <button type="button" className="al-btn-quiet" onClick={() => onPause('tomorrow')}>
              Until tomorrow
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/* ----------------------------- channel status ----------------------------- */

const STATE_TEXT = { on: 'On', off: 'Off', blocked: 'Blocked', unavailable: 'Unavailable' };

export function ChannelList({ channels }) {
  const rows = [
    { key: 'in', name: 'In-app', body: 'The bell and live toasts while Meridian is open.', status: channels.inApp },
    {
      key: 'sys',
      name: 'System notifications',
      body:
        channels.system.state === 'blocked'
          ? `Blocked by your browser. ${unblockHelp()}`
          : 'Banners from your device while Meridian is open in a tab or installed app.',
      status: channels.system,
    },
    channels.background && {
      key: 'bg',
      name: 'Background push',
      body: 'Delivered even when Meridian is closed.',
      status: channels.background,
    },
  ].filter(Boolean);
  return (
    <ul className="al-channels" aria-label="Delivery channels">
      {rows.map((r) => (
        <li key={r.key} className="al-channel" data-state={r.status.state}>
          <span className="al-channel-dot" aria-hidden="true" />
          <div>
            <p className="al-channel-name">{r.name}</p>
            <p className="al-channel-body">{r.body}</p>
          </div>
          <span className="al-channel-state">{r.status.label || STATE_TEXT[r.status.state]}</span>
        </li>
      ))}
    </ul>
  );
}

/* ----------------------------- iPhone install steps ----------------------------- */

export function IosInstallSteps() {
  return (
    <div className="al-ios">
      <p className="al-ios-lead">iPhone and iPad only deliver alerts to apps on the Home Screen.</p>
      <ol className="al-ios-steps">
        <li>
          <span className="al-ios-n">1</span>
          <span>
            Tap <b>Share</b>
            <svg className="al-ios-glyph" width="16" height="18" viewBox="0 0 16 20" fill="none" aria-hidden="true">
              <path d="M8 1v11M4.5 4.5 8 1l3.5 3.5M3 8.5H2.5A1.5 1.5 0 0 0 1 10v7a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 15 17v-7a1.5 1.5 0 0 0-1.5-1.5H13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            in Safari&apos;s toolbar.
          </span>
        </li>
        <li>
          <span className="al-ios-n">2</span>
          <span>
            Choose <b>Add to Home Screen</b>
            <svg className="al-ios-glyph" width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <rect x="2" y="2" width="16" height="16" rx="3.5" stroke="currentColor" strokeWidth="1.5" />
              <path d="M10 6v8M6 10h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            , then <b>Add</b>.
          </span>
        </li>
        <li>
          <span className="al-ios-n">3</span>
          <span>Open Meridian from your Home Screen and turn alerts on there.</span>
        </li>
      </ol>
    </div>
  );
}
