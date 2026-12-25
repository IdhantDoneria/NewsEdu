'use client';

import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useAlerts } from './AlertsContext';
import { IosInstallSteps, QuietHours, SensitivityCards, TopicChips } from './controls';
import { ArrowIcon, CheckIcon, CloseIcon } from './icons';
import { useDialog } from './useDialog';
import { unblockHelp } from '@/lib/client/alerts';

const PUSH_COPY = {
  on: { ok: true, text: 'Background push is on too, so alerts reach you even when Meridian is closed.' },
  unavailable: { ok: false, text: 'Alerts arrive while Meridian is open in a tab or app. Background delivery is not set up on this site yet.' },
  unsupported: { ok: false, text: 'This browser cannot receive background push. Alerts arrive while Meridian is open.' },
  offline: { ok: false, text: 'You are offline, so background delivery could not be set up.', retry: true },
  failed: { ok: false, text: 'Background delivery could not be set up this time.', retry: true },
};

/** First-run sheet: centred card on desktop, bottom sheet on phones. */
export default function AlertsOnboarding() {
  const a = useAlerts();
  const rootRef = useRef(null);
  const titleRef = useRef(null);
  const [edition] = useState(() => (typeof document === 'undefined' ? 'geopolitics' : document.querySelector('[data-edition]')?.getAttribute('data-edition') || 'geopolitics'));
  const [step, setStep] = useState('choose'); // choose | enabling | done | denied | dismissed
  const [mode, setMode] = useState(a.prefs.mode);
  const [topics, setTopics] = useState(() => (a.prefs.topics.length ? a.prefs.topics : a.interests.slice(0, 6)));
  const [quiet, setQuiet] = useState(a.prefs.quiet);
  const [push, setPush] = useState(null);
  const [testState, setTestState] = useState({ busy: false, msg: '' });
  const [busyRetry, setBusyRetry] = useState(false);

  const close = a.closeOnboarding;
  useDialog({ active: true, rootRef, onClose: close, initialFocusRef: titleRef, lockScroll: true });

  const platform = a.platform;
  const inAppOnly = platform.kind !== 'ok';
  const interestsKey = useMemo(() => [...a.interests].sort().join(','), [a.interests]);

  const savePrefs = () => {
    // Topics identical to the reader's interests stay "my interests" so they keep following what they read.
    const same = [...topics].sort().join(',') === interestsKey;
    a.setPrefs({ mode, topics: same ? [] : topics, quiet });
  };

  const turnOn = async () => {
    savePrefs();
    setStep('enabling');
    const r = await a.enable();
    if (r.ok) {
      setPush(r.push || 'unavailable');
      setStep('done');
    } else if (r.code === 'denied') setStep('denied');
    else if (r.code === 'dismissed') setStep('dismissed');
    else {
      a.finishInAppOnly();
      setStep('done');
      setPush('unsupported');
    }
  };

  const keepInApp = () => {
    savePrefs();
    a.finishInAppOnly();
    close();
  };

  const retryPush = async () => {
    setBusyRetry(true);
    const r = await a.enable();
    setBusyRetry(false);
    if (r.ok) setPush(r.push || 'unavailable');
  };

  const test = async () => {
    setTestState({ busy: true, msg: '' });
    const r = await a.sendTest();
    const msg = r.ok
      ? r.via === 'push'
        ? 'Sent. It should arrive in a few seconds, even if you switch tabs.'
        : r.via === 'system'
          ? 'Sent. Look for the system notification.'
          : 'Here it is, in the app.'
      : r.error === 'rate-limited'
        ? 'One test a minute. Try again shortly.'
        : r.error === 'offline'
          ? 'You are offline. Try again when you are back online.'
          : 'The test did not go through. Try again.';
    setTestState({ busy: false, msg });
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className="al-root" data-al-edition={edition}>
      <div className="al-backdrop al-backdrop-modal" onClick={close} aria-hidden="true" />
      <div ref={rootRef} className="al-sheet" role="dialog" aria-modal="true" aria-labelledby="al-ob-title" tabIndex={-1}>
        <span className="al-handle al-handle-sheet" aria-hidden="true" />
        <button type="button" className="al-icon-btn al-sheet-x" onClick={close} aria-label="Close">
          <CloseIcon />
        </button>

        <div className="al-sheet-scroll">
          <p className="al-eyebrow">Meridian Alerts</p>
          <h2 id="al-ob-title" className="al-sheet-title" ref={titleRef} tabIndex={-1}>
            {step === 'done'
              ? 'You are set'
              : step === 'denied'
                ? 'Notifications are blocked'
                : step === 'dismissed'
                  ? 'No problem'
                  : 'Get alerts for what truly breaks'}
          </h2>

          {step === 'choose' && (
            <>
              <p className="al-lede">A few a day at most, never a digest. Only stories that are new, unexpected or move markets, and each one opens straight into the story here.</p>

              {platform.kind === 'ios-install' && <IosInstallSteps />}
              {platform.kind === 'unsupported' && (
                <p className="al-callout" role="note">
                  {platform.reason === 'insecure'
                    ? 'System notifications need a secure (https) connection. In-app alerts still work.'
                    : 'This browser cannot show system notifications. In-app alerts still work: look for the bell.'}
                </p>
              )}

              <section className="al-block" aria-labelledby="al-ob-how">
                <h3 id="al-ob-how">How often</h3>
                <SensitivityCards value={mode} onChange={setMode} />
              </section>

              <section className="al-block" aria-labelledby="al-ob-topics">
                <h3 id="al-ob-topics">Topics you care about <span>(optional)</span></h3>
                <TopicChips value={topics} onChange={setTopics} interests={a.interests} />
              </section>

              <section className="al-block" aria-labelledby="al-ob-quiet">
                <h3 id="al-ob-quiet" className="al-sr">Quiet hours</h3>
                <QuietHours quiet={quiet} onChange={(p) => setQuiet((q) => ({ ...q, ...p }))} />
              </section>

              <div className="al-actions">
                {inAppOnly ? (
                  <button type="button" className="al-btn-primary" onClick={keepInApp}>
                    {platform.kind === 'ios-install' ? 'Keep in-app alerts for now' : 'Keep in-app alerts'}
                  </button>
                ) : (
                  <>
                    <button type="button" className="al-btn-primary" onClick={turnOn}>
                      Turn on alerts <ArrowIcon />
                    </button>
                    <button type="button" className="al-text-btn" onClick={keepInApp}>
                      In-app only
                    </button>
                  </>
                )}
              </div>
              {!inAppOnly && <p className="al-fine">Your browser will ask for permission. You can change everything later in Settings.</p>}
            </>
          )}

          {step === 'enabling' && (
            <div className="al-wait" role="status">
              <span className="al-spinner" aria-hidden="true" />
              <p>Waiting for your browser&hellip; choose Allow when it asks.</p>
            </div>
          )}

          {step === 'done' && (
            <>
              <ul className="al-done-list">
                <li>
                  <span className="al-done-tick"><CheckIcon /></span>
                  <span>In-app alerts are on: look for the bell.</span>
                </li>
                {!push || push === 'unsupported' ? null : (
                  <li>
                    <span className="al-done-tick"><CheckIcon /></span>
                    <span>System notifications are on while Meridian is open.</span>
                  </li>
                )}
                {push && PUSH_COPY[push] && (
                  <li className={PUSH_COPY[push].ok ? '' : 'al-done-soft'}>
                    <span className="al-done-tick">{PUSH_COPY[push].ok ? <CheckIcon /> : <span className="al-done-dash" />}</span>
                    <span>
                      {PUSH_COPY[push].text}{' '}
                      {PUSH_COPY[push].retry && (
                        <button type="button" className="al-link-btn" onClick={retryPush} disabled={busyRetry}>
                          {busyRetry ? 'Retrying…' : 'Retry'}
                        </button>
                      )}
                    </span>
                  </li>
                )}
              </ul>
              <div className="al-actions">
                <button type="button" className="al-btn-primary" onClick={test} disabled={testState.busy}>
                  {testState.busy ? 'Sending…' : 'Send me a test alert'}
                </button>
                <button type="button" className="al-text-btn" onClick={close}>
                  Done
                </button>
              </div>
              <p className="al-fine" role="status" aria-live="polite">{testState.msg}</p>
            </>
          )}

          {step === 'denied' && (
            <>
              <p className="al-lede">Your browser is blocking notifications for this site, so only in-app alerts will work for now.</p>
              <p className="al-callout" role="note">{unblockHelp()}</p>
              <div className="al-actions">
                <button type="button" className="al-btn-primary" onClick={turnOn}>
                  I changed it, check again
                </button>
                <button
                  type="button"
                  className="al-text-btn"
                  onClick={() => {
                    a.finishInAppOnly();
                    close();
                  }}
                >
                  Continue with in-app alerts
                </button>
              </div>
            </>
          )}

          {step === 'dismissed' && (
            <>
              <p className="al-lede">The permission prompt was closed without an answer, so nothing was turned on. In-app alerts still work.</p>
              <div className="al-actions">
                <button type="button" className="al-btn-primary" onClick={turnOn}>
                  Ask again
                </button>
                <button
                  type="button"
                  className="al-text-btn"
                  onClick={() => {
                    a.finishInAppOnly();
                    close();
                  }}
                >
                  Keep in-app alerts
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
