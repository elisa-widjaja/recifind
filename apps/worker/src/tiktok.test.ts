import { describe, it, expect, vi } from 'vitest';
import { extractTikTokItemFromHtml, fetchTikTokItem } from './tiktok';

// Minimal page shaped like a real TikTok video page (2026-12): generic og
// tags, full item in the rehydration script.
function tiktokPage(itemStruct: Record<string, unknown>): string {
  const data = {
    __DEFAULT_SCOPE__: {
      'webapp.app-context': { language: 'en' },
      'webapp.video-detail': { statusCode: 0, statusMsg: '', itemInfo: { itemStruct } },
    },
  };
  return `<!DOCTYPE html><html><head><title>TikTok - Make Your Day</title>
<script>window.x = "</script>";</script>
<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(data)}</script>
</head><body></body></html>`;
}

const AMAZU = {
  id: '7710396878801653014',
  desc: 'Full Recipe↓ Day 18/50 | CHICKEN AMAZU DON 🛒 INGREDIENTS: Servings: 2 - Rice: 2 bowls - Chicken thigh: 300g </script-ish> "quoted"',
  video: {
    cover: 'https://p19-common-sign.tiktokcdn-us.com/cover.jpg',
    originCover: 'https://p19-common-sign.tiktokcdn-us.com/origin.jpg',
  },
  author: { uniqueId: 'aisletotokyo', nickname: 'Shota Horii | Aisle to Tokyo' },
};

describe('extractTikTokItemFromHtml', () => {
  it('reads caption, cover and author from the rehydration JSON', () => {
    expect(extractTikTokItemFromHtml(tiktokPage(AMAZU))).toEqual({
      caption: AMAZU.desc,
      coverUrl: 'https://p19-common-sign.tiktokcdn-us.com/cover.jpg',
      author: 'Shota Horii | Aisle to Tokyo',
    });
  });

  it('falls back to originCover, then a photo-post image, for the cover', () => {
    expect(extractTikTokItemFromHtml(tiktokPage({ ...AMAZU, video: { originCover: 'https://x/o.jpg' } }))?.coverUrl)
      .toBe('https://x/o.jpg');
    expect(extractTikTokItemFromHtml(tiktokPage({
      ...AMAZU, video: {}, imagePost: { images: [{ imageURL: { urlList: ['https://x/photo1.jpg'] } }] },
    }))?.coverUrl).toBe('https://x/photo1.jpg');
  });

  it('uses uniqueId when there is no nickname', () => {
    expect(extractTikTokItemFromHtml(tiktokPage({ ...AMAZU, author: { uniqueId: 'aisletotokyo' } }))?.author)
      .toBe('aisletotokyo');
  });

  it('returns null when the script is missing, malformed, or has no item', () => {
    expect(extractTikTokItemFromHtml('<html><head><title>TikTok - Make Your Day</title></head></html>')).toBeNull();
    expect(extractTikTokItemFromHtml('<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{not json</script>')).toBeNull();
    expect(extractTikTokItemFromHtml(
      '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{"__DEFAULT_SCOPE__":{"webapp.video-detail":{"statusCode":10204}}}</script>'
    )).toBeNull();
    expect(extractTikTokItemFromHtml(tiktokPage({ desc: '', video: {} }))).toBeNull();
  });

  it('decodes escaped quotes, backslashes and \\u escapes in the caption', () => {
    const desc = 'Day 18/50 "Amazu" \\ sauce \u2193 done';
    const page = tiktokPage({ ...AMAZU, desc }).replace('Day 18/50', 'Day 18\\u002F50');
    expect(extractTikTokItemFromHtml(page)?.caption).toBe(desc);
  });

  it('ignores keys that appear before itemStruct in the blob', () => {
    const page = tiktokPage(AMAZU).replace('"webapp.app-context":{', '"webapp.app-context":{"desc":"WRONG","cover":"https://wrong/x.jpg","nickname":"WRONG",');
    expect(extractTikTokItemFromHtml(page)).toEqual({
      caption: AMAZU.desc,
      coverUrl: 'https://p19-common-sign.tiktokcdn-us.com/cover.jpg',
      author: 'Shota Horii | Aisle to Tokyo',
    });
  });

  it('ignores non-http cover values', () => {
    expect(extractTikTokItemFromHtml(tiktokPage({ ...AMAZU, video: { cover: '', originCover: 'data:abc' } }))?.coverUrl)
      .toBeNull();
  });
});

describe('fetchTikTokItem', () => {
  it('fetches the page with a browser UA and extracts the item', async () => {
    const fetchImpl = vi.fn(async () => new Response(tiktokPage(AMAZU), { status: 200 }));
    const item = await fetchTikTokItem('https://www.tiktok.com/t/ZPNVD6DAF/', fetchImpl as unknown as typeof fetch);
    expect(item?.caption).toContain('CHICKEN AMAZU DON');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://www.tiktok.com/t/ZPNVD6DAF/');
    expect((init.headers as Record<string, string>)['User-Agent']).toMatch(/Safari/);
    expect(init.redirect).toBe('follow');
  });

  it('returns null on non-OK responses and thrown errors', async () => {
    expect(await fetchTikTokItem('https://www.tiktok.com/x', (async () => new Response('', { status: 403 })) as unknown as typeof fetch)).toBeNull();
    expect(await fetchTikTokItem('https://www.tiktok.com/x', (async () => { throw new Error('boom'); }) as unknown as typeof fetch)).toBeNull();
  });

  it('aborts and returns null when the page is slower than the timeout', async () => {
    const slow = ((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    })) as unknown as typeof fetch;
    const started = Date.now();
    expect(await fetchTikTokItem('https://www.tiktok.com/x', slow, [50, 50])).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('retries once after a timeout and returns the second attempt', async () => {
    let n = 0;
    const flaky = ((_u: string, init: RequestInit) => {
      if (n++ === 0) {
        return new Promise((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
      }
      return Promise.resolve(new Response(tiktokPage(AMAZU), { status: 200 }));
    }) as unknown as typeof fetch;
    const item = await fetchTikTokItem('https://www.tiktok.com/x', flaky, [50, 1000]);
    expect(item?.caption).toContain('CHICKEN AMAZU DON');
    expect(n).toBe(2);
  });

  it('retries when the page has no item data, but not on 404', async () => {
    const noData = vi.fn(async () => new Response('<html>TikTok - Make Your Day</html>', { status: 200 }));
    expect(await fetchTikTokItem('https://www.tiktok.com/x', noData as unknown as typeof fetch, [1000, 1000])).toBeNull();
    expect(noData).toHaveBeenCalledTimes(2);
    const gone = vi.fn(async () => new Response('', { status: 404 }));
    expect(await fetchTikTokItem('https://www.tiktok.com/x', gone as unknown as typeof fetch, [1000, 1000])).toBeNull();
    expect(gone).toHaveBeenCalledTimes(1);
  });
});
