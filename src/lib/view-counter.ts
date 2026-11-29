const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const JWT_RE = /^eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+$/;
const BOT_RE = /bot|crawl|spider|slurp|mediapartners/i;
const MAX_CAS_ATTEMPTS = 5;
const DEFAULT_FETCH_TIMEOUT_MS = 8000;

// In-flight guard: blocks concurrent/StrictMode remount calls for the same id
// until the first one settles (cleared in finally below).
const pendingViewIds = new Set<string>();

// One timeout-bounded HTTP request: response status plus the already-read
// body text.
type FetchResult = { ok: boolean; status: number; text: string };

// Hard timeout per HTTP request covering BOTH fetch() and res.text(), so a
// hung connection or body read cannot leave the await chain unresolved. The
// abortPromise race also covers mocks/runtimes where the signal is not wired
// into fetch/text: even if they never observe the signal, the race rejects on
// abort (signal.reason, falling back to a generic timeout error). The timer
// and the abort listener are always cleared, so nothing leaks.
async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<FetchResult> {
  const controller = new AbortController();
  const { signal } = controller;
  let rejectAbort!: (reason?: unknown) => void;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () =>
    rejectAbort(signal.reason ?? new Error('Request timeout'));
  signal.addEventListener('abort', onAbort);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await Promise.race([
      fetchImpl(url, { ...init, signal }),
      abortPromise,
    ]);
    const text = await Promise.race([res.text(), abortPromise]);
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function hasSessionMarker(storageKey: string): boolean {
  try {
    return sessionStorage.getItem(storageKey) != null;
  } catch {
    // sessionStorage unavailable (private mode etc.) — continue best-effort
    return false;
  }
}

function markSessionMarker(storageKey: string): void {
  try {
    sessionStorage.setItem(storageKey, '1');
  } catch {
    // recording the marker must never break counting
  }
}

/**
 * Increments posts.views once per post per session. Best-effort — resolves to
 * false on any failure and never throws.
 *
 * Order of guards: id validation → bot exclusion → session dedup → in-flight
 * dedup → env presence. Then 1st choice is the `increment_post_views` RPC
 * (atomic); only when the RPC is missing (404 / PGRST202) does it fall back to
 * a compare-and-set read-modify-write loop on posts.views (max 5 attempts,
 * `is_visible=eq.true` filter, `Prefer: return=representation`). The session
 * marker is written only after an increment is confirmed. Each HTTP request
 * (fetch and body read alike) is bounded by an AbortController timeout (8s
 * default, `config.timeoutMs` to override), so a hung request resolves to
 * false and releases the in-flight guard.
 */
export async function incrementPostViews(
  postId: string | number,
  config?: { url?: string; key?: string; timeoutMs?: number },
): Promise<boolean> {
  const id = String(postId);
  if (!UUID_RE.test(id) && !POSITIVE_INT_RE.test(id)) return false;

  if (
    typeof navigator !== 'undefined' &&
    BOT_RE.test(navigator.userAgent || '')
  ) {
    return false;
  }

  const storageKey = `viewed_post_${id}`;
  if (hasSessionMarker(storageKey)) return false;

  if (pendingViewIds.has(id)) return false;
  pendingViewIds.add(id);

  try {
    const url = config?.url ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = config?.key ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    if (!url || !key) return false;

    const timeoutMs =
      typeof config?.timeoutMs === 'number' &&
      Number.isFinite(config.timeoutMs) &&
      config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_FETCH_TIMEOUT_MS;

    const headers: Record<string, string> = {
      apikey: key,
      'Content-Type': 'application/json',
    };
    if (JWT_RE.test(key)) headers.Authorization = `Bearer ${key}`;

    // 1st choice: atomic RPC. Anything other than a confirmed `true` response
    // is treated as "RPC not usable" only for 404 / PGRST202; other outcomes
    // stop here.
    let rpc: FetchResult;
    try {
      rpc = await fetchWithTimeout(
        fetch,
        `${url}/rest/v1/rpc/increment_post_views`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ post_id: id }),
        },
        timeoutMs,
      );
    } catch {
      return false;
    }

    let rpcParsed: unknown;
    try {
      rpcParsed = JSON.parse(rpc.text);
    } catch {
      rpcParsed = undefined;
    }
    if (rpc.ok && rpcParsed === true) {
      markSessionMarker(storageKey);
      return true;
    }

    const rpcMissing = rpc.status === 404 || rpc.text.includes('PGRST202');
    if (!rpcMissing) return false;

    // Fallback: CAS read-modify-write loop. Each attempt re-reads views, then
    // PATCHes cur+1 guarded by the read value; an empty result means another
    // writer won the race and the loop retries.
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      let sel: FetchResult;
      let rows: unknown;
      try {
        sel = await fetchWithTimeout(
          fetch,
          `${url}/rest/v1/posts?id=eq.${encodeURIComponent(id)}&is_visible=eq.true&select=views`,
          { headers, cache: 'no-store' },
          timeoutMs,
        );
        rows = JSON.parse(sel.text);
      } catch {
        return false;
      }
      if (!sel.ok || !Array.isArray(rows) || !rows[0]) return false;

      let cur: number;
      let casFilter: string;
      if ((rows[0] as { views?: unknown }).views == null) {
        cur = 0;
        casFilter = '&views=is.null';
      } else {
        const n = Number((rows[0] as { views?: unknown }).views);
        cur = Number.isFinite(n) ? n : 0;
        casFilter = `&views=eq.${encodeURIComponent(String(cur))}`;
      }

      let patch: FetchResult;
      let updated: unknown;
      try {
        patch = await fetchWithTimeout(
          fetch,
          `${url}/rest/v1/posts?id=eq.${encodeURIComponent(id)}&is_visible=eq.true${casFilter}`,
          {
            method: 'PATCH',
            headers: { ...headers, Prefer: 'return=representation' },
            body: JSON.stringify({ views: cur + 1 }),
          },
          timeoutMs,
        );
        updated = JSON.parse(patch.text);
      } catch {
        return false;
      }
      if (!patch.ok || !Array.isArray(updated)) return false;
      if (updated.length > 0) {
        markSessionMarker(storageKey);
        return true;
      }
      // updated === [] → lost the race, retry with a fresh read
    }
    return false;
  } finally {
    pendingViewIds.delete(id);
  }
}
