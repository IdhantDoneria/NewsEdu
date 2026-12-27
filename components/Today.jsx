'use client';

import { useEffect, useState } from 'react';

const today = () => new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

/**
 * Today's date where the reader is. Filled in after mount: the pages are built
 * ahead of time, so a date in their HTML would be the server's, and out of date.
 */
export default function Today() {
  const [line, setLine] = useState('\u00a0');
  useEffect(() => {
    setLine(today());
    const id = setInterval(() => setLine(today()), 60_000);
    return () => clearInterval(id);
  }, []);
  return <span>{line}</span>;
}
