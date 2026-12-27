import Link from 'next/link';

export const metadata = {
  title: 'Page not found — The Meridian Brief',
};

export default function NotFound() {
  return (
    <main className="shell crash-page">
      <h1>There’s no page here</h1>
      <p>The link may be mistyped, or the story may have left the 72-hour window.</p>
      <div className="crash-actions">
        <Link className="follow-btn" href="/">
          Front page
        </Link>
        <Link className="chip" href="/search">
          Search the news
        </Link>
      </div>
    </main>
  );
}
