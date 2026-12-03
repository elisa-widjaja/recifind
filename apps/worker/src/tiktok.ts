// TikTok video metadata from the public video page.
//
// TikTok's oEmbed endpoint stopped returning `title` (the caption),
// `author_name` and `thumbnail_url` in late 2026 — it now only returns the
// player iframe, even for TikTok's own documentation example. The video page
// still embeds the full item as JSON in
// <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">, at
// __DEFAULT_SCOPE__["webapp.video-detail"].itemInfo.itemStruct:
//   desc            full caption (ingredients + steps for recipe videos)
//   video.cover     poster frame (signed CDN URL, expires in days — callers
//                   must re-host it, which save-time persistPreviewImage does)
//   author.nickname creator display name
// Photo/slideshow posts carry their images under imagePost.images[].

export type TikTokItem = {
  caption: string;
  coverUrl: string | null;
  author: string | null;
};

const REHYDRATION_MARKER = 'id="__UNIVERSAL_DATA_FOR_REHYDRATION__"';
const ITEM_STRUCT_KEY = '"itemStruct":';

// Same desktop Safari UA fetchOembedCaption already uses for TikTok.
const TIKTOK_PAGE_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

// Per-attempt page timeouts. Successful fetches from worker IPs take
// ~0.4-0.7s; TikTok occasionally stalls one, so a short first attempt plus
// one retry beats one long wait. Worst case (both time out) is 2.7s, leaving
// room for the callers' fallbacks inside the iOS Share Extension's ~4s budget.
export const TIKTOK_PAGE_ATTEMPT_TIMEOUTS_MS = [1200, 1500];

function firstHttpUrl(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c === 'string' && /^https?:\/\//i.test(c)) return c;
  }
  return null;
}

// Reads the JSON string value of the first `"key":"..."` at or after `from`
// (and before `limit`). Scans for the closing quote and JSON-decodes only that
// small literal.
function readJsonStringAfter(html: string, key: string, from: number, limit: number): string | null {
  const needle = `"${key}":"`;
  const at = html.indexOf(needle, from);
  if (at < 0 || at >= limit) return null;
  const valueStart = at + needle.length;
  let i = valueStart;
  while (i < limit) {
    const q = html.indexOf('"', i);
    if (q < 0 || q >= limit) return null;
    let backslashes = 0;
    for (let j = q - 1; j >= valueStart && html.charCodeAt(j) === 92 /* \\ */; j--) backslashes++;
    if (backslashes % 2 === 0) {
      try {
        const value = JSON.parse(html.slice(valueStart - 1, q + 1));
        return typeof value === 'string' ? value : null;
      } catch {
        return null;
      }
    }
    i = q + 1;
  }
  return null;
}

// CPU matters here: the worker runs on the free plan (10ms CPU per request)
// and the rehydration JSON is ~300KB, which cost several ms to JSON.parse
// whole. The fields we need all sit inside itemStruct (near the end of the
// blob), so jump there with indexOf and decode only those few string values.
// Key order inside itemStruct is id, desc, ..., video{cover, originCover, ...},
// author{..., nickname, ...}, so the first match of each key after
// "itemStruct": is the item's own field.
export function extractTikTokItemFromHtml(html: string): TikTokItem | null {
  const at = html.indexOf(REHYDRATION_MARKER);
  if (at < 0) return null;
  const scriptStart = html.indexOf('>', at);
  const scriptEnd = scriptStart < 0 ? -1 : html.indexOf('</script>', scriptStart);
  if (scriptStart < 0 || scriptEnd < 0) return null;
  const item = html.indexOf(ITEM_STRUCT_KEY, scriptStart);
  if (item < 0 || item >= scriptEnd) return null;

  const caption = (readJsonStringAfter(html, 'desc', item, scriptEnd) ?? '').trim();

  const imagePostAt = html.indexOf('"imagePost":{', item);
  const photoUrlListAt = imagePostAt >= 0 && imagePostAt < scriptEnd
    ? html.indexOf('"urlList":["', imagePostAt)
    : -1;
  const firstPhoto = photoUrlListAt >= 0 && photoUrlListAt < scriptEnd
    ? (() => {
        // urlList is an array of strings; decode its first element.
        const valueStart = photoUrlListAt + '"urlList":['.length;
        const end = html.indexOf('"', valueStart + 1);
        if (end < 0) return null;
        try { return JSON.parse(html.slice(valueStart, end + 1)) as string; } catch { return null; }
      })()
    : null;

  const coverUrl = firstHttpUrl(
    readJsonStringAfter(html, 'cover', item, scriptEnd),
    readJsonStringAfter(html, 'originCover', item, scriptEnd),
    readJsonStringAfter(html, 'dynamicCover', item, scriptEnd),
    firstPhoto,
  );
  const nickname = (readJsonStringAfter(html, 'nickname', item, scriptEnd) ?? '').trim();
  const uniqueId = (readJsonStringAfter(html, 'uniqueId', item, scriptEnd) ?? '').trim();
  const author = nickname || uniqueId || null;

  if (!caption && !coverUrl) return null;
  return { caption, coverUrl, author };
}

// Fetches a TikTok video page (short /t/ links are followed) and extracts the
// item. Never throws; returns null on any failure, block, or timeout so
// callers can fall through to their existing paths.
export async function fetchTikTokItem(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutsMs: number[] = TIKTOK_PAGE_ATTEMPT_TIMEOUTS_MS
): Promise<TikTokItem | null> {
  for (let attempt = 0; attempt < timeoutsMs.length; attempt++) {
    const result = await fetchTikTokItemOnce(url, fetchImpl, timeoutsMs[attempt], attempt);
    // 'retry' = timeout/network error/5xx/no data: worth one more roll.
    if (result !== 'retry') return result;
  }
  return null;
}

async function fetchTikTokItemOnce(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  attempt: number
): Promise<TikTokItem | null | 'retry'> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const res = await fetchImpl(url, {
      headers: {
        'User-Agent': TIKTOK_PAGE_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      console.log('[tiktok-page]', { url, attempt, status: res.status, outcome: 'http-error', ms: Date.now() - startedAt });
      // 404/410 = the video is gone; retrying won't help.
      return res.status === 404 || res.status === 410 ? null : 'retry';
    }
    const html = await res.text();
    const item = extractTikTokItemFromHtml(html);
    console.log('[tiktok-page]', {
      url,
      attempt,
      status: res.status,
      bytes: html.length,
      outcome: item?.caption ? 'caption' : item ? 'cover-only' : 'no-item',
      ms: Date.now() - startedAt,
    });
    return item ?? 'retry';
  } catch (err) {
    console.log('[tiktok-page]', { url, attempt, outcome: 'error', error: String(err), ms: Date.now() - startedAt });
    return 'retry';
  } finally {
    clearTimeout(timer);
  }
}
