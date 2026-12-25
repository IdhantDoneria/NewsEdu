'use client';

import { useState } from 'react';

import AlertCard from './AlertCard';
import { useAlerts } from './AlertsContext';
import { CapStepper, ChannelList, IosInstallSteps, PauseField, QuietHours, SensitivityCards, TopicChips } from './controls';
import PageChrome from '../intel/PageChrome';
import { unblockHelp } from '@/lib/client/alerts';

const PUSH_NOTES = {
  on: 'Background push is on.',
  unavailable: 'System notifications are on. Background push is not set up on this site yet.',
  unsupported: 'System notifications are on. This browser cannot receive background push.',
  offline: 'System notifications are on, but you are offline so background push could not be set up. Try again once you are back online.',
  failed: 'System notifications are on, but background push could not be set up this time. Try again.',
};

/** /alerts: every control from onboarding, plus pause, channel status and the inbox. */
export default function AlertsSettings() {
  const a = useAlerts();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState({ busy: false, msg: '' });

  const body = !a ? (
    <p className="al-note">Alerts are loading.</p>
  ) : (
    <Body a={a} notice={notice} setNotice={setNotice} busy={busy} setBusy={setBusy} test={test} setTest={setTest} />
  );

  return (
    <PageChrome kicker="Alerts" title="Meridian Alerts">
      {body}
    </PageChrome>
  );
}

function Body({ a, notice, setNotice, busy, setBusy, test, setTest }) {
  const { prefs, channels, platform, permission, inbox } = a;
  const systemOn = channels.system.state === 'on';

  const enable = async () => {
    setBusy(true);
    setNotice('');
    const r = await a.enable();
    setBusy(false);
    if (r.ok) setNotice(PUSH_NOTES[r.push] || 'System notifications are on.');
    else if (r.code === 'denied') setNotice(`Your browser blocked notifications. ${unblockHelp()}`);
    else if (r.code === 'dismissed') setNotice('The permission prompt was closed without an answer. Nothing changed.');
    else if (r.code === 'ios-install') setNotice('');
    else setNotice('This browser cannot show system notifications. In-app alerts still work.');
  };

  const disable = async () => {
    setBusy(true);
    await a.disable();
    setBusy(false);
    setNotice('System notifications are off. In-app alerts stay on.');
  };

  const runTest = async () => {
    setTest({ busy: true, msg: '' });
    const r = await a.sendTest();
    setTest({
      busy: false,
      msg: r.ok
        ? r.via === 'push'
          ? 'Sent through background push. It should arrive in a few seconds.'
          : r.via === 'system'
            ? 'Sent. Look for the system notification.'
            : 'System notifications are off, so here is how it looks in the app.'
        : r.error === 'rate-limited'
          ? 'One test a minute. Try again shortly.'
          : r.error === 'offline'
            ? 'You are offline. Try again when you are back online.'
            : 'The test did not go through. Try again.',
    });
  };

  const backgroundMissing = channels.background && channels.background.state === 'off' && permission === 'granted';

  return (
    <div className="al-settings">
      <p className="al-lede al-settings-lede">
        Meridian interrupts you rarely and only for stories that are new, unexpected or move markets. Choose how, and how often.
      </p>

      <section className="al-set-section" aria-labelledby="al-s-delivery">
        <h2 id="al-s-delivery">Delivery</h2>
        <ChannelList channels={channels} />

        {platform.kind === 'ios-install' && <IosInstallSteps />}
        {platform.kind === 'unsupported' && (
          <p className="al-callout" role="note">
            {platform.reason === 'insecure'
              ? 'System notifications need a secure (https) connection.'
              : 'This browser cannot show system notifications.'}{' '}
            In-app alerts still work.
          </p>
        )}

        {platform.kind === 'ok' && (
          <div className="al-set-actions">
            {systemOn ? (
              <button type="button" className="al-btn-quiet" onClick={disable} disabled={busy}>
                Turn off system notifications
              </button>
            ) : channels.system.state === 'blocked' ? null : (
              <button type="button" className="al-btn-primary" onClick={enable} disabled={busy}>
                {busy ? 'Waiting for your browser…' : 'Turn on system notifications'}
              </button>
            )}
            {backgroundMissing && systemOn && (
              <button type="button" className="al-btn-quiet" onClick={enable} disabled={busy}>
                Set up background push
              </button>
            )}
            <button type="button" className="al-btn-quiet" onClick={runTest} disabled={test.busy}>
              {test.busy ? 'Sending…' : 'Send a test alert'}
            </button>
          </div>
        )}
        {platform.kind !== 'ok' && (
          <div className="al-set-actions">
            <button type="button" className="al-btn-quiet" onClick={runTest} disabled={test.busy}>
              {test.busy ? 'Sending…' : 'Send a test alert'}
            </button>
          </div>
        )}
        <p className="al-fine" role="status" aria-live="polite">{notice || test.msg}</p>
      </section>

      <section className="al-set-section" aria-labelledby="al-s-how">
        <h2 id="al-s-how">How often</h2>
        <SensitivityCards value={prefs.mode} onChange={(mode) => a.setPrefs({ mode })} />
      </section>

      <section className="al-set-section" aria-labelledby="al-s-topics">
        <h2 id="al-s-topics">Topics</h2>
        <TopicChips value={prefs.topics} onChange={(topics) => a.setPrefs({ topics })} interests={a.interests} />
      </section>

      <section className="al-set-section" aria-labelledby="al-s-quiet">
        <h2 id="al-s-quiet">Quiet hours and limits</h2>
        <QuietHours quiet={prefs.quiet} onChange={(quiet) => a.setPrefs({ quiet })} />
        <CapStepper value={prefs.dailyCap} onChange={(dailyCap) => a.setPrefs({ dailyCap })} />
        <PauseField prefs={prefs} onPause={a.pause} />
      </section>

      <section className="al-set-section" aria-labelledby="al-s-recent">
        <h2 id="al-s-recent">Recent alerts</h2>
        {inbox.length === 0 ? (
          <p className="al-note">Nothing urgent so far. This is where alerts collect, even the ones that did not interrupt you.</p>
        ) : (
          <ul className="al-list al-list-page" aria-label="Recent alerts">
            {inbox.slice(0, 12).map((alert) => (
              <AlertCard key={alert.id} alert={alert} now={Date.now()} onOpen={(al) => a.markOneRead(al.id)} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
