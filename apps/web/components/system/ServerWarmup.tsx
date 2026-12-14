"use client";

import { useEffect } from "react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

// The free backend host goes to sleep when nobody has used it for a while, and the first request
// after that waits for it to boot. This fires one tiny, data-free ping to GET /health the moment
// any page opens (home page, login, app), so the server is already waking up while the person is
// still reading or typing. We never read the reply, it just knocks. It is a normal CORS request: a
// "no-cors" request made the browser block the reply under the API's Cross-Origin-Resource-Policy and log
// "ERR_BLOCKED_BY_RESPONSE.NotSameSite" in the console (harmless, but it looked like an error).
export function ServerWarmup() {
  useEffect(() => {
    try {
      void fetch(`${API_URL}/health`, { mode: "cors", credentials: "omit", cache: "no-store", keepalive: true }).catch(() => undefined);
    } catch {
      /* never let a warm-up ping affect the page */
    }
  }, []);
  return null;
}
