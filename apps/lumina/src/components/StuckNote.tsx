"use client";

import { useEffect, useState } from "react";

/**
 * Shown by CSS alone (.stuck-note) when the scripts never run: blocked, not
 * delivered, or too new for the browser. A running page removes it at once.
 */
export default function StuckNote() {
  const [running, setRunning] = useState(false);
  useEffect(() => setRunning(true), []);
  if (running) return null;
  return (
    <p className="stuck-note">
      Lumina is taking too long to open. <a href="">Reload it</a>. If that doesn’t help, update your browser: Safari
      16.4, Chrome 111, Firefox 128 or newer. Your notes are still saved here.
    </p>
  );
}
