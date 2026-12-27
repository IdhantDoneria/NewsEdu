'use client';

import { useEffect, useState } from 'react';

/**
 * For readers whose browser never gets to run the scripts: it is too old for
 * them, something blocks them, or a file did not arrive. Such a page would say
 * "Loading…" for good. This note comes with the HTML, CSS alone shows it after a
 * while (.stuck-note), and the first thing a running page does is remove it.
 */
export default function StuckNote() {
  const [running, setRunning] = useState(false);
  useEffect(() => setRunning(true), []);
  if (running) return null;
  return (
    <p className="stuck-note" data-nosnippet="">
      This page is taking too long. <a href="">Reload it</a>. If that doesn’t help, update your browser: Safari 16.4, Chrome 111,
      Firefox 111 or newer.
    </p>
  );
}
