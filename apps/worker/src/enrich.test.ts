import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleParseRecipe, judgeTitleIsFood, fetchRawRecipeText, fetchOembedCaption, fetchRecipeHtml, captionExtract, youtubeVideo, textInference, structuredHtml, runEnrichmentChain, enrichAfterSave, handleEnrichRecipe, isAllowedSourceHost, isFacebookLinkShim, resolveSourceUrl, extractRecipeDetailsFromHtml, stripFacebookEngagementPrefix, geminiExtractFromCaption, facebookImageVision, extractFacebookPostMessage, callGemini } from './index';
import type { Env } from './index';

describe('fetchRawRecipeText', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns Jina AI text when fetch succeeds', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      text: async () => 'Ingredients: eggs, butter\n\nSteps: 1. Crack eggs'
    })));

    const result = await fetchRawRecipeText('https://somerecipeblog.com/scrambled-eggs');
    expect(result).toContain('eggs');
  });

  it('sends Authorization bearer to r.jina.ai when a Jina API key is provided', async () => {
    // Jina now 401s anonymous requests from low-reputation ASNs (which
    // includes Cloudflare's) — an authenticated request is what revives the
    // blog text-inference path for bot-walled hosts like AllRecipes.
    let sentInit: any = null;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      if (String(url).includes('r.jina.ai')) {
        sentInit = init;
        return { ok: true, text: async () => 'Ingredients: eggs, butter' };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://www.allrecipes.com/recipe/20144/banana-banana-bread/', { jinaApiKey: 'jina_test123' });
    expect(result).toContain('Ingredients');
    expect(sentInit?.headers?.Authorization).toBe('Bearer jina_test123');
  });

  it('omits the Authorization header when no Jina key is configured', async () => {
    let sentInit: any = null;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      if (String(url).includes('r.jina.ai')) {
        sentInit = init;
        return { ok: true, text: async () => 'Ingredients: eggs, butter' };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch);

    await fetchRawRecipeText('https://www.allrecipes.com/recipe/20144/banana-banana-bread/');
    expect(sentInit?.headers?.Authorization).toBeUndefined();
  });

  it('falls back to Instagram oEmbed caption when Jina AI fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if ((url as string).includes('r.jina.ai')) {
        return { ok: false, text: async () => '' };
      }
      if ((url as string).includes('instagram.com/oembed')) {
        return {
          ok: true,
          json: async () => ({
            title: 'Creamy pasta 🍝 Ingredients: 200g pasta, 100ml cream Steps: 1. Cook pasta 2. Add cream',
            author_name: 'chef_elisa'
          })
        };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://www.instagram.com/reel/DTBOQTNkmD2/');
    expect(result).not.toBeNull();
    expect(result).toContain('chef_elisa');
    expect(result).toContain('Creamy pasta');
  });

  it('returns null when both Jina AI and Instagram oEmbed fail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, text: async () => '' })) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://www.instagram.com/reel/XXXX/');
    expect(result).toBeNull();
  });

  it('falls back to TikTok oEmbed caption when Jina AI fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if ((url as string).includes('r.jina.ai')) {
        return { ok: false, text: async () => '' };
      }
      if ((url as string).includes('tiktok.com/oembed')) {
        return {
          ok: true,
          json: async () => ({
            title: 'Easy stir fry! Ingredients: chicken, soy sauce Steps: 1. Heat pan 2. Add chicken',
            author_name: 'cooktok'
          })
        };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://www.tiktok.com/@chef/video/123');
    expect(result).not.toBeNull();
    expect(result).toContain('cooktok');
  });

  it('returns null for non-social URLs when Jina AI fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, text: async () => '' })) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://somerecipeblog.com/pasta');
    expect(result).toBeNull();
  });

  it('falls back to YouTube oEmbed title when Jina AI fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if ((url as string).includes('r.jina.ai')) {
        return { ok: false, text: async () => '' };
      }
      if ((url as string).includes('youtube.com/oembed')) {
        return {
          ok: true,
          json: async () => ({
            title: 'One Pan Creamy Tuscan Chicken Recipe',
            author_name: 'RecipeChannel'
          })
        };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://www.youtube.com/watch?v=abc123');
    expect(result).not.toBeNull();
    expect(result).toContain('RecipeChannel');
    expect(result).toContain('Tuscan Chicken');
  });

  it('falls back to YouTube oEmbed for youtu.be short links', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if ((url as string).includes('r.jina.ai')) {
        return { ok: false, text: async () => '' };
      }
      if ((url as string).includes('youtube.com/oembed')) {
        return {
          ok: true,
          json: async () => ({ title: 'Quick Pasta Recipe', author_name: 'ChefJohn' })
        };
      }
      return { ok: false, text: async () => '' };
    }) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://youtu.be/abc123');
    expect(result).not.toBeNull();
    expect(result).toContain('Quick Pasta Recipe');
  });

  it('returns null when both Jina AI and YouTube oEmbed fail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, text: async () => '' })) as unknown as typeof fetch);

    const result = await fetchRawRecipeText('https://www.youtube.com/watch?v=xyz');
    expect(result).toBeNull();
  });
});

describe('fetchOembedCaption', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns null for non-social hosts', async () => {
    const result = await fetchOembedCaption('https://example.com/recipe');
    expect(result).toBeNull();
  });

  it('reads og:description from TikTok page HTML and prepends author', async () => {
    const html = `<html><head><meta property="og:description" content="Best pasta recipe ever"></head></html>`;
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => html })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(
      'https://www.tiktok.com/@chef_jane/video/12345',
      { fetchImpl: mockFetch }
    );
    expect(result).toBe('Recipe by TikTok creator:\n\nBest pasta recipe ever');
    // Direct page fetch — not oEmbed roundtrip.
    expect(String(mockFetch.mock.calls[0][0])).toBe('https://www.tiktok.com/@chef_jane/video/12345');
    // Browser User-Agent — Instagram/TikTok strip og: tags for bot UAs.
    expect((mockFetch.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      'User-Agent': expect.stringContaining('Safari'),
    });
  });

  it('strips Instagram metadata prefix and decodes HTML entities + emoji', async () => {
    // og:description on a real Instagram reel arrives wrapped in metadata
    // and double-quoted, with HTML entities + numeric entities for emoji.
    const html = `<html><head><meta property="og:description" content="1,075 likes, 23 comments - alicelovesbreakfast on May 6, 2026: &quot;BANANA BREAD &amp; FRENCH TOAST BAKE &#x1f34c;&#x1f35e; INGREDIENTS&quot;."></head></html>`;
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => html })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(
      'https://www.instagram.com/reel/abc123/',
      { fetchImpl: mockFetch }
    );
    expect(result).toBe('Recipe by Instagram creator:\n\nBANANA BREAD & FRENCH TOAST BAKE 🍌🍞 INGREDIENTS');
  });

  it('falls back to twitter:description when og:description is absent', async () => {
    const html = `<html><head><meta name="twitter:description" content="Spicy Thai noodles"></head></html>`;
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => html })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(
      'https://www.youtube.com/watch?v=abc',
      { fetchImpl: mockFetch }
    );
    expect(result).toBe('Recipe by YouTube creator:\n\nSpicy Thai noodles');
  });

  it('returns null when the page fetch fails', async () => {
    const mockFetch = vi.fn(async () => ({ ok: false, text: async () => '' })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(
      'https://www.tiktok.com/@chef_jane/video/12345',
      { fetchImpl: mockFetch }
    );
    expect(result).toBeNull();
  });

  it('returns null when neither og:description nor twitter:description is present', async () => {
    const html = `<html><head><title>Empty</title></head></html>`;
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => html })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(
      'https://www.instagram.com/reel/abc/',
      { fetchImpl: mockFetch }
    );
    expect(result).toBeNull();
  });

  // FB post pages serve the full caption ONLY in the embedded feed JSON
  // ("message":{"text":"..."}), and only to a Googlebot UA — og:title is just
  // the page name and og:description/twitter:description are capped ~200 chars.
  const fbPostJsonHtml = `<html><head>
    <meta property="og:title" content="Recipes Palace" />
    <meta name="twitter:description" content="Honey Chili Coconut Chicken - A deliciously sweet and spicy Honey Chili Coconut Chicken that brings together creamy coconut, golden honey, and a..." />
    </head><body><script>
    {"message":{"text":"Recipes Palace"},"other":1}
    {"message":{"text":"Honey Chili Coconut Chicken\\n\\n\\ud83c\\udf6f A deliciously sweet and spicy Honey Chili Coconut Chicken!\\n\\nIngredients:\\n\\n1 \\u00bd lbs (700 g) boneless, skinless chicken thighs\\n2 tbsp olive oil\\n4 cloves garlic, minced\\n\\nInstructions:\\n\\nSear the chicken until golden."}}
    </script></body></html>`;

  it('recovers the full FB post caption from embedded message JSON, preferring it over the truncated description', async () => {
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => fbPostJsonHtml })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(
      'https://www.facebook.com/61556380906367/posts/pfbid02abc/?d=n&mibextid=wwXIfr',
      { fetchImpl: mockFetch }
    );
    expect(result).not.toBeNull();
    expect(result).toContain('Ingredients:');
    expect(result).toContain('1 ½ lbs (700 g) boneless, skinless chicken thighs');
    expect(result).toContain('Sear the chicken until golden.');
    // Real newlines, not literal \n escapes.
    expect(result).not.toContain('\\n');
  });

  it('fetches FB post URLs with a Googlebot UA (posts serve the full page only to crawler UAs)', async () => {
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => fbPostJsonHtml })) as unknown as typeof fetch;
    await fetchOembedCaption(
      'https://www.facebook.com/61556380906367/posts/pfbid02abc/',
      { fetchImpl: mockFetch }
    );
    expect((mockFetch.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      'User-Agent': expect.stringContaining('Googlebot'),
    });
  });

  it('keeps the iPhone UA for FB reel URLs', async () => {
    const html = `<html><head><meta property="og:title" content="Full reel recipe with ingredients and steps that is long enough to win | Page | Facebook"></head></html>`;
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => html })) as unknown as typeof fetch;
    await fetchOembedCaption(
      'https://www.facebook.com/reel/12345678/',
      { fetchImpl: mockFetch }
    );
    expect((mockFetch.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      'User-Agent': expect.stringContaining('iPhone'),
    });
  });

  // story.php / permalink.php / group-permalink forms serve a stub to
  // datacenter IPs even with the Googlebot UA — the canonical /posts/ form is
  // the one Facebook answers with the full page. Normalize before fetching.
  it('normalizes m.facebook story.php to the canonical /posts/ form before fetching', async () => {
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => fbPostJsonHtml })) as unknown as typeof fetch;
    await fetchOembedCaption(
      'https://m.facebook.com/story.php?story_fbid=pfbid0uCEtog&id=61556380906367&mibextid=wwXIfr',
      { fetchImpl: mockFetch }
    );
    expect(String(mockFetch.mock.calls[0][0])).toBe('https://www.facebook.com/61556380906367/posts/pfbid0uCEtog/');
    expect((mockFetch.mock.calls[0][1] as RequestInit).headers).toMatchObject({
      'User-Agent': expect.stringContaining('Googlebot'),
    });
  });

  it('normalizes group permalink URLs to the canonical groups /posts/ form before fetching', async () => {
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => fbPostJsonHtml })) as unknown as typeof fetch;
    await fetchOembedCaption(
      'https://m.facebook.com/groups/514659721546955/permalink/1085167177829537/?mibextid=wwXIfr',
      { fetchImpl: mockFetch }
    );
    expect(String(mockFetch.mock.calls[0][0])).toBe('https://www.facebook.com/groups/514659721546955/posts/1085167177829537/');
  });

  it('normalizes permalink.php to the canonical /posts/ form before fetching', async () => {
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => fbPostJsonHtml })) as unknown as typeof fetch;
    await fetchOembedCaption(
      'https://www.facebook.com/permalink.php?story_fbid=123456&id=98765',
      { fetchImpl: mockFetch }
    );
    expect(String(mockFetch.mock.calls[0][0])).toBe('https://www.facebook.com/98765/posts/123456/');
  });

  it('falls back to the truncated description when the FB post page has no message JSON', async () => {
    const html = `<html><head>
      <meta property="og:title" content="Recipes Palace" />
      <meta name="twitter:description" content="Honey Chili Coconut Chicken - a deliciously sweet and spicy dinner idea for weeknights..." />
      </head></html>`;
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => html })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(
      'https://www.facebook.com/61556380906367/posts/pfbid02abc/',
      { fetchImpl: mockFetch }
    );
    expect(result).toContain('Honey Chili Coconut Chicken - a deliciously sweet and spicy dinner idea');
  });
});

describe('extractFacebookPostMessage', () => {
  it('returns the longest decoded message text from embedded JSON', () => {
    const html = `{"message":{"text":"Short page name"}} {"message":{"text":"Long caption\\nwith \\u00bd cup sugar and \\"quoted\\" text"}}`;
    expect(extractFacebookPostMessage(html)).toBe('Long caption\nwith ½ cup sugar and "quoted" text');
  });

  it('returns null when no message JSON is present', () => {
    expect(extractFacebookPostMessage('<html><body>nothing here</body></html>')).toBeNull();
  });

  it('skips malformed escape sequences without throwing', () => {
    const html = `{"message":{"text":"bad \\u00zz escape"}} {"message":{"text":"good caption text"}}`;
    expect(extractFacebookPostMessage(html)).toBe('good caption text');
  });
});

describe('captionExtract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const fakeEnv = {} as Env;
  const baseDeps = {
    getAccessToken: async () => 'fake-token',
    getServiceAccount: async () => ({
      client_email: 'svc@example.com',
      private_key: 'fake-key',
      token_uri: 'https://oauth2.googleapis.com/token',
      project_id: 'proj-123'
    })
  };

  const longCaptionForCache = 'Recipe by chef:\n\nGreat dish.\n\nIngredients:\n- 1 cup flour\n- 2 eggs\n\nInstructions:\n1. Mix\n2. Bake for 20 min';
  const validGeminiFetch = () => vi.fn(async () => ({
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify({
        ingredients: ['1 cup flour', '2 eggs'], steps: ['Mix', 'Bake'],
        mealTypes: [], durationMinutes: null, notes: '', title: 'Great dish'
      }) }] } }]
    })
  })) as unknown as typeof fetch;

  it('uses a cached caption and skips the IG fetch (preserves re-enrich/auto-fill re-run)', async () => {
    const cacheGet = vi.fn(async () => longCaptionForCache);
    const cachePut = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: cacheGet, put: cachePut } } as unknown as Env;
    const fetchOembedCaption = vi.fn(async () => 'SHOULD NOT BE CALLED');
    const deps = { ...baseDeps, fetchOembedCaption, fetchImpl: validGeminiFetch() };

    const result = await captionExtract(env, 'https://www.instagram.com/reel/ABC/', '', deps);

    expect(cacheGet).toHaveBeenCalledWith('caption:https://www.instagram.com/reel/ABC/');
    expect(fetchOembedCaption).not.toHaveBeenCalled();      // IG fetch skipped on cache hit
    expect(cachePut).not.toHaveBeenCalled();                // came from cache, no re-write
    expect(result.ingredients).toEqual(['1 cup flour', '2 eggs']); // Gemini still ran
  });

  it('caches a freshly-fetched usable caption for reuse', async () => {
    const cacheGet = vi.fn(async () => null);
    const cachePut = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: cacheGet, put: cachePut } } as unknown as Env;
    const fetchOembedCaption = vi.fn(async () => longCaptionForCache);
    const deps = { ...baseDeps, fetchOembedCaption, fetchImpl: validGeminiFetch() };

    await captionExtract(env, 'https://www.instagram.com/reel/XYZ/', '', deps);

    expect(fetchOembedCaption).toHaveBeenCalled();
    expect(cachePut).toHaveBeenCalledWith(
      'caption:https://www.instagram.com/reel/XYZ/',
      longCaptionForCache,
      expect.objectContaining({ expirationTtl: expect.any(Number) })
    );
  });

  // A truncated FB caption (trailing "…" from the ~200-char og:description cap)
  // cached before the Googlebot post-recovery shipped must NOT lock out the
  // live fetch for its 7-day TTL — refetch, prefer the longer recovery, and
  // overwrite the stale entry. The cached copy stays as fallback when the
  // refetch loses the dice roll.
  const truncatedFbCaption = 'Recipe by Facebook creator:\n\nCrockpot Korean Gochujang Pot Roast Tacos - melt-in-your-mouth beef slow-cooked in a spicy,...';
  const fullFbCaption = 'Recipe by Facebook creator:\n\nCrockpot Korean Gochujang Pot Roast Tacos\n\nIngredients:\n- 3 lbs chuck roast\n- 1/4 cup gochujang\n\nInstructions:\n1. Sear the beef\n2. Slow-cook 8 hours';

  it('refetches when the cached FB caption is truncated and overwrites the cache with the longer recovery', async () => {
    const cacheGet = vi.fn(async () => truncatedFbCaption);
    const cachePut = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: cacheGet, put: cachePut } } as unknown as Env;
    const fetchOembedCaption = vi.fn(async () => fullFbCaption);
    const deps = { ...baseDeps, fetchOembedCaption, fetchImpl: validGeminiFetch() };

    const result = await captionExtract(env, 'https://m.facebook.com/story.php?story_fbid=pfbid0abc&id=123', '', deps);

    expect(fetchOembedCaption).toHaveBeenCalled();
    expect(cachePut).toHaveBeenCalledWith(
      'caption:https://m.facebook.com/story.php?story_fbid=pfbid0abc&id=123',
      fullFbCaption,
      expect.objectContaining({ expirationTtl: expect.any(Number) })
    );
    expect(result.ingredients.length).toBeGreaterThan(0);
  });

  it('falls back to the cached truncated FB caption when the refetch fails, without re-writing the cache', async () => {
    const cachePut = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: vi.fn(async () => truncatedFbCaption), put: cachePut } } as unknown as Env;
    const fetchOembedCaption = vi.fn(async () => null);
    const deps = { ...baseDeps, fetchOembedCaption, fetchImpl: validGeminiFetch() };

    const result = await captionExtract(env, 'https://m.facebook.com/groups/1/permalink/2/', '', deps);

    expect(fetchOembedCaption).toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
    // Still extracted from the cached truncated caption rather than bailing.
    expect(result.ingredients.length).toBeGreaterThan(0);
  });

  it('does not refetch for a cached non-FB caption even when it ends with an ellipsis', async () => {
    const igCaption = 'Recipe by Instagram creator:\n\nGreat pasta.\n\nIngredients:\n- 1 cup flour\n- 2 eggs\n\nSteps:\n1. Mix well and bake...';
    const fetchOembedCaption = vi.fn(async () => 'SHOULD NOT BE CALLED');
    const env = { AI_PICKS_CACHE: { get: vi.fn(async () => igCaption), put: vi.fn(async () => {}) } } as unknown as Env;
    const deps = { ...baseDeps, fetchOembedCaption, fetchImpl: validGeminiFetch() };

    await captionExtract(env, 'https://www.instagram.com/reel/ABC/', '', deps);

    expect(fetchOembedCaption).not.toHaveBeenCalled();
  });

  it('does not cache a null/too-short caption (lets the next attempt retry IG)', async () => {
    const cachePut = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: vi.fn(async () => null), put: cachePut } } as unknown as Env;
    const deps = { ...baseDeps, fetchOembedCaption: async () => null, fetchImpl: vi.fn() as unknown as typeof fetch };

    const result = await captionExtract(env, 'https://www.instagram.com/reel/NUL/', '', deps);

    expect(cachePut).not.toHaveBeenCalled();
    expect(result.ingredients).toEqual([]);
  });

  it('returns empty result when caption fetch returns null', async () => {
    const deps = {
      ...baseDeps,
      fetchOembedCaption: async () => null,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    };
    const result = await captionExtract(fakeEnv, 'https://example.com/recipe', 'Pasta', deps);
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(deps.fetchImpl).not.toHaveBeenCalled(); // no Gemini call
  });

  it('returns empty result when caption is shorter than 50 chars', async () => {
    const deps = {
      ...baseDeps,
      fetchOembedCaption: async () => 'too short',
      fetchImpl: vi.fn() as unknown as typeof fetch,
    };
    const result = await captionExtract(fakeEnv, 'https://tiktok.com/x', 'Pasta', deps);
    expect(result.ingredients).toEqual([]);
    expect(deps.fetchImpl).not.toHaveBeenCalled();
  });

  it('passes caption to Gemini and returns parsed result', async () => {
    const longCaption = 'Recipe by chef_jane:\n\nBest pasta ever. Ingredients:\n- 1 cup flour\n- 2 eggs\n\nInstructions:\n1. Mix flour and eggs\n2. Knead for 5 min';
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: ['1 cup flour', '2 eggs'],
          steps: ['Mix flour and eggs', 'Knead for 5 min'],
          mealTypes: [],
          durationMinutes: null,
          notes: '',
          title: 'Best pasta ever'
        }) }] } }]
      })
    })) as unknown as typeof fetch;

    const deps = {
      ...baseDeps,
      fetchOembedCaption: async () => longCaption,
      fetchImpl: mockFetch,
    };
    const result = await captionExtract(fakeEnv, 'https://tiktok.com/@chef/video/1', 'Pasta', deps);
    expect(result.ingredients).toEqual(['1 cup flour', '2 eggs']);
    expect(result.steps).toEqual(['Mix flour and eggs', 'Knead for 5 min']);
    expect(result.provenance).toBe('extracted');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // Prompt should explicitly ask for extract-only, not inference
    const parsedBody = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
    const promptText = parsedBody.contents[0].parts[0].text;
    expect(promptText).toContain('Extract ONLY what is explicitly present');
    expect(promptText).toContain(longCaption);
  });

  // When the caption came from the FB og:url slug fallback (a lossy, mangled
  // signal), captionExtract must run the LENIENT extractor so admin re-enrich /
  // web paste recovers partial ingredients — the strict prompt rejects the slug.
  // Signalled by fetchOembedCaption invoking deps.onSlugFallback.
  it('uses the lenient prompt when the caption came from the FB slug fallback', async () => {
    const slugCaption = 'Recipe by Facebook creator:\n\nair fryer pork ribs 1 lb pork ribs riblets15 tbsp oyster sauce ½ tbsp brown sugar';
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: ['1 lb pork ribs', 'oyster sauce'], steps: [],
          mealTypes: [], durationMinutes: null, notes: '', title: 'Air Fryer Pork Ribs'
        }) }] } }]
      })
    })) as unknown as typeof fetch;
    const deps = {
      ...baseDeps,
      // Mimics the real fetchOembedCaption's FB slug-fallback branch.
      fetchOembedCaption: (async (_url: string, d?: { onSlugFallback?: () => void }) => {
        d?.onSlugFallback?.();
        return slugCaption;
      }) as unknown as typeof import('./index').fetchOembedCaption,
      fetchImpl: mockFetch,
    };
    const result = await captionExtract(fakeEnv, 'https://www.facebook.com/reel/123/', 'Ribs', deps);
    expect(result.ingredients.length).toBeGreaterThan(0);
    const parsedBody = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
    const promptText = parsedBody.contents[0].parts[0].text;
    expect(promptText).toContain('valid partial recipe'); // lenient-prompt marker
    expect(promptText).not.toContain('Extract ONLY what is explicitly present');
  });

  it('returns empty result when Gemini returns empty arrays', async () => {
    const longCaption = 'Recipe by chef_jane:\n\nLove this pasta so good yum yum. Tried it last weekend.';
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: [],
          steps: [],
          mealTypes: [],
          durationMinutes: null,
          notes: '',
          title: ''
        }) }] } }]
      })
    })) as unknown as typeof fetch;

    const deps = {
      ...baseDeps,
      fetchOembedCaption: async () => longCaption,
      fetchImpl: mockFetch,
    };
    const result = await captionExtract(fakeEnv, 'https://tiktok.com/x', 'Pasta', deps);
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBeNull();
  });
});

describe('facebookImageVision', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const fakeEnv = {} as Env;
  const baseDeps = {
    getAccessToken: async () => 'fake-token',
    getServiceAccount: async () => ({
      client_email: 'svc@example.com',
      private_key: 'fake-key',
      token_uri: 'https://oauth2.googleapis.com/token',
      project_id: 'proj-123'
    })
  };
  const IMG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]);
  const PAGE_HTML = `<html><head>
    <meta property="og:image" content="https://scontent.fbcdn.net/v/recipe-card.jpg?oh=abc&amp;oe=def" />
  </head></html>`;
  const GEMINI_OK = {
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify({
        ingredients: ['4 boneless chicken breasts', '1 cup mayonnaise', '1/2 cup Parmesan'],
        steps: ['Preheat oven to 375F', 'Mix mayo and Parmesan', 'Bake 45 minutes'],
        mealTypes: ['dinner'], durationMinutes: 50, notes: '', title: 'Melt In Your Mouth Chicken'
      }) }] } }]
    })
  };

  // Routes by URL: page fetch → HTML, fbcdn image → bytes, Gemini → recipe JSON.
  const routedFetch = (opts: { pageHtml?: string; imageType?: string; geminiResp?: any } = {}) =>
    vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) return opts.geminiResp ?? GEMINI_OK;
      if (u.includes('fbcdn.net')) {
        return {
          ok: true,
          headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? (opts.imageType ?? 'image/jpeg') : null) },
          arrayBuffer: async () => IMG_BYTES.buffer,
        };
      }
      return { ok: true, text: async () => opts.pageHtml ?? PAGE_HTML };
    }) as unknown as typeof fetch;

  it('recovers ingredients + steps from the post image via Gemini transcription', async () => {
    const fetchImpl = routedFetch();
    const result = await facebookImageVision(fakeEnv, 'https://m.facebook.com/groups/514/permalink/1055/', 'MIYM Chicken', { ...baseDeps, fetchImpl });
    expect(result.ingredients).toContain('1 cup mayonnaise');
    expect(result.steps).toContain('Preheat oven to 375F');
    expect(result.provenance).toBe('extracted');
  });

  it('normalizes story.php to the canonical /posts/ form for the page fetch (m.facebook story stubs have no og:image)', async () => {
    const fetchImpl = routedFetch();
    await facebookImageVision(fakeEnv, 'https://m.facebook.com/story.php?story_fbid=pfbid0xyz&id=555', '', { ...baseDeps, fetchImpl });
    expect(String((fetchImpl as any).mock.calls[0][0])).toBe('https://www.facebook.com/555/posts/pfbid0xyz/');
  });

  it('sends the image as inlineData base64 with a transcribe-only prompt', async () => {
    const fetchImpl = routedFetch();
    await facebookImageVision(fakeEnv, 'https://m.facebook.com/groups/514/permalink/1055/', '', { ...baseDeps, fetchImpl });
    const geminiCall = (fetchImpl as any).mock.calls.find((c: any[]) => String(c[0]).includes('generativelanguage'));
    expect(geminiCall).toBeTruthy();
    const body = JSON.parse(geminiCall[1].body);
    const parts = body.contents[0].parts;
    const imgPart = parts.find((p: any) => p.inlineData);
    expect(imgPart.inlineData.mimeType).toBe('image/jpeg');
    expect(imgPart.inlineData.data).toBe(btoa(String.fromCharCode(...IMG_BYTES)));
    const textPart = parts.find((p: any) => p.text);
    expect(textPart.text.toLowerCase()).toContain('visib'); // "visible/visibly printed" transcribe-only rule
    expect(textPart.text).toContain('DO NOT invent');
  });

  it('returns empty without a Gemini call when the page has no og:image', async () => {
    const fetchImpl = routedFetch({ pageHtml: '<html><head></head></html>' });
    const result = await facebookImageVision(fakeEnv, 'https://m.facebook.com/groups/514/permalink/1055/', '', { ...baseDeps, fetchImpl });
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBeNull();
    const geminiCalled = (fetchImpl as any).mock.calls.some((c: any[]) => String(c[0]).includes('generativelanguage'));
    expect(geminiCalled).toBe(false);
  });

  it('returns empty when the og:image URL serves a non-image content type', async () => {
    const fetchImpl = routedFetch({ imageType: 'text/html' });
    const result = await facebookImageVision(fakeEnv, 'https://m.facebook.com/groups/514/permalink/1055/', '', { ...baseDeps, fetchImpl });
    expect(result.ingredients).toEqual([]);
    const geminiCalled = (fetchImpl as any).mock.calls.some((c: any[]) => String(c[0]).includes('generativelanguage'));
    expect(geminiCalled).toBe(false);
  });

  it('returns empty without any fetch for non-Facebook URLs', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await facebookImageVision(fakeEnv, 'https://www.tiktok.com/@x/video/1', '', { ...baseDeps, fetchImpl });
    expect(result.ingredients).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns empty when Gemini transcribes no recipe text (photo-only image)', async () => {
    const fetchImpl = routedFetch({ geminiResp: {
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ ingredients: [], steps: [], mealTypes: [], durationMinutes: null, notes: '', title: '' }) }] } }] })
    }});
    const result = await facebookImageVision(fakeEnv, 'https://m.facebook.com/groups/514/permalink/1055/', '', { ...baseDeps, fetchImpl });
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBeNull();
  });
});

describe('youtubeVideo', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const fakeEnv = {} as Env;
  const baseDeps = {
    getAccessToken: async () => 'fake-token',
    getServiceAccount: async () => ({
      client_email: 'svc@example.com',
      private_key: 'fake-key',
      token_uri: 'https://oauth2.googleapis.com/token',
      project_id: 'proj-123'
    })
  };

  it('returns empty without a Gemini call for non-YouTube URLs', async () => {
    const mockFetch = vi.fn() as unknown as typeof fetch;
    const result = await youtubeVideo(fakeEnv, 'https://www.tiktok.com/@x/video/1', 'Pasta', { ...baseDeps, fetchImpl: mockFetch });
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends a multi-part Gemini request with the YouTube URL and returns parsed result', async () => {
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: ['pasta', 'olive oil'],
          steps: ['Boil water', 'Cook pasta'],
          mealTypes: ['dinner'],
          durationMinutes: 15,
          notes: '',
          title: 'Video pasta'
        }) }] } }]
      })
    })) as unknown as typeof fetch;

    const result = await youtubeVideo(
      fakeEnv,
      'https://www.youtube.com/watch?v=abc123',
      'Pasta',
      { ...baseDeps, fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual(['pasta', 'olive oil']);
    expect(result.steps).toEqual(['Boil water', 'Cook pasta']);
    expect(result.provenance).toBe('extracted');

    const parsedBody = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
    expect(parsedBody.contents[0].parts).toHaveLength(2);
    expect(parsedBody.contents[0].parts[0]).toEqual({
      fileData: { fileUri: 'https://www.youtube.com/watch?v=abc123', mimeType: 'video/*' }
    });
  });

  it('accepts youtu.be, youtube.com/shorts, and m.youtube.com hosts', async () => {
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: ['x'], steps: ['y'], mealTypes: [], durationMinutes: null, notes: '', title: ''
        }) }] } }]
      })
    })) as unknown as typeof fetch;

    for (const url of [
      'https://youtu.be/abc',
      'https://www.youtube.com/shorts/xyz',
      'https://m.youtube.com/watch?v=mno',
    ]) {
      const result = await youtubeVideo(fakeEnv, url, '', { ...baseDeps, fetchImpl: mockFetch });
      expect(result.ingredients).toEqual(['x']);
    }
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('returns empty when Gemini throws', async () => {
    const mockFetch = vi.fn(async () => { throw new Error('network fail'); }) as unknown as typeof fetch;
    const result = await youtubeVideo(
      fakeEnv,
      'https://www.youtube.com/watch?v=abc',
      '',
      { ...baseDeps, fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
  });

  it('returns empty when the Gemini call exceeds the timeout', async () => {
    // Resolve fetch after 100ms, but give the strategy only a 10ms timeout.
    const mockFetch = vi.fn(
      async () => new Promise((r) => setTimeout(() => r({
        ok: true,
        json: async () => ({ candidates: [{ content: { parts: [{ text: '{}' }] } }] })
      }), 100))
    ) as unknown as typeof fetch;

    const result = await youtubeVideo(
      fakeEnv,
      'https://www.youtube.com/watch?v=abc',
      '',
      { ...baseDeps, fetchImpl: mockFetch, timeoutMs: 10 }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
  });
});

describe('textInference', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const fakeEnv = {} as Env;
  const baseDeps = {
    getAccessToken: async () => 'fake-token',
    getServiceAccount: async () => ({
      client_email: 'svc@example.com',
      private_key: 'fake-key',
      token_uri: 'https://oauth2.googleapis.com/token',
      project_id: 'proj-123'
    })
  };

  it('threads env.JINA_API_KEY into fetchRawRecipeText', async () => {
    const seenOpts: any[] = [];
    const deps = {
      ...baseDeps,
      fetchRawRecipeText: (async (_u: string, opts?: any) => { seenOpts.push(opts); return null; }) as any,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    };
    await textInference({ JINA_API_KEY: 'jina_k1' } as Env, 'https://example.com/x', 'T', deps);
    expect(seenOpts[0]?.jinaApiKey).toBe('jina_k1');
  });

  it('returns empty (no Gemini call) when raw text is null, regardless of title', async () => {
    const deps = {
      ...baseDeps,
      fetchRawRecipeText: async () => null,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    };
    const result = await textInference(fakeEnv, 'https://example.com/x', 'Cucumber sandwiches', deps);
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBeNull();
    expect(deps.fetchImpl).not.toHaveBeenCalled();
  });

  it('calls Gemini with extract-only prompt first and returns result when extract succeeds', async () => {
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: ['verbatim 1'], steps: ['verbatim step'], mealTypes: [], durationMinutes: null, notes: '', title: ''
        }) }] } }]
      })
    })) as unknown as typeof fetch;

    const result = await textInference(
      fakeEnv,
      'https://example.com/recipe',
      'Pasta',
      { ...baseDeps, fetchRawRecipeText: async () => 'Ingredients:\n- 1 cup flour\n\nInstructions:\n1. Mix.'.padEnd(600, ' '), fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual(['verbatim 1']);

    // Only one Gemini call (extract pass won).
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const parsedBody = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
    const promptText = parsedBody.contents[0].parts[0].text;
    expect(promptText).toContain('Extract ONLY what is explicitly present');
  });

  it('returns empty + null provenance when extract finds no recipe (no inference fallback)', async () => {
    // Inference-mode pass-2 was removed. When the extract-only call returns
    // empty arrays from a long unstructured page, we return empty rather
    // than fabricating ingredients via a permissive prompt.
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: [], steps: [], mealTypes: [], durationMinutes: null, notes: '', title: ''
        }) }] } }]
      })
    })) as unknown as typeof fetch;

    const result = await textInference(
      fakeEnv,
      'https://example.com/recipe',
      'Pasta',
      { ...baseDeps, fetchRawRecipeText: async () => 'A long food blog post that rambles about family memories without ever laying out an explicit ingredient list or numbered steps.'.padEnd(600, ' '), fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBeNull();

    // Single Gemini call — no inference fallback.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body.contents[0].parts[0].text).toContain('Extract ONLY what is explicitly present');
  });

  it('short-circuits without calling Gemini when raw text is an HTTP 429 error page', async () => {
    const mockFetch = vi.fn() as unknown as typeof fetch;
    // Pad to > 500 chars so we test the error-page regex gate, not the length gate.
    const errorText = ('Title: www.instagram.com\n\nURL Source: https://www.instagram.com/reel/xyz/\n\nWarning: Target URL returned error 429: Too Many Requests\n\nMarkdown Content:\n## This page isn\u2019t working\n\nHTTP ERROR 429').padEnd(600, ' ');
    const result = await textInference(
      fakeEnv,
      'https://www.instagram.com/reel/xyz/',
      'Pasta',
      { ...baseDeps, fetchRawRecipeText: async () => errorText, fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('skips Gemini when rawText is under 500 chars and not error-page-shaped', async () => {
    const mockFetch = vi.fn() as unknown as typeof fetch;
    const result = await textInference(
      fakeEnv,
      'https://example.com/x',
      'Pasta',
      { ...baseDeps, fetchRawRecipeText: async () => 'short body text', fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('tags pass-1 success as provenance=extracted', async () => {
    const longText = 'Ingredients:\n- 1 cup flour\n- 2 eggs\n\nInstructions:\n1. Mix flour and eggs.\n'.padEnd(600, ' ');
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({
          ingredients: ['1 cup flour', '2 eggs'], steps: ['Mix flour and eggs.'], mealTypes: [], durationMinutes: null, notes: '', title: ''
        }) }] } }]
      })
    })) as unknown as typeof fetch;

    const result = await textInference(
      fakeEnv,
      'https://example.com/recipe',
      'Pasta',
      { ...baseDeps, fetchRawRecipeText: async () => longText, fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual(['1 cup flour', '2 eggs']);
    expect(result.provenance).toBe('extracted');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('returns null provenance when extract returns empty (single Gemini call)', async () => {
    const longText = 'Very generic food blog text with no actual recipe data anywhere.'.padEnd(600, ' ');
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ ingredients: [], steps: [], mealTypes: [], durationMinutes: null, notes: '', title: '' }) }] } }]
      })
    })) as unknown as typeof fetch;

    const result = await textInference(
      fakeEnv,
      'https://example.com/x',
      'Pasta',
      { ...baseDeps, fetchRawRecipeText: async () => longText, fetchImpl: mockFetch }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBeNull();
    // Inference-mode pass-2 removed → only one Gemini call.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('runEnrichmentChain', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const EMPTY_EXPECTED = {
    title: '', imageUrl: '', mealTypes: [], ingredients: [], steps: [], durationMinutes: null, notes: ''
  };

  it('returns caption-extract result and skips subsequent strategies when caption yields ingredients', async () => {
    const captionStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['flour'], steps: ['mix'] }));
    const videoStrat = vi.fn(async () => EMPTY_EXPECTED);
    const textStrat = vi.fn(async () => EMPTY_EXPECTED);
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://tiktok.com/x',
      'Pasta',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: captionStrat, youtubeVideo: videoStrat, textInference: textStrat }
    );
    expect(result.ingredients).toEqual(['flour']);
    expect(winningStrategy).toBe('caption-extract');
    expect(videoStrat).not.toHaveBeenCalled();
    expect(textStrat).not.toHaveBeenCalled();
  });

  it('falls through caption → video → text when each returns empty', async () => {
    const captionStrat = vi.fn(async () => EMPTY_EXPECTED);
    const videoStrat = vi.fn(async () => EMPTY_EXPECTED);
    const textStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['inferred'], steps: ['step'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://example.com/x',
      'Recipe',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: captionStrat, youtubeVideo: videoStrat, textInference: textStrat }
    );
    expect(result.ingredients).toEqual(['inferred']);
    expect(winningStrategy).toBe('text-inference');
    expect(captionStrat).toHaveBeenCalledTimes(1);
    expect(videoStrat).toHaveBeenCalledTimes(1);
    expect(textStrat).toHaveBeenCalledTimes(1);
  });

  it('returns winningStrategy=null when all three strategies return empty', async () => {
    const empty = async () => EMPTY_EXPECTED;
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://example.com/x',
      '',
      { structuredHtml: empty, captionExtract: empty, youtubeVideo: empty, textInference: empty }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBeNull();
    expect(winningStrategy).toBeNull();
  });

  it('promotes a title-only caption-extract result when no strategy yields ingredients', async () => {
    // Caption-extract pulled a dish name out of an unstructured paragraph
    // (no Ingredients / Method headers in the caption). The orchestrator
    // should keep that title with provenance:'title-only' rather than
    // discarding the whole row — the UI uses this signal to render a
    // "Tap to add ingredients manually" affordance.
    const captionStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, title: 'Banana Bread French Toast Bake' }));
    const videoStrat = vi.fn(async () => EMPTY_EXPECTED);
    const textStrat = vi.fn(async () => EMPTY_EXPECTED);
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://www.instagram.com/reel/abc/',
      'placeholder-title-from-og',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: captionStrat, youtubeVideo: videoStrat, textInference: textStrat }
    );
    expect(result.title).toBe('Banana Bread French Toast Bake');
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBe('title-only');
    expect(winningStrategy).toBeNull();
  });

  // FB no longer short-circuits before captionExtract: the worker now recovers
  // the full reel recipe server-side (og:title + /reel/ normalization + slug),
  // so captionExtract MUST run. textInference stays skipped for FB — it would
  // only see the truncated og:description preview and fabricate.
  it('FB runs captionExtract and wins when it recovers content', async () => {
    const captionStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['1 lb pork ribs'], steps: ['marinate'], provenance: 'extracted' as const }));
    const neverRun = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['should-not-appear'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://www.facebook.com/reel/123',
      'Pork Ribs',
      { structuredHtml: neverRun, captionExtract: captionStrat, youtubeVideo: neverRun, textInference: neverRun, imageVision: neverRun }
    );
    expect(result.ingredients).toEqual(['1 lb pork ribs']);
    expect(winningStrategy).toBe('caption-extract');
    expect(captionStrat).toHaveBeenCalledTimes(1);
    expect(neverRun).not.toHaveBeenCalled();
  });

  // Tier 2: when the caption path recovers nothing, the post image often holds
  // the recipe as printed text — imageVision (og:image → Gemini transcription)
  // must run next and win when it extracts content.
  it('FB falls through to imageVision when captionExtract is empty', async () => {
    const captionStrat = vi.fn(async () => EMPTY_EXPECTED);
    const visionStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['4 chicken breasts', '1 cup mayonnaise'], steps: ['bake at 375'], provenance: 'extracted' as const }));
    const neverRun = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['nope'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://m.facebook.com/groups/514/permalink/1055/',
      'MIYM Chicken',
      { structuredHtml: neverRun, captionExtract: captionStrat, youtubeVideo: neverRun, textInference: neverRun, imageVision: visionStrat }
    );
    expect(result.ingredients).toContain('1 cup mayonnaise');
    expect(result.steps).toEqual(['bake at 375']);
    expect(winningStrategy).toBe('image-vision');
    expect(visionStrat).toHaveBeenCalledTimes(1);
    expect(neverRun).not.toHaveBeenCalled(); // textInference must never run for FB
  });

  it('FB with caption and vision both empty stays title-only, never textInference', async () => {
    const textStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['fabricated'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://www.facebook.com/reel/123',
      'Triple Chocolate Banana Bread',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: async () => EMPTY_EXPECTED, youtubeVideo: async () => EMPTY_EXPECTED, textInference: textStrat, imageVision: async () => EMPTY_EXPECTED }
    );
    expect(result.title).toBe('Triple Chocolate Banana Bread');
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBe('title-only');
    expect(winningStrategy).toBeNull();
    expect(textStrat).not.toHaveBeenCalled();
  });

  it('fb.watch link with no title and nothing recovered ends empty (null provenance)', async () => {
    const textStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['x'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://fb.watch/abc123/',
      '',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: async () => EMPTY_EXPECTED, youtubeVideo: async () => EMPTY_EXPECTED, textInference: textStrat }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBeNull();
    expect(winningStrategy).toBeNull();
    expect(textStrat).not.toHaveBeenCalled();
  });

  // A TRUNCATED device caption (FB cuts og:description at ~200 chars, ending
  // with "…"/"...") extracts a few leading ingredients — that partial result
  // must NOT end the chain: captionExtract (full og:title recovery) and vision
  // must still get a turn, and the RICHER result wins.
  it('FB truncated provided caption falls through and loses to a richer og:title recovery', async () => {
    const partialProvided = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['2 zucchinis', '1 eggplant', '2 tomatoes'], steps: [], provenance: 'extracted' as const }));
    const fullExtract = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['2 zucchinis', '1 eggplant', '2 tomatoes', '1 onion', 'olive oil', 'thyme'], steps: ['Slice everything', 'Layer in dish', 'Bake 45 min'], provenance: 'extracted' as const }));
    const visionStrat = vi.fn(async () => EMPTY_EXPECTED);
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://m.facebook.com/groups/g/permalink/1/', 'Ratatouille',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: fullExtract, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, captionProvided: partialProvided, imageVision: visionStrat },
      'Baked Ratatouille. Ingredients: 2 zucchinis, 1 eggplant, 2 tomatoes, 1...'
    );
    expect(winningStrategy).toBe('caption-extract');
    expect(result.steps).toEqual(['Slice everything', 'Layer in dish', 'Bake 45 min']);
    expect(visionStrat).not.toHaveBeenCalled(); // extract had steps — no vision needed
  });

  it('FB truncated provided caption + empty extract: vision runs and a richer transcription wins', async () => {
    const partialProvided = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['2 chicken breasts', 'paprika'], steps: [], provenance: 'extracted' as const }));
    const visionStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['2 chicken breasts', 'paprika', 'cumin', 'garlic', 'yogurt', 'lemon'], steps: ['Marinate chicken', 'Grill', 'Mix sauce'], provenance: 'extracted' as const }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://m.facebook.com/groups/g/permalink/2/', 'Shawarma',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: async () => EMPTY_EXPECTED, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, captionProvided: partialProvided, imageVision: visionStrat },
      'Chicken Shawarma with Creamy Garlic Sauce. Ingredients: 2 chicken breasts, paprika…'
    );
    expect(winningStrategy).toBe('image-vision');
    expect(result.steps).toContain('Marinate chicken');
  });

  it('FB truncated provided caption is kept when extract and vision add nothing', async () => {
    const partialProvided = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['3 eggs', 'butter'], steps: [], provenance: 'extracted' as const }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://m.facebook.com/groups/g/permalink/3/', 'Omelette',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: async () => EMPTY_EXPECTED, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, captionProvided: partialProvided, imageVision: async () => EMPTY_EXPECTED },
      'Fluffy omelette. Ingredients: 3 eggs, butter, and...'
    );
    expect(winningStrategy).toBe('caption-provided');
    expect(result.ingredients).toEqual(['3 eggs', 'butter']);
  });

  it('FB ingredient-only captionExtract result triggers vision, richer transcription wins', async () => {
    const ingredientOnly = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['celery', 'dates'], steps: [], provenance: 'extracted' as const }));
    const visionStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['celery', 'dates', 'walnuts', 'lemon', 'parmesan'], steps: ['Chop', 'Toss with dressing'], provenance: 'extracted' as const }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.facebook.com/reel/999', '',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: ingredientOnly, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, imageVision: visionStrat }
    );
    expect(winningStrategy).toBe('image-vision');
    expect(result.steps).toEqual(['Chop', 'Toss with dressing']);
  });

  it('FB ingredient-only captionExtract result survives an empty vision pass', async () => {
    const ingredientOnly = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['celery', 'dates', 'walnuts'], steps: [], provenance: 'extracted' as const }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.facebook.com/reel/999', '',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: ingredientOnly, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, imageVision: async () => EMPTY_EXPECTED }
    );
    expect(winningStrategy).toBe('caption-extract');
    expect(result.ingredients).toEqual(['celery', 'dates', 'walnuts']);
  });

  // imageVision is FB-scoped: the normal (non-FB) chain must never invoke it.
  it('non-FB chain never calls imageVision', async () => {
    const visionStrat = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['nope'] }));
    const { winningStrategy } = await runEnrichmentChain(
      {} as Env,
      'https://www.tiktok.com/@x/video/1',
      'Pasta',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: async () => EMPTY_EXPECTED, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => ({ ...EMPTY_EXPECTED, ingredients: ['inferred'], steps: ['s'] }), imageVision: visionStrat }
    );
    expect(winningStrategy).toBe('text-inference');
    expect(visionStrat).not.toHaveBeenCalled();
  });

  it('FB with a provided caption runs captionProvided and marks extracted', async () => {
    const captionProvided = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['1 cup flour'], steps: ['mix'], provenance: 'extracted' as const }));
    const contentful = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['should-not-run'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.facebook.com/reel/123', 'Cake',
      { structuredHtml: contentful, captionExtract: contentful, youtubeVideo: contentful, textInference: contentful, captionProvided },
      'Cake. Ingredients: 1 cup flour. Steps: mix.'
    );
    expect(result.ingredients).toEqual(['1 cup flour']);
    expect(result.provenance).toBe('extracted');
    expect(winningStrategy).toBe('caption-provided');
    expect(captionProvided).toHaveBeenCalledTimes(1);
    expect(contentful).not.toHaveBeenCalled();
  });
  it('FB with no provided caption stays title-only', async () => {
    const captionProvided = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['x'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.facebook.com/reel/123', 'Banana Bread',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: async () => EMPTY_EXPECTED, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, captionProvided }
    );
    expect(result.title).toBe('Banana Bread');
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBe('title-only');
    expect(winningStrategy).toBeNull();
    expect(captionProvided).not.toHaveBeenCalled();
  });

  it('caches the FB caption (>=50 chars) before extraction, even when extraction is empty', async () => {
    const put = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { put } } as unknown as Env;
    const captionProvided = vi.fn(async () => EMPTY_EXPECTED); // extraction yields nothing
    const cap = 'Semolina Cake. Ingredients: 1 cup semolina, 4 tbsp milk powder, 1/2 cup sugar powder.';
    await runEnrichmentChain(
      env, 'https://www.facebook.com/reel/123', 'T',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract: async () => EMPTY_EXPECTED, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, captionProvided },
      cap,
    );
    expect(put).toHaveBeenCalledWith('caption:https://www.facebook.com/reel/123', cap, expect.objectContaining({ expirationTtl: expect.any(Number) }));
  });

  it('Instagram with a provided caption runs captionProvided and skips the fetch strategies', async () => {
    // IG often serves a stripped, caption-less page to the worker's datacenter
    // IPs, so an admin paste (or on-device fetch) is the only way to recover it.
    // The provided caption must win before captionExtract re-fetches nothing.
    const captionProvided = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['2 cups rice'], steps: ['cook'], provenance: 'extracted' as const }));
    const contentful = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['should-not-run'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.instagram.com/reel/DYM3raDBjY2/', 'Garlic Rice',
      { structuredHtml: contentful, captionExtract: contentful, youtubeVideo: contentful, textInference: contentful, captionProvided },
      'Garlic Rice. Ingredients: 2 cups rice. Steps: cook.'
    );
    expect(result.ingredients).toEqual(['2 cups rice']);
    expect(result.provenance).toBe('extracted');
    expect(winningStrategy).toBe('caption-provided');
    expect(captionProvided).toHaveBeenCalledTimes(1);
    expect(contentful).not.toHaveBeenCalled();
  });

  it('Instagram with a provided caption that extracts nothing falls through to the normal chain', async () => {
    // An empty captionProvided result must not short-circuit IG (unlike FB) —
    // the regular fetch chain still runs as the fallback.
    const captionProvided = vi.fn(async () => EMPTY_EXPECTED);
    const captionExtract = vi.fn(async () => ({ ...EMPTY_EXPECTED, ingredients: ['fetched'], steps: ['mix'] }));
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.instagram.com/reel/abc/', 'Recipe',
      { structuredHtml: async () => EMPTY_EXPECTED, captionExtract, youtubeVideo: async () => EMPTY_EXPECTED, textInference: async () => EMPTY_EXPECTED, captionProvided },
      'a short caption with no recipe in it that gemini cannot extract anything from'
    );
    expect(result.ingredients).toEqual(['fetched']);
    expect(winningStrategy).toBe('caption-extract');
    expect(captionProvided).toHaveBeenCalledTimes(1);
    expect(captionExtract).toHaveBeenCalledTimes(1);
  });
});

describe('geminiExtractFromCaption lenient mode', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const sa = {
    getAccessToken: async () => 'fake-token',
    getServiceAccount: async () => ({
      client_email: 'svc@example.com', private_key: 'fake-key',
      token_uri: 'https://oauth2.googleapis.com/token', project_id: 'proj-123',
    }),
  };
  const env = {} as Env;
  // The exact failing case: a bare checkbox ingredient list, no quantities, no steps.
  const captionIngredientsOnly = '▢ coconut sugar\n▢ browned butter\n▢ dark cocoa powder\n▢ vanilla extract\n▢ eggs';

  // Gemini mock: records the prompt it was sent so we can assert which variant
  // ran, and echoes back an ingredients-only extraction.
  const makeFetch = (sent: { body: string }) => vi.fn(async (_url: unknown, init: any) => {
    sent.body = String(init?.body ?? '');
    return {
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        ingredients: ['coconut sugar', 'browned butter', 'dark cocoa powder', 'vanilla extract', 'eggs'],
        steps: [], mealTypes: [], cuisines: [], durationMinutes: null, notes: '', title: '',
      }) }] } }] }),
    };
  }) as unknown as typeof fetch;

  it('lenient: uses the partial-recipe prompt and keeps ingredients with no steps', async () => {
    const sent = { body: '' };
    const result = await geminiExtractFromCaption(env, captionIngredientsOnly, { ...sa, fetchImpl: makeFetch(sent), lenient: true });
    expect(sent.body).toContain('valid partial recipe');
    expect(result.ingredients.length).toBeGreaterThan(0);
    expect(result.steps).toEqual([]);
    expect(result.provenance).toBe('extracted');
  });

  it('strict (default): uses the prompt that rejects partial recipes', async () => {
    const sent = { body: '' };
    await geminiExtractFromCaption(env, captionIngredientsOnly, { ...sa, fetchImpl: makeFetch(sent) });
    expect(sent.body).toContain('Do not extract partial recipes');
    expect(sent.body).not.toContain('valid partial recipe');
  });
});

describe('isFood classification', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const sa = {
    getAccessToken: async () => 'fake-token',
    getServiceAccount: async () => ({
      client_email: 'svc@example.com', private_key: 'fake-key',
      token_uri: 'https://oauth2.googleapis.com/token', project_id: 'proj-123',
    }),
  };
  const env = {} as Env;
  const emptyPayload = { ingredients: [], steps: [], mealTypes: [], cuisines: [], durationMinutes: null, notes: '', title: '' };

  const makeFetch = (sent: { body: string }, payload: Record<string, unknown>) => vi.fn(async (_url: unknown, init: any) => {
    sent.body = String(init?.body ?? '');
    return {
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }),
    };
  }) as unknown as typeof fetch;

  it('asks Gemini for an isFood verdict in both caption prompt variants', async () => {
    const sentStrict = { body: '' };
    await geminiExtractFromCaption(env, 'some caption', { ...sa, fetchImpl: makeFetch(sentStrict, emptyPayload) });
    expect(sentStrict.body).toContain('isFood');

    const sentLenient = { body: '' };
    await geminiExtractFromCaption(env, 'some caption', { ...sa, fetchImpl: makeFetch(sentLenient, emptyPayload), lenient: true });
    expect(sentLenient.body).toContain('isFood');
  });

  it('carries isFood=false through to the result for non-food content', async () => {
    const sent = { body: '' };
    const result = await geminiExtractFromCaption(env, '10k training plan: run 5 miles every morning', {
      ...sa, fetchImpl: makeFetch(sent, { ...emptyPayload, isFood: false }),
    });
    expect(result.isFood).toBe(false);
  });

  it('defaults isFood to null when Gemini omits the field', async () => {
    const sent = { body: '' };
    const result = await geminiExtractFromCaption(env, 'a caption', {
      ...sa, fetchImpl: makeFetch(sent, emptyPayload),
    });
    expect(result.isFood).toBeNull();
  });
});

const EMPTY_RESULT = {
  title: '', imageUrl: '', mealTypes: [], cuisines: [], ingredients: [], steps: [],
  durationMinutes: null, notes: '', provenance: null as any,
};

describe('judgeTitleIsFood', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const env = { GEMINI_API_KEY: 'k' } as unknown as Env;
  const geminiReturning = (payload: unknown) => vi.fn(async () => ({
    ok: true,
    json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }),
  })) as unknown as typeof fetch;

  it('returns false for a clearly non-food title', async () => {
    const result = await judgeTitleIsFood(env, 'Not legal advice, and just for fun. Family dynamics, as you can guess, can be complicated.', { fetchImpl: geminiReturning({ isFood: false }) });
    expect(result).toBe(false);
  });

  it('returns true for a food title', async () => {
    const result = await judgeTitleIsFood(env, 'Garlic butter shrimp pasta', { fetchImpl: geminiReturning({ isFood: true }) });
    expect(result).toBe(true);
  });

  it('fails open to null when Gemini errors — never hides a recipe on an outage', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('gemini down'); }) as unknown as typeof fetch;
    const result = await judgeTitleIsFood(env, 'Some real recipe title', { fetchImpl });
    expect(result).toBeNull();
  });

  it('skips placeholder titles without calling Gemini (they carry no signal)', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('must not call gemini'); }) as unknown as typeof fetch;
    for (const junk of ['', 'Facebook Reel', 'Instagram', 'www.instagram.com', 'Redirecting...']) {
      expect(await judgeTitleIsFood(env, junk, { fetchImpl })).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns null when Gemini is not configured', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    expect(await judgeTitleIsFood({} as Env, 'Garlic butter shrimp pasta', { fetchImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('enrichAfterSave', () => {
  it('judges the title when the chain comes back empty with no verdict, and stores it', async () => {
    // The real-world leak: Instagram serves the worker a login wall, so no
    // strategy ever reaches Gemini and is_food stayed null (= shown on the
    // discover shelf). The title is the one signal we always have.
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
          first: async () => null,
        }),
      }),
    };
    const env = { DB: dbMock as unknown as D1Database, GEMINI_API_KEY: 'x' } as unknown as Env;
    const fakeChain = async () => ({
      result: { ...EMPTY_RESULT, isFood: null },
      winningStrategy: null,
    });
    const judged: string[] = [];
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://www.instagram.com/reel/DcMEGpWMwGe/', 'Not legal advice, and just for fun. Family dynamics.', {
      runEnrichmentChain: fakeChain as any,
      judgeTitleIsFood: (async (_e: any, t: string) => { judged.push(t); return false; }) as any,
    });
    expect(judged).toEqual(['Not legal advice, and just for fun. Family dynamics.']);
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update!.binds).toContain(0);
  });

  it('does NOT judge the title when the chain already returned a verdict', async () => {
    const dbMock = {
      prepare: () => ({ bind: () => ({ run: async () => ({ success: true }), first: async () => null }) }),
    };
    const env = { DB: dbMock as unknown as D1Database, GEMINI_API_KEY: 'x' } as unknown as Env;
    const fakeChain = async () => ({
      result: { ...EMPTY_RESULT, isFood: true },
      winningStrategy: null,
    });
    const judge = vi.fn();
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://e.com/x', 'Real Recipe', {
      runEnrichmentChain: fakeChain as any,
      judgeTitleIsFood: judge as any,
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it('binds provenance in the UPDATE when the chain returns a non-empty result', async () => {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
          // first() supports updateCollectionMeta's SELECT — return null so
          // it takes the INSERT path with a fresh version=1.
          first: async () => null,
        }),
      }),
    };
    const env = { DB: dbMock as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'x' } as unknown as Env;
    const fakeChain = async () => ({
      result: {
        title: 'X', imageUrl: '', mealTypes: [], ingredients: ['a'], steps: ['b'],
        durationMinutes: null, notes: '', provenance: 'inferred' as const,
      },
      winningStrategy: 'text-inference' as const,
    });
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://e.com/x', 'T', { runEnrichmentChain: fakeChain as any });
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('inferred');
  });

  it('heals a bare FB recipe from the cached caption and replaces a broken title', async () => {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
          first: async () => null,
        }),
      }),
    };
    const get = vi.fn(async () => 'Semolina Cake caption with a full recipe and ingredients listed.');
    const env = { DB: dbMock as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'x', AI_PICKS_CACHE: { get } } as unknown as Env;
    let seenCaption: string | undefined;
    const fakeChain = async (_e: any, _u: string, _t: string, _s: any, providedCaption?: string) => {
      seenCaption = providedCaption;
      return {
        result: { title: 'Semolina Cake', imageUrl: '', mealTypes: [], ingredients: ['a'], steps: ['b'], durationMinutes: null, notes: '', provenance: 'extracted' as const },
        winningStrategy: 'caption-provided' as const,
      };
    };
    // 'Facebook Reel' is a broken title → replaced with the extracted dish name.
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://www.facebook.com/reel/123', 'Facebook Reel', { runEnrichmentChain: fakeChain as any });
    expect(get).toHaveBeenCalled();
    expect(seenCaption).toBe('Semolina Cake caption with a full recipe and ingredients listed.');
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('Semolina Cake');
  });

  it('writes a bookkeeping-only UPDATE with provenance="title-only" when the chain returns fully empty', async () => {
    // Even when the orchestrator returns no title from any strategy
    // (e.g., Instagram stripped login wall + r.jina.ai also failed),
    // we stamp provenance:'title-only' on the row so the UI knows
    // enrichment was attempted and won't surface Auto-fill or the
    // misleading "rate-limited, try again" snackbar.
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
          // first() supports updateCollectionMeta's SELECT — return null so
          // it takes the INSERT path with a fresh version=1.
          first: async () => null,
        }),
      }),
    };
    const env = { DB: dbMock as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'x' } as unknown as Env;
    const fakeChain = async () => ({
      result: {
        title: '', imageUrl: '', mealTypes: [], ingredients: [], steps: [],
        durationMinutes: null, notes: '', provenance: null,
      },
      winningStrategy: null,
    });
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://e.com/x', 'T', { runEnrichmentChain: fakeChain as any });
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('title-only');
    // Bookkeeping-only — content fields must NOT be in the SET clause.
    expect(update!.sql).not.toMatch(/ingredients\s*=/i);
    expect(update!.sql).not.toMatch(/meal_types\s*=/i);
    // is_food rides along under COALESCE (null verdict here → existing value kept).
    expect(update!.sql).toMatch(/SET\s+provenance\s*=\s*\?,\s*is_food\s*=\s*COALESCE\(\?,\s*is_food\),\s*updated_at\s*=\s*\?/i);
    expect(update!.binds).toContain(null);
  });

  it('stamps is_food = 0 in the bookkeeping UPDATE when the chain judges non-food', async () => {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
          first: async () => null,
        }),
      }),
    };
    const env = { DB: dbMock as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'x' } as unknown as Env;
    const fakeChain = async () => ({
      result: {
        title: '', imageUrl: '', mealTypes: [], ingredients: [], steps: [],
        durationMinutes: null, notes: '', provenance: null, isFood: false,
      },
      winningStrategy: null,
    });
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://www.instagram.com/reel/hike/', 'Best hikes near Seattle', { runEnrichmentChain: fakeChain as any });
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.sql).toMatch(/is_food\s*=\s*COALESCE\(\?,\s*is_food\)/i);
    expect(update!.binds).toContain(0);
  });

  it('stamps is_food = 1 on a full extraction the chain judged as food', async () => {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
          first: async () => null,
        }),
      }),
    };
    const env = { DB: dbMock as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'x' } as unknown as Env;
    const fakeChain = async () => ({
      result: {
        title: 'X', imageUrl: '', mealTypes: [], ingredients: ['a'], steps: ['b'],
        durationMinutes: null, notes: '', provenance: 'extracted' as const, isFood: true,
      },
      winningStrategy: 'caption-extract' as const,
    });
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://e.com/x', 'T', { runEnrichmentChain: fakeChain as any });
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.sql).toMatch(/is_food\s*=\s*COALESCE\(\?,\s*is_food\)/i);
    expect(update!.binds).toContain(1);
  });

  it('writes a bookkeeping-only UPDATE for title-only — preserves user-supplied meal_types / cuisines / duration_minutes / notes', async () => {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const dbMock = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
          // first() supports updateCollectionMeta's SELECT — return null so
          // it takes the INSERT path with a fresh version=1.
          first: async () => null,
        }),
      }),
    };
    const env = { DB: dbMock as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'x' } as unknown as Env;
    const fakeChain = async () => ({
      result: {
        title: 'Banana Bread French Toast Bake', imageUrl: '', mealTypes: [], cuisines: [],
        ingredients: [], steps: [], durationMinutes: null, notes: '',
        provenance: 'title-only' as const,
      },
      winningStrategy: null,
    });
    await enrichAfterSave(env, 'user-1', 'recipe-1', 'https://www.instagram.com/reel/abc/', 'T', { runEnrichmentChain: fakeChain as any });
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('title-only');
    // Title-only must update ONLY provenance + updated_at. If we wrote
    // ingredients / steps / meal_types / cuisines / duration_minutes /
    // notes, we'd clobber values the user (or /recipes/parse) set on the
    // initial save.
    expect(update!.sql).not.toMatch(/SET\s+title\s*=/i);
    expect(update!.sql).not.toMatch(/meal_types\s*=/i);
    expect(update!.sql).not.toMatch(/cuisines\s*=/i);
    expect(update!.sql).not.toMatch(/duration_minutes\s*=/i);
    expect(update!.sql).not.toMatch(/ingredients\s*=/i);
    expect(update!.sql).not.toMatch(/steps\s*=/i);
    expect(update!.sql).not.toMatch(/notes\s*=/i);
    expect(update!.sql).toMatch(/SET\s+provenance\s*=\s*\?,\s*is_food\s*=\s*COALESCE\(\?,\s*is_food\),\s*updated_at\s*=\s*\?/i);
  });
});

describe('EnrichmentResult shape', () => {
  it('EMPTY_ENRICHMENT carries provenance: null', async () => {
    // Every strategy returns EMPTY_ENRICHMENT on empty paths; provenance must default to null
    // so the orchestrator + enrichAfterSave can rely on it.
    const emptyFromStrategy = await captionExtract(
      {} as Env,
      'https://example.com/not-social',
      '',
      { fetchOembedCaption: async () => null, fetchImpl: vi.fn() as any, getAccessToken: async () => 'x', getServiceAccount: async () => ({ client_email: '', private_key: '', token_uri: '', project_id: '' }) }
    );
    expect(emptyFromStrategy).toMatchObject({ ingredients: [], steps: [], provenance: null });
  });
});

describe('handleEnrichRecipe response', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('includes provenance in the enriched payload', async () => {
    const longText = 'Ingredients:\n- 1 cup flour\n\nInstructions:\n1. Mix.'.padEnd(600, ' ');

    // Stub crypto so fake service-account keys don't fail the import/sign path.
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
    vi.spyOn(crypto.subtle, 'sign').mockResolvedValue(new ArrayBuffer(32));

    const FAKE_SA_B64 = btoa(JSON.stringify({
      client_email: 'svc@test.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----',
      token_uri: 'https://oauth2.googleapis.com/token',
      project_id: 'test-proj',
    }));

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('r.jina.ai')) {
        return { ok: true, text: async () => longText } as Response;
      }
      if (typeof url === 'string' && url.includes('oauth2.googleapis.com')) {
        return { ok: true, json: async () => ({ access_token: 'fake' }) } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({
            ingredients: ['flour'], steps: ['mix'], mealTypes: [], durationMinutes: null, notes: '', title: ''
          }) }] } }]
        })
      } as Response;
    }) as unknown as typeof fetch);

    const req = new Request('https://worker/recipes/enrich', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceUrl: 'https://www.tiktok.com/@u/video/pasta', title: 'Pasta' }),
    });

    const env = { GEMINI_SERVICE_ACCOUNT_B64: FAKE_SA_B64 } as unknown as Env;
    const res = await handleEnrichRecipe(req, env);
    const body = await res.json() as { enriched: { provenance?: string | null } };
    expect(body.enriched.provenance).toBe('extracted');
  });
});

describe('runEnrichmentChain with structuredHtml', () => {
  const filled = (overrides: Partial<EnrichmentResultForTest> = {}) => ({
    title: 'x', imageUrl: '', mealTypes: [], cuisines: [],
    ingredients: ['a'], steps: ['b'], durationMinutes: null, notes: '',
    provenance: 'extracted' as const, ...overrides,
  });
  const empty = () => ({
    title: '', imageUrl: '', mealTypes: [], cuisines: [],
    ingredients: [], steps: [], durationMinutes: null, notes: '', provenance: null,
  });

  it('lets structuredHtml win for a blog url', async () => {
    const strategies = {
      structuredHtml: vi.fn(async () => filled()),
      captionExtract: vi.fn(async () => empty()),
      youtubeVideo: vi.fn(async () => empty()),
      textInference: vi.fn(async () => empty()),
    };
    const { result, winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.allrecipes.com/r-123', '', strategies as any
    );
    expect(winningStrategy).toBe('structured-html');
    expect(result.ingredients).toEqual(['a']);
    expect(strategies.captionExtract).not.toHaveBeenCalled();
  });

  it('falls through to captionExtract when structuredHtml is empty (IG unchanged)', async () => {
    const strategies = {
      structuredHtml: vi.fn(async () => empty()),
      captionExtract: vi.fn(async () => filled({ provenance: 'extracted' })),
      youtubeVideo: vi.fn(async () => empty()),
      textInference: vi.fn(async () => empty()),
    };
    const { winningStrategy } = await runEnrichmentChain(
      {} as Env, 'https://www.instagram.com/reel/ABC/', '', strategies as any
    );
    expect(winningStrategy).toBe('caption-extract');
  });
});

type EnrichmentResultForTest = {
  title: string; imageUrl: string; mealTypes: string[]; cuisines: string[];
  ingredients: string[]; steps: string[]; durationMinutes: number | null;
  notes: string; provenance: 'extracted' | 'inferred' | 'title-only' | null;
};

describe('fetchRecipeHtml jina HTML fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const BLOG_HTML = '<html><head><meta property="og:image" content="https://img/x.jpg"/></head></html>';

  it('falls back to jina HTML mode when the direct fetch is bot-walled and a key is set', async () => {
    // AllRecipes 403s every non-browser TLS fingerprint, so jina's fetchers
    // (which get through) are the only way to reach its og:image / JSON-LD.
    let jinaInit: any = null;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      if (String(url).includes('r.jina.ai')) {
        jinaInit = init;
        return { ok: true, text: async () => BLOG_HTML };
      }
      return { ok: false, status: 403, text: async () => 'blocked' };
    }) as unknown as typeof fetch);

    const html = await fetchRecipeHtml('https://www.allrecipes.com/recipe/1/x/', { jinaApiKey: 'jina_k' });
    expect(html).toBe(BLOG_HTML);
    expect(jinaInit?.headers?.Authorization).toBe('Bearer jina_k');
    expect(jinaInit?.headers?.['X-Return-Format']).toBe('html');
  });

  it('returns null on direct-fetch failure when no key is configured (no jina call)', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('r.jina.ai')) throw new Error('must not call jina');
      return { ok: false, status: 403, text: async () => 'blocked' };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const html = await fetchRecipeHtml('https://www.allrecipes.com/recipe/1/x/');
    expect(html).toBeNull();
  });

  it('never uses the jina fallback for social hosts (login walls, wasted tokens)', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('r.jina.ai')) throw new Error('must not call jina');
      return { ok: false, status: 403, text: async () => 'blocked' };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const html = await fetchRecipeHtml('https://www.instagram.com/reel/abc/', { jinaApiKey: 'jina_k' });
    expect(html).toBeNull();
  });
});

describe('structuredHtml strategy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('threads env.JINA_API_KEY into fetchRecipeHtml', async () => {
    const seenOpts: any[] = [];
    const fetchRecipeHtml = (async (_u: string, opts?: any) => { seenOpts.push(opts); return null; }) as any;
    await structuredHtml({ JINA_API_KEY: 'jina_k2' } as Env, 'https://www.allrecipes.com/recipe/1/x/', '', { fetchRecipeHtml });
    expect(seenOpts[0]?.jinaApiKey).toBe('jina_k2');
  });

  const BLOG_JSONLD = `<html><head>
    <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"Recipe","name":"Mushroom Soup",
     "recipeIngredient":["2 Tbsp butter","8 oz mushrooms"],
     "recipeInstructions":[{"@type":"HowToStep","text":"Melt butter."},
                           {"@type":"HowToStep","text":"Add mushrooms."}]}
    </script></head><body></body></html>`;

  it('extracts ingredients and steps from blog JSON-LD', async () => {
    const fetchRecipeHtml = vi.fn(async () => BLOG_JSONLD);
    const result = await structuredHtml(
      {} as Env,
      'https://www.allrecipes.com/some-recipe-123',
      '',
      { fetchRecipeHtml }
    );
    expect(fetchRecipeHtml).toHaveBeenCalledTimes(1);
    expect(result.ingredients).toContain('2 Tbsp butter');
    expect(result.steps.length).toBeGreaterThan(0);
    expect(result.provenance).toBe('extracted');
  });

  it('skips social/video hosts without fetching', async () => {
    const fetchRecipeHtml = vi.fn(async () => BLOG_JSONLD);
    for (const url of [
      'https://www.instagram.com/reel/ABC/',
      'https://www.tiktok.com/@x/video/123',
      'https://www.youtube.com/watch?v=abc',
      'https://youtu.be/abc',
      'https://www.facebook.com/reel/123',
      'https://fb.watch/abc/',
    ]) {
      const result = await structuredHtml({} as Env, url, '', { fetchRecipeHtml });
      expect(result.ingredients).toEqual([]);
      expect(result.steps).toEqual([]);
    }
    expect(fetchRecipeHtml).not.toHaveBeenCalled();
  });

  it('returns empty when blog HTML has no JSON-LD recipe', async () => {
    const fetchRecipeHtml = vi.fn(async () => '<html><head><title>x</title></head><body></body></html>');
    const result = await structuredHtml(
      {} as Env,
      'https://www.allrecipes.com/not-a-recipe',
      '',
      { fetchRecipeHtml }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
  });

  it('returns empty when fetch yields no HTML', async () => {
    const fetchRecipeHtml = vi.fn(async () => null);
    const result = await structuredHtml(
      {} as Env,
      'https://www.allrecipes.com/some-recipe',
      '',
      { fetchRecipeHtml }
    );
    expect(result.ingredients).toEqual([]);
    expect(result.steps).toEqual([]);
  });
});

describe('Facebook allowlist + resolution', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Facebook is allowlisted: the iOS Share Extension fetches FB og data
  // on-device (residential IP), so reels can be saved with a clean title +
  // thumbnail even though the worker itself is login-walled by FB.
  it('allowlists facebook.com / fb.watch', () => {
    expect(isAllowedSourceHost('facebook.com')).toBe(true);
    expect(isAllowedSourceHost('www.facebook.com')).toBe(true);
    expect(isAllowedSourceHost('fb.watch')).toBe(true);
  });

  it('still rejects a spoofed facebook subdomain attack', () => {
    expect(isAllowedSourceHost('facebook.com.evil.com')).toBe(false);
    expect(isAllowedSourceHost('fb.watch.evil.com')).toBe(false);
  });

  it('resolves an fb.watch short link by following redirects manually with the iPhone UA', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ status: 302, headers: new Headers({ location: 'https://www.facebook.com/reel/123456789' }) })
      .mockResolvedValueOnce({ status: 200, headers: new Headers() });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://fb.watch/abc123/');
    expect(resolved).toBe('https://www.facebook.com/reel/123456789');
    // FB serves bot-shaped UAs a login-redirect loop; resolution must present
    // the same iPhone Safari UA the caption fetch uses.
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['User-Agent']).toContain('iPhone');
  });

  it('resolves a relative Location header against the current url', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ status: 301, headers: new Headers({ location: '/watch/?v=42' }) })
      .mockResolvedValueOnce({ status: 200, headers: new Headers() });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://fb.watch/abc123/');
    expect(resolved).toBe('https://fb.watch/watch/?v=42');
  });

  it('returns the original url when resolution dead-ends at a facebook login wall', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      status: 302,
      headers: new Headers({ location: `https://www.fb.watch/login/?next=${encodeURIComponent(url)}` }),
    }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://fb.watch/abc123/');
    expect(resolved).toBe('https://fb.watch/abc123/');
  });

  it('fetchOembedCaption default fetch caps redirect hops on a login-redirect loop', async () => {
    let n = 0;
    const fetchMock = vi.fn(async (url: string) => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: `https://www.fb.watch/login/?next=${encodeURIComponent(url)}&n=${n++}` }),
    }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const caption = await fetchOembedCaption('https://fb.watch/abc123/');
    expect(caption).toBeNull();
    // The login-wall redirect is detected on the first attempt and retries
    // stop; redirect:'follow' would have burned ~20 subrequests per attempt on
    // the endlessly-nesting login loop.
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('caps a redirect loop at 3 hops instead of exhausting the subrequest budget', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      status: 302,
      headers: new Headers({
        location: url.includes('/pong/') ? 'https://fb.watch/ping/' : 'https://fb.watch/pong/',
      }),
    }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://fb.watch/abc123/');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(typeof resolved).toBe('string');
  });

  it('retries a facebook /share/ resolve with the Googlebot UA when the iPhone UA lands on the m.facebook interstitial', async () => {
    // Datacenter IPs: with the iPhone UA, FB 302s share/p/ links to m.facebook.com,
    // which serves a JS "Redirecting..." interstitial (200, no og tags). The same
    // link with the Googlebot UA 302s straight to the canonical story.php URL.
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const ua = (init.headers as Record<string, string>)['User-Agent'];
      if (ua.includes('Googlebot')) {
        if (url.startsWith('https://www.facebook.com/share/p/')) {
          return { status: 302, headers: new Headers({ location: 'https://www.facebook.com/story.php?story_fbid=698734536435871&id=100088979926928&rdid=X' }) };
        }
        // story.php itself is login-walled from datacenter IPs (verified on the
        // dev worker 2026-10-08). The resolver must stop AT the permalink and
        // hand it to the caption path, which canonicalizes it to /posts/.
        return { status: 302, headers: new Headers({ location: `https://www.facebook.com/login/?next=${encodeURIComponent(url)}` }) };
      }
      if (url.startsWith('https://www.facebook.com/share/p/')) {
        return { status: 302, headers: new Headers({ location: 'https://m.facebook.com/share/p/18TjLByY4P/?wtsid=rdr_0dWllyhpC7mQ8cpLS' }) };
      }
      return { status: 200, headers: new Headers() };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://www.facebook.com/share/p/18TjLByY4P/?');
    expect(resolved).toBe('https://www.facebook.com/story.php?story_fbid=698734536435871&id=100088979926928&rdid=X');
  });

  it('retries with the Googlebot UA when the m.facebook hop bounces to the login wall', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const ua = (init.headers as Record<string, string>)['User-Agent'];
      if (ua.includes('Googlebot')) {
        if (url.startsWith('https://www.facebook.com/share/p/')) {
          return { status: 302, headers: new Headers({ location: 'https://www.facebook.com/story.php?story_fbid=1&id=2' }) };
        }
        return { status: 200, headers: new Headers() };
      }
      if (url.startsWith('https://www.facebook.com/share/p/')) {
        return { status: 302, headers: new Headers({ location: 'https://m.facebook.com/share/p/18TjLByY4P/?wtsid=rdr_1' }) };
      }
      return { status: 302, headers: new Headers({ location: `https://m.facebook.com/login/?next=${encodeURIComponent(url)}` }) };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://www.facebook.com/share/p/18TjLByY4P/?');
    expect(resolved).toBe('https://www.facebook.com/story.php?story_fbid=1&id=2');
  });

  it('keeps the original /share/ url when the Googlebot retry also dead-ends', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://www.facebook.com/share/p/')) {
        return { status: 302, headers: new Headers({ location: 'https://m.facebook.com/share/p/18TjLByY4P/?wtsid=rdr_2' }) };
      }
      return { status: 200, headers: new Headers() };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://www.facebook.com/share/p/18TjLByY4P/?');
    expect(resolved).toBe('https://www.facebook.com/share/p/18TjLByY4P/');
    // Both attempts are hop-capped; the retry must not blow the subrequest budget.
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('keeps the non-facebook short-link UA for tiktok resolution', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ status: 302, headers: new Headers({ location: 'https://www.tiktok.com/@user/video/999' }) })
      .mockResolvedValueOnce({ status: 200, headers: new Headers() });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const resolved = await resolveSourceUrl('https://vm.tiktok.com/ZM123/');
    expect(resolved).toBe('https://www.tiktok.com/@user/video/999');
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['User-Agent']).toContain('RecipeBot');
  });
});

describe('Facebook link-shim rejection', () => {
  it('flags facebook.com/l.php and u-param redirect shims', () => {
    expect(isFacebookLinkShim(new URL('https://www.facebook.com/l.php?u=https://evil.com'))).toBe(true);
    expect(isFacebookLinkShim(new URL('https://l.facebook.com/l.php?u=https://evil.com'))).toBe(true);
    expect(isFacebookLinkShim(new URL('https://www.facebook.com/somepath?u=https://evil.com'))).toBe(true);
  });
  it('allows real facebook reel/watch/share urls', () => {
    expect(isFacebookLinkShim(new URL('https://www.facebook.com/reel/123456789'))).toBe(false);
    expect(isFacebookLinkShim(new URL('https://www.facebook.com/watch/?v=123'))).toBe(false);
    expect(isFacebookLinkShim(new URL('https://www.facebook.com/share/r/abcDEF/'))).toBe(false);
  });
  it('ignores non-facebook hosts even with a u param', () => {
    expect(isFacebookLinkShim(new URL('https://www.instagram.com/reel/ABC/?u=x'))).toBe(false);
  });
});

describe('fetchOembedCaption for Facebook', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads og:description from facebook reel HTML', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () =>
        `<html><head><meta property="og:description" content="Garlic butter shrimp. Ingredients: 1 lb shrimp, 3 tbsp butter. Steps: 1. Melt butter 2. Add shrimp" /></head></html>`,
    })) as unknown as typeof fetch;

    const caption = await fetchOembedCaption('https://www.facebook.com/reel/123', { fetchImpl });
    expect(caption).not.toBeNull();
    expect(caption).toContain('Facebook creator');
    expect(caption).toContain('Garlic butter shrimp');
  });

  it('returns null when facebook serves a login wall with no og tags', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () => '<html><head><title>Facebook</title></head><body>Log in</body></html>',
    })) as unknown as typeof fetch;

    const caption = await fetchOembedCaption('https://www.facebook.com/reel/123', { fetchImpl });
    expect(caption).toBeNull();
  });

  // FB caps og:description at ~200 chars but serves the FULL recipe (ingredients
  // AND steps) in og:title, wrapped as "<views> · <reactions> | <caption> |
  // <Page> | Facebook". The caption must come from the cleaned og:title when it
  // is longer than og:description. (Verified live on /reel/1357006853131283:
  // og:title=1158 chars full recipe, og:description=200-char prefix.)
  it('prefers the full recipe in og:title over the truncated og:description', async () => {
    const fullTitle = '5.1M views &#xb7; 105K reactions | AIR FRYER PORK RIBS 1 lb pork ribs 1.5 TBSP oyster sauce 1 tsp bouillon 0.5 TBSP minced shallots 2 cloves garlic 1. Cut the ribs between the bones 2. Marinate with oyster sauce and brown sugar 3. Air fry at 380F for 18 minutes flipping halfway | Alissa Nguyen | Facebook';
    const truncDesc = 'AIR FRYER PORK RIBS 1 lb pork ribs 1.5 TBSP oyster sauce 1 tsp bouillon...';
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () => `<html><head>
        <meta property="og:title" content="${fullTitle}" />
        <meta property="og:description" content="${truncDesc}" />
      </head></html>`,
    })) as unknown as typeof fetch;

    const caption = await fetchOembedCaption('https://www.facebook.com/reel/1357006853131283/', { fetchImpl });
    expect(caption).not.toBeNull();
    expect(caption).toContain('shallots');            // beyond the og:description cut
    expect(caption).toContain('Marinate');            // steps recovered
    expect(caption).not.toContain('5.1M views');      // engagement prefix stripped
    expect(caption).not.toContain('Alissa Nguyen');   // page chrome stripped
    expect(caption).not.toMatch(/Facebook\s*$/);      // trailing "| Facebook" stripped
  });

  // Group/permalink posts: og:title is just "Group | Dish | Facebook" (cleans to
  // the short group name) — og:description must still win there.
  it('keeps the og:description when the cleaned og:title is shorter', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () => `<html><head>
        <meta property="og:title" content="Anti-inflammatory Recipes | Baked Squash with Feta | Facebook" />
        <meta property="og:description" content="Baked Squash with Feta INGREDIENTS Squash: 1 medium squash 1 tsp olive oil salt pepper Filling: feta spinach bacon..." />
      </head></html>`,
    })) as unknown as typeof fetch;

    const caption = await fetchOembedCaption('https://www.facebook.com/groups/514/permalink/1048/', { fetchImpl });
    expect(caption).toContain('INGREDIENTS');
    expect(caption).not.toContain('Anti-inflammatory Recipes');
  });

  // A generic Watch-hub og:title must never become the caption.
  it('ignores a generic hub og:title', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () => `<html><head>
        <meta property="og:title" content="Discover Popular Videos | Facebook" />
        <meta property="og:description" content="Video is the place to enjoy videos and shows together. Watch the latest reels and catch up on your favorite creators and shows." />
      </head></html>`,
    })) as unknown as typeof fetch;

    const caption = await fetchOembedCaption('https://www.facebook.com/watch/?v=123456', { fetchImpl });
    expect(caption).toBeNull();
  });

  // FB gets the iPhone Safari UA (desktop UAs draw the walled/stripped variant
  // far more often); IG keeps the Mac Safari UA that works for it.
  it('sends an iPhone UA to facebook and keeps the Mac UA for instagram', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)?.['User-Agent'] ?? '');
      return {
        ok: true,
        text: async () => '<html><head><meta property="og:description" content="Lemon Pasta. Ingredients: pasta, lemon, butter, parmesan cheese." /></head></html>',
      };
    }) as unknown as typeof fetch;

    await fetchOembedCaption('https://www.facebook.com/reel/123', { fetchImpl });
    await fetchOembedCaption('https://www.instagram.com/reel/abc/', { fetchImpl });
    expect(seen[0]).toContain('iPhone');
    expect(seen[1]).toContain('Macintosh');
    expect(seen[1]).not.toContain('iPhone');
  });

  // The /watch/?v= and /<page>/videos/<slug>/<id>/ forms serve a stripped stub
  // far more often than /reel/<id>/ — normalize before fetching.
  it('normalizes watch?v= and /videos/ URLs to the /reel/ form before fetching', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return {
        ok: true,
        text: async () => '<html><head><meta property="og:description" content="Garlic Butter Shrimp. Ingredients: 1 lb shrimp, 3 tbsp butter, parsley." /></head></html>',
      };
    }) as unknown as typeof fetch;

    await fetchOembedCaption('https://www.facebook.com/watch/?v=1357006853131283', { fetchImpl });
    await fetchOembedCaption('https://www.facebook.com/100086743861165/videos/air-fryer-pork-ribs/1357006853131283/', { fetchImpl });
    expect(urls[0]).toBe('https://www.facebook.com/reel/1357006853131283/');
    expect(urls[1]).toBe('https://www.facebook.com/reel/1357006853131283/');
  });

  // fb.watch can't be normalized without a fetch, but when the first attempt
  // returns the stripped stub (no caption, og:url carrying the video id), the
  // remaining retries must switch to the /reel/<id>/ form and win.
  it('upgrades to the /reel/ form mid-retry when the stub og:url reveals the video id', async () => {
    const urls: string[] = [];
    const stub = `<html><head>
      <meta property="og:url" content="https://www.facebook.com/100086743861165/videos/air-fryer-pork-ribs-1-lb-pork-ribs/1357006853131283/" />
      <meta property="og:image" content="https://scontent.fbcdn.net/v/ribs.jpg" />
    </head></html>`;
    const full = `<html><head>
      <meta property="og:title" content="AIR FRYER PORK RIBS 1 lb pork ribs 1.5 TBSP oyster sauce 2 minced cloves garlic 1. Cut the ribs 2. Marinate 3. Air fry at 380F | Alissa Nguyen | Facebook" />
    </head></html>`;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return { ok: true, text: async () => (String(url).includes('/reel/') ? full : stub) };
    }) as unknown as typeof fetch;

    let slugFallbackFired = false;
    const caption = await fetchOembedCaption('https://fb.watch/I7Vf_a_iv_/', {
      fetchImpl,
      onSlugFallback: () => { slugFallbackFired = true; },
    });
    expect(urls[0]).toBe('https://fb.watch/I7Vf_a_iv_/');
    expect(urls[1]).toBe('https://www.facebook.com/reel/1357006853131283/');
    expect(caption).toContain('Marinate');       // full recipe, not the slug
    expect(slugFallbackFired).toBe(false);       // slug not needed
  });

  // When every retry serves the stub, the slug fallback must still fire (the
  // lenient-extraction path) — the /reel/ upgrade must not break it.
  it('still falls back to the og:url slug when every attempt serves the stub', async () => {
    const stub = `<html><head>
      <meta property="og:url" content="https://www.facebook.com/100086743861165/videos/air-fryer-pork-ribs-1-lb-pork-ribs-riblets15-tbsp-oyster-sauce/1357006853131283/" />
    </head></html>`;
    const fetchImpl = vi.fn(async () => ({ ok: true, text: async () => stub })) as unknown as typeof fetch;

    let slugFallbackFired = false;
    const caption = await fetchOembedCaption('https://fb.watch/I7Vf_a_iv_/', {
      fetchImpl,
      onSlugFallback: () => { slugFallbackFired = true; },
    });
    expect(caption).not.toBeNull();
    expect(caption!.toLowerCase()).toContain('pork ribs');
    expect(slugFallbackFired).toBe(true);
  });
});

describe('extractRecipeDetailsFromHtml Facebook title fallback', () => {
  it('never surfaces the m.facebook "Redirecting..." interstitial title as a recipe title', () => {
    // What m.facebook.com serves datacenter IPs for a share/p/ link: a JS
    // redirect stub with a <title> and nothing else. Storing that title gave a
    // user a "Redirecting..." card in their library.
    const html = `<html><head><title>Redirecting...</title>
      <script>window.location.replace("https://m.facebook.com/login/?next=...")</script>
    </head><body></body></html>`;
    const result = extractRecipeDetailsFromHtml(html, 'https://www.facebook.com/share/p/18TjLByY4P/');
    expect(result?.title ?? '').not.toMatch(/redirecting/i);
  });
  it('derives a title from og:description when og:title is generic "Facebook"', () => {
    const html = `<html><head>
      <meta property="og:title" content="Facebook" />
      <meta property="og:description" content="Crispy garlic potatoes 🥔 the best side dish ever" />
      <meta property="og:image" content="https://scontent.example/img.jpg" />
    </head></html>`;
    const result = extractRecipeDetailsFromHtml(html, 'https://www.facebook.com/reel/123');
    expect(result).not.toBeNull();
    expect(result!.title.toLowerCase()).toContain('crispy garlic potatoes');
    expect(result!.title).not.toBe('Facebook');
  });
  it('strips the engagement-stat prefix before extracting the title', () => {
    const html = `<html><head>
      <meta property="og:title" content="Facebook" />
      <meta property="og:description" content="562K views · 5K reactions · Crispy garlic potatoes 🥔" />
      <meta property="og:image" content="https://scontent.example/img.jpg" />
    </head></html>`;
    const result = extractRecipeDetailsFromHtml(html, 'https://www.facebook.com/reel/123');
    expect(result).not.toBeNull();
    expect(result!.title.toLowerCase()).toContain('crispy garlic potatoes');
    expect(result!.title.toLowerCase()).not.toContain('views');
    expect(result!.title.toLowerCase()).not.toContain('reactions');
  });
  it('does not set a stats-only og:description as the title', () => {
    const html = `<html><head>
      <meta property="og:title" content="Facebook" />
      <meta property="og:description" content="562K views · 5K reactions ·" />
      <meta property="og:image" content="https://scontent.example/img.jpg" />
    </head></html>`;
    const result = extractRecipeDetailsFromHtml(html, 'https://www.facebook.com/reel/123');
    // og:title was the generic "Facebook" and the description stripped to empty,
    // so the title must NOT contain engagement stats.
    if (result && result.title) {
      expect(result.title.toLowerCase()).not.toContain('views');
      expect(result.title.toLowerCase()).not.toContain('reactions');
    }
  });

  it('strips the engagement prefix when FB puts the stats in og:title itself', () => {
    const html = `<html><head>
      <meta property="og:title" content="649K views · 6.1K reactions | Triple Chocolate Banana Bread" />
      <meta property="og:image" content="https://scontent.example/img.jpg" />
    </head></html>`;
    const result = extractRecipeDetailsFromHtml(html, 'https://www.facebook.com/reel/123');
    expect(result).not.toBeNull();
    expect(result!.title.toLowerCase()).toContain('triple chocolate banana bread');
    expect(result!.title.toLowerCase()).not.toContain('views');
    expect(result!.title.toLowerCase()).not.toContain('reactions');
  });
});

describe('stripFacebookEngagementPrefix', () => {
  it('strips a leading run of engagement-stat segments', () => {
    expect(stripFacebookEngagementPrefix('562K views · 5K reactions · Pasta Carbonara 🍝'))
      .toBe('Pasta Carbonara 🍝');
  });
  it('strips comma-separated stats, last segment with no trailing separator', () => {
    expect(stripFacebookEngagementPrefix('1.2M views, 45K likes, 320 comments, 89 shares Garlic Shrimp'))
      .toBe('Garlic Shrimp');
  });
  it('leaves a caption with no engagement prefix unchanged', () => {
    expect(stripFacebookEngagementPrefix('Crispy garlic potatoes 🥔 the best side dish ever'))
      .toBe('Crispy garlic potatoes 🥔 the best side dish ever');
  });
  it('trims surrounding whitespace', () => {
    expect(stripFacebookEngagementPrefix('  3 reactions   Lemon Cake  ')).toBe('Lemon Cake');
  });
  it('returns empty string when the description is only engagement stats', () => {
    expect(stripFacebookEngagementPrefix('562K views · 5K reactions ·')).toBe('');
  });
});

describe('geminiExtractFromCaption', () => {
  afterEach(() => vi.restoreAllMocks());
  it('runs Gemini extract on a provided caption and marks provenance extracted', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ ingredients: ['1 cup flour'], steps: ['mix'], mealTypes: [], durationMinutes: null, notes: '', title: 'Cake' }) }] } }] })
    })) as unknown as typeof fetch;
    const result = await geminiExtractFromCaption({} as any, 'Cake. Ingredients: 1 cup flour. Steps: mix.', {
      fetchImpl, getAccessToken: async () => 'tok', getServiceAccount: async () => ({}) as any,
    });
    expect(result.ingredients).toEqual(['1 cup flour']);
    expect(result.provenance).toBe('extracted');
  });
  it('returns null provenance when Gemini finds nothing', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ ingredients: [], steps: [], mealTypes: [], durationMinutes: null, notes: '', title: '' }) }] } }] })
    })) as unknown as typeof fetch;
    const result = await geminiExtractFromCaption({} as any, 'just a vibe, no recipe here', {
      fetchImpl, getAccessToken: async () => 'tok', getServiceAccount: async () => ({}) as any,
    });
    expect(result.ingredients).toEqual([]);
    expect(result.provenance).toBeNull();
  });
});

describe('callGemini auth', () => {
  const geminiOk = (text: string) => ({
    ok: true,
    json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] })
  });

  it('uses x-goog-api-key when GEMINI_API_KEY is set and never mints an SA token', async () => {
    let captured: Record<string, string> | undefined;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init.headers as Record<string, string>;
      return geminiOk('hello');
    }) as unknown as typeof fetch;
    const getAccessToken = vi.fn(async () => 'sa-token');
    const getServiceAccount = vi.fn(async () => ({ project_id: 'p' }) as any);

    const text = await callGemini({ GEMINI_API_KEY: 'test-key' } as unknown as Env, 'prompt', {
      fetchImpl, getAccessToken, getServiceAccount,
    });

    expect(text).toBe('hello');
    expect(captured?.['x-goog-api-key']).toBe('test-key');
    expect(captured?.Authorization).toBeUndefined();
    expect(captured?.['X-Goog-User-Project']).toBeUndefined();
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(getServiceAccount).not.toHaveBeenCalled();
  });

  it('falls back to service-account bearer auth when GEMINI_API_KEY is absent', async () => {
    let captured: Record<string, string> | undefined;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      captured = init.headers as Record<string, string>;
      return geminiOk('hello');
    }) as unknown as typeof fetch;

    const text = await callGemini({} as unknown as Env, 'prompt', {
      fetchImpl,
      getAccessToken: async () => 'sa-token',
      getServiceAccount: async () => ({ project_id: 'proj-1' }) as any,
    });

    expect(text).toBe('hello');
    expect(captured?.Authorization).toBe('Bearer sa-token');
    expect(captured?.['X-Goog-User-Project']).toBe('proj-1');
    expect(captured?.['x-goog-api-key']).toBeUndefined();
  });
});

describe('runEnrichmentChain captionProvided errors', () => {
  const filled = () => ({
    title: 'x', imageUrl: '', mealTypes: [], cuisines: [],
    ingredients: ['a'], steps: ['b'], durationMinutes: null, notes: '',
    provenance: 'extracted' as const,
  });
  const empty = () => ({
    title: '', imageUrl: '', mealTypes: [], cuisines: [],
    ingredients: [], steps: [], durationMinutes: null, notes: '', provenance: null,
  });

  it('a throwing captionProvided strategy falls through instead of aborting the chain', async () => {
    const strategies = {
      structuredHtml: vi.fn(async () => empty()),
      captionExtract: vi.fn(async () => filled()),
      youtubeVideo: vi.fn(async () => empty()),
      textInference: vi.fn(async () => empty()),
      captionProvided: vi.fn(async () => { throw new Error('Gemini request failed: 403 PERMISSION_DENIED'); }),
    };
    const { winningStrategy, result } = await runEnrichmentChain(
      {} as Env, 'https://www.instagram.com/reel/ABC/', '', strategies as any,
      'Ingredients: 1 cup flour. Steps: mix well and bake until golden brown.'
    );
    expect(strategies.captionProvided).toHaveBeenCalledTimes(1);
    expect(winningStrategy).toBe('caption-extract');
    expect(result.ingredients).toEqual(['a']);
  });
});

describe('Instagram placeholder page (og:title "Instagram" + logo og:image)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const PLACEHOLDER_HTML = '<html><head><meta property="og:title" content="Instagram"/>' +
    '<meta property="og:image" content="https://static.cdninstagram.com/rsrc.php/v4/yD/r/R0fBIMurK8v.png"/></head></html>';
  const REAL_HTML = '<html><head><meta property="og:title" content="Sivan on Instagram: Greek lemon chicken"/>' +
    '<meta property="og:description" content="Greek lemon chicken and potatoes"/>' +
    '<meta property="og:image" content="https://scontent.cdninstagram.com/v/real.jpg"/></head></html>';

  it('fetchRecipeHtml retries past the placeholder page to the real one', async () => {
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => (n++ === 0 ? PLACEHOLDER_HTML : REAL_HTML) })) as unknown as typeof fetch);
    const html = await fetchRecipeHtml('https://www.instagram.com/reel/abc/');
    expect(html).toBe(REAL_HTML);
  });

  it('/recipes/parse never returns or caches the logo when IG only serves the placeholder', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => PLACEHOLDER_HTML })) as unknown as typeof fetch);
    const put = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: async () => null, put } } as unknown as Env;
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes/parse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceUrl: 'https://www.instagram.com/reel/abc/' }),
    });
    const res = await handleParseRecipe(req, env, ctx);
    await Promise.all(waits);
    const body = await res.json() as any;
    expect(body.parsed?.imageUrl || null).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it('/recipes/parse ignores a cache entry poisoned with the placeholder and refetches', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => REAL_HTML })) as unknown as typeof fetch);
    const poisoned = { title: 'Instagram', imageUrl: 'https://static.cdninstagram.com/rsrc.php/v4/yD/r/R0fBIMurK8v.png' };
    const put = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: async () => poisoned, put } } as unknown as Env;
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes/parse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceUrl: 'https://www.instagram.com/reel/abc/' }),
    });
    const body = await (await handleParseRecipe(req, env, ctx)).json() as any;
    await Promise.all(waits);
    expect(body.parsed.imageUrl).toBe('https://scontent.cdninstagram.com/v/real.jpg');
    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe('TikTok after the oEmbed caption removal (late 2026)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const CAPTION = 'Full Recipe Day 18/50 | CHICKEN AMAZU DON INGREDIENTS: Rice: 2 bowls - Chicken thigh: 300g';
  const PAGE = '<html><head><title>TikTok - Make Your Day</title>' +
    '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' +
    JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: {
      desc: CAPTION,
      video: { cover: 'https://p19-common-sign.tiktokcdn-us.com/cover.jpg' },
      author: { nickname: 'Aisle to Tokyo', uniqueId: 'aisletotokyo' },
    } } } } }) +
    '</script></head></html>';
  // What TikTok's oEmbed returns now: player only, no title/thumbnail/author.
  const STRIPPED_OEMBED = { version: '1.0', type: 'video', html: '<iframe></iframe>', embed_product_id: '1' };
  const VIDEO_URL = 'https://www.tiktok.com/@aisletotokyo/video/7710396878801653014';

  function stubTikTok(page: string) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/oembed')) return new Response(JSON.stringify(STRIPPED_OEMBED), { status: 200 });
      return new Response(page, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    return fetchMock;
  }

  function parseRequest() {
    return new Request('https://worker/recipes/parse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceUrl: VIDEO_URL }),
    });
  }

  it('/recipes/parse gets title + cover from the page JSON and caches under the tt2 key', async () => {
    stubTikTok(PAGE);
    const put = vi.fn(async () => {});
    const get = vi.fn(async () => null);
    const env = { AI_PICKS_CACHE: { get, put } } as unknown as Env;
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext;
    const body = await (await handleParseRecipe(parseRequest(), env, ctx)).json() as any;
    await Promise.all(waits);
    expect(body.parsed.title).toMatch(/amazu/i);
    expect(body.parsed.imageUrl).toBe('https://p19-common-sign.tiktokcdn-us.com/cover.jpg');
    expect(String((get.mock.calls[0] as unknown[])[0])).toBe(`parse:tt2:${VIDEO_URL}`);
    expect(put).toHaveBeenCalledTimes(1);
    expect(String((put.mock.calls[0] as unknown[])[0])).toBe(`parse:tt2:${VIDEO_URL}`);
  });

  it('/recipes/parse does not cache a TikTok result when no caption is found anywhere', async () => {
    stubTikTok('<html><head><title>TikTok - Make Your Day</title></head></html>');
    const put = vi.fn(async () => {});
    const env = { AI_PICKS_CACHE: { get: async () => null, put }, JINA_API_KEY: 'k' } as unknown as Env;
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext;
    await handleParseRecipe(parseRequest(), env, ctx);
    await Promise.all(waits);
    expect(put).not.toHaveBeenCalled();
  });

  it('fetchOembedCaption reads the caption from the page JSON when og:description is gone', async () => {
    const mockFetch = vi.fn(async () => ({ ok: true, text: async () => PAGE })) as unknown as typeof fetch;
    const result = await fetchOembedCaption(VIDEO_URL, { fetchImpl: mockFetch });
    expect(result).toBe(`Recipe by TikTok creator:\n\n${CAPTION}`);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
