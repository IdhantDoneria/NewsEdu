'use client';

import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';

import Guard from './Guard';

// The chat is large and not needed for first paint: load it once the browser is idle.
const ChatWidget = dynamic(() => import('./ChatWidget'), { ssr: false });

const CONVERSATION_KEY = 'meridian.chat.v1';

export default function ChatLoader() {
  const [ready, setReady] = useState(false);
  const [crashes, setCrashes] = useState(0);

  useEffect(() => {
    const go = () => setReady(true);
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(go, { timeout: 3000 });
      return () => window.cancelIdleCallback(id);
    }
    const t = setTimeout(go, 1500);
    return () => clearTimeout(t);
  }, []);

  // A conversation that cannot be drawn would crash the chat again on every page:
  // drop it and start the chat afresh, once.
  const onCrash = () => {
    try {
      window.sessionStorage.removeItem(CONVERSATION_KEY);
    } catch {
      /* storage unavailable */
    }
    setCrashes((n) => n + 1);
  };

  if (!ready) return null;
  return (
    <Guard key={Math.min(crashes, 1)} name="chat" onError={onCrash}>
      <ChatWidget />
    </Guard>
  );
}
