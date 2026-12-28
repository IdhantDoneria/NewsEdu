/**
 * Runs inline in <head>. React only starts once every script of the page has
 * arrived, so one lost request on a bad connection would leave the page dead
 * until someone reloads it. Ask again instead: after 1, 2, 4, 8 and 16 seconds,
 * or once the connection is back. Files the running app adds later carry their
 * own onerror and are retried by the bundler.
 *
 * The browser holds this back until the stylesheets above it are done, so files
 * can fail before anyone listens: those are looked for afterwards.
 *
 * Written as a function so it can be read and tested; it must not use anything
 * from outside itself. lib/client/refetch.js at the root of the repository is the same script.
 */
export function refetchLostFiles(window: Window, document: Document) {
  const tries: Record<string, number> = {};
  const arrived: Record<string, boolean> = {};
  const urlOf = (file: HTMLElement | null) => {
    const isScript = file && file.tagName === "SCRIPT";
    if (!isScript && !(file && file.tagName === "LINK" && (file as HTMLLinkElement).rel === "stylesheet")) return "";
    const url = file.getAttribute(isScript ? "src" : "href") || "";
    return url.indexOf("/_next/static/") === 0 ? url : "";
  };
  const askAgain = (lost: HTMLElement) => {
    let next: HTMLElement;
    if (lost.tagName === "SCRIPT") {
      const script = document.createElement("script"); // a cloned script never runs again
      script.async = true;
      script.setAttribute("src", lost.getAttribute("src") || "");
      next = script;
    } else {
      next = lost.cloneNode() as HTMLElement;
    }
    lost.replaceWith(next);
  };
  const failed = (lost: HTMLElement) => {
    const url = urlOf(lost);
    if (!url || lost.onerror) return;
    const n = (tries[url] = (tries[url] || 0) + 1);
    if (n > 5) return;
    if (window.navigator.onLine === false) window.addEventListener("online", () => askAgain(lost), { once: true });
    else window.setTimeout(() => askAgain(lost), 1000 * 2 ** (n - 1));
  };
  window.addEventListener("error", (event) => failed(event.target as HTMLElement), true);
  document.addEventListener("load", (event) => (arrived[urlOf(event.target as HTMLElement)] = true), true);

  // Stylesheets that failed before this ran are missing, unreadable or empty, depending on the browser and the failure.
  document.querySelectorAll<HTMLLinkElement>(`link[rel="stylesheet"]`).forEach((link) => {
    try {
      if (link.sheet!.cssRules.length) return;
    } catch {
      /* it failed */
    }
    failed(link);
  });
  // A script's past cannot be seen. If the page is still not running (its .stuck-note is there) a while after
  // everything settled, ask again for all that nobody saw arrive: running one twice does no harm.
  window.addEventListener("load", () =>
    window.setTimeout(() => {
      if (!document.querySelector(".stuck-note")) return;
      document.querySelectorAll<HTMLElement>("script[src]:not([nomodule])").forEach((script) => {
        const url = urlOf(script);
        if (!arrived[url] && !tries[url]) failed(script);
      });
    }, 1000)
  );
}

export const REFETCH_SCRIPT = `(${refetchLostFiles})(window,document)`;
