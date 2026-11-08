import { afterEach, describe, expect, it, test, vi } from 'vitest';
import { handleCreateRecipe, enrichAfterSave, handleUpdateRecipe, sanitizeCustomTags, normalizeRecipePayload, pickedForYouCacheKey } from './index';
import type { Env } from './index';

function makeMockDb(options: {
  existingRecipe?: { id: string; created_at: string } | null;
  existingIngredients?: string[];
  existingSteps?: string[];
  friends?: Array<{ friend_id: string }>;
  profile?: { display_name?: string } | null;
}) {
  const firstCalls: Array<{ sql: string; binds: any[] }> = [];
  const runCalls: Array<{ sql: string; binds: any[] }> = [];
  const allCalls: Array<{ sql: string; binds: any[] }> = [];

  // Full-row shape that loadRecipe's SELECT * requires — must survive rowToRecipe()
  const fullRecipeRow = options.existingRecipe
    ? {
        id: options.existingRecipe.id,
        user_id: 'user-abc',
        title: 'Pasta',
        source_url: 'https://www.tiktok.com/@u/video/pasta',
        image_url: '',
        image_path: null,
        meal_types: JSON.stringify([]),
        ingredients: JSON.stringify(options.existingIngredients ?? []),
        steps: JSON.stringify(options.existingSteps ?? []),
        duration_minutes: null,
        notes: '',
        preview_image: null,
        shared_with_friends: 0,
        created_at: options.existingRecipe.created_at,
        updated_at: options.existingRecipe.created_at,
      }
    : null;

  const db = {
    prepare: (sql: string) => {
      const binds: any[] = [];
      return {
        bind: (...args: any[]) => {
          binds.push(...args);
          return {
            first: async () => {
              firstCalls.push({ sql, binds: [...binds] });
              if (sql.includes('FROM recipes')) {
                // Dedup query: SELECT id ... WHERE ... AND source_url = ?
                // loadRecipe query: SELECT * ... WHERE user_id = ? AND id = ?
                // Use 'AND id = ?' (with leading ' AND') to avoid matching 'user_id = ?'
                if (sql.includes('source_url = ?')) {
                  // Dedup lookup — return the slim row (id + created_at only)
                  return options.existingRecipe ?? null;
                }
                if (sql.includes('AND id = ?')) {
                  // loadRecipe lookup — return a full row so rowToRecipe() works
                  return fullRecipeRow;
                }
              }
              if (sql.includes('FROM profiles')) return options.profile ?? null;
              return null;
            },
            run: async () => {
              runCalls.push({ sql, binds: [...binds] });
              return { success: true };
            },
            all: async () => {
              allCalls.push({ sql, binds: [...binds] });
              if (sql.includes('FROM friends')) return { results: options.friends ?? [] };
              return { results: [] };
            }
          };
        }
      };
    }
  };
  return { db, firstCalls, runCalls, allCalls };
}

describe('handleCreateRecipe dedup', () => {
  it('returns existing recipe when same (user_id, source_url) was inserted within 60s', async () => {
    const dupe = {
      id: 'recipe-existing-123',
      created_at: new Date(Date.now() - 10_000).toISOString(),
    };
    const { db, firstCalls, runCalls } = makeMockDb({ existingRecipe: dupe });

    const env = { DB: db as unknown as D1Database } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };

    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta' }),
    });

    const res = await handleCreateRecipe(req, env, ctx, user as any);
    const body = await res.json() as { recipe: { id: string } };

    expect(res.status).toBe(200);
    expect(body.recipe.id).toBe('recipe-existing-123');

    // loadRecipe must have been called with dupe.id as one of its binds
    const loadRecipeCall = firstCalls.find(c => c.sql.includes('AND id = ?'));
    expect(loadRecipeCall).toBeDefined();
    expect(loadRecipeCall!.binds).toContain(dupe.id);

    // Dedup branch must NOT insert a new recipe row
    expect(runCalls.find(c => c.sql.includes('INSERT INTO recipes'))).toBeUndefined();
    // Dedup branch must NOT insert notifications
    expect(runCalls.find(c => c.sql.includes('INSERT INTO notifications'))).toBeUndefined();
    // Dedup branch must NOT bump collection_meta (updateCollectionMeta emits INSERT OR REPLACE)
    expect(runCalls.find(c => c.sql.includes('collection_meta'))).toBeUndefined();
  });

  it('inserts new recipe when no duplicate exists within 60s window', async () => {
    const { db, runCalls } = makeMockDb({ existingRecipe: null });

    const env = { DB: db as unknown as D1Database } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };

    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta' }),
    });

    const res = await handleCreateRecipe(req, env, ctx, user as any);
    const body = await res.json() as { duplicate: boolean };
    expect(res.status).toBe(201);
    expect(body.duplicate).toBe(false);
    expect(runCalls.some(c => c.sql.includes('INSERT INTO recipes'))).toBe(true);
  });

  it('returns existing recipe with duplicate:true and no insert when it already has content', async () => {
    const dupe = { id: 'recipe-existing-123', created_at: new Date(Date.now() - 5 * 86400_000).toISOString() };
    const { db, runCalls } = makeMockDb({
      existingRecipe: dupe,
      existingIngredients: ['1 cup flour'],
      existingSteps: ['Mix'],
    });
    const env = { DB: db as unknown as D1Database } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta', ingredients: ['1 cup flour'], steps: ['Mix'] }),
    });

    const res = await handleCreateRecipe(req, env, ctx, user as any);
    const body = await res.json() as { recipe: { id: string }; duplicate: boolean };

    expect(res.status).toBe(200);
    expect(body.duplicate).toBe(true);
    expect(body.recipe.id).toBe('recipe-existing-123');
    expect(runCalls.find(c => c.sql.includes('INSERT INTO recipes'))).toBeUndefined();
    expect(runCalls.find(c => c.sql.includes('UPDATE recipes'))).toBeUndefined();
  });

  it('backfills an empty existing row from the re-save content (no insert, duplicate:true)', async () => {
    const dupe = { id: 'recipe-empty-1', created_at: new Date(Date.now() - 3 * 86400_000).toISOString() };
    const { db, runCalls } = makeMockDb({
      existingRecipe: dupe,
      existingIngredients: [],
      existingSteps: [],
    });
    const env = { DB: db as unknown as D1Database } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta', ingredients: ['2 eggs'], steps: ['Whisk'] }),
    });

    const res = await handleCreateRecipe(req, env, ctx, user as any);
    const body = await res.json() as { duplicate: boolean };

    expect(res.status).toBe(200);
    expect(body.duplicate).toBe(true);
    expect(runCalls.find(c => c.sql.includes('INSERT INTO recipes'))).toBeUndefined();
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('recipe-empty-1');
    expect(update!.binds.some(b => typeof b === 'string' && b.includes('eggs'))).toBe(true);
  });
});

// Valid base64-encoded fake service account JSON (satisfies atob + JSON.parse in getGeminiServiceAccount).
// crypto.subtle ops (importKey, sign) are stubbed per-test so no real RSA key is needed.
const FAKE_SA_B64 = btoa(JSON.stringify({
  client_email: 'svc@test.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----',
  token_uri: 'https://oauth2.googleapis.com/token',
  project_id: 'test-proj',
}));

describe('enrichAfterSave', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('updates the D1 row when the chain returns ingredients', async () => {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (..._binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: _binds }); return { success: true }; },
          // first() supports updateCollectionMeta's SELECT — return null so it
          // takes the INSERT path with a fresh version=1.
          first: async () => null,
        })
      })
    };
    const env = {
      DB: db as unknown as D1Database,
      GEMINI_SERVICE_ACCOUNT_B64: FAKE_SA_B64,
    } as Env;

    // Stub crypto.subtle so the RSA key import + JWT signing don't fail on the fake key.
    const fakeKey = {} as CryptoKey;
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue(fakeKey);
    vi.spyOn(crypto.subtle, 'sign').mockResolvedValue(new ArrayBuffer(32));

    // Stub chain via fetch — captionExtract path returns a verbatim-parseable caption.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('r.jina.ai')) {
        return {
          ok: true,
          // Pad past the 500-char gate in textInference so the chain exercises
          // pass-1 instead of short-circuiting on length.
          text: async () => 'Ingredients: 1 cup flour, 2 eggs\nSteps: 1. Mix. 2. Bake.'.padEnd(600, ' '),
        } as Response;
      }
      // Gemini access token + inference
      if (url.includes('oauth2.googleapis.com')) {
        return { ok: true, json: async () => ({ access_token: 'fake' }) } as Response;
      }
      if (url.includes('generativelanguage.googleapis.com') || url.includes('aiplatform.googleapis.com')) {
        return {
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: JSON.stringify({
              title: 'Pancake',
              ingredients: ['1 cup flour', '2 eggs'],
              steps: ['Mix', 'Bake'],
              mealTypes: ['breakfast'],
              durationMinutes: 15,
              notes: '',
              imageUrl: '',
            }) }] } }],
          }),
        } as Response;
      }
      return { ok: false, text: async () => '' } as Response;
    }) as typeof fetch);

    await enrichAfterSave(env, 'user-1', 'recipe-123', 'https://example.com/pancake', 'Pancake');

    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('recipe-123');
    // ingredients JSON is one of the binds
    expect(update!.binds.some(b => typeof b === 'string' && b.includes('flour'))).toBe(true);
  });

  it('stamps provenance="title-only" when every strategy returns empty (so the UI hides Auto-fill)', async () => {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (..._binds: any[]) => ({
          run: async () => { runCalls.push({ sql, binds: _binds }); return { success: true }; },
          first: async () => null,
        })
      })
    };
    const env = {
      DB: db as unknown as D1Database,
      GEMINI_SERVICE_ACCOUNT_B64: 'fake-b64',
    } as Env;

    // Every fetch fails → strategies all short-circuit to empty.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      text: async () => '<html>HTTP ERROR 429 Too Many Requests</html>',
    })) as typeof fetch);

    await enrichAfterSave(env, 'user-1', 'recipe-456', 'https://instagram.com/reel/abc', 'Mystery');

    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    // Bookkeeping-only UPDATE: provenance stamped to 'title-only' so the
    // recipe-detail UI knows enrichment was attempted and won't surface
    // Auto-fill or the "rate-limited, try again" snackbar indefinitely.
    // Content columns (ingredients/steps/meal_types/etc.) must NOT be in
    // the SET clause — preserves anything the user supplied at save time.
    expect(update).toBeDefined();
    expect(update!.binds).toContain('title-only');
    expect(update!.sql).toMatch(/SET\s+provenance\s*=\s*\?,\s*is_food\s*=\s*COALESCE\(\?,\s*is_food\),\s*updated_at\s*=\s*\?/i);
    expect(update!.sql).not.toMatch(/ingredients\s*=/i);
    expect(update!.sql).not.toMatch(/meal_types\s*=/i);
  });
});

describe('handleCreateRecipe fires ctx.waitUntil(enrichAfterSave)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('schedules enrichAfterSave via ctx.waitUntil on new save', async () => {
    const { db } = makeMockDb({ existingRecipe: null });
    const pending: Array<Promise<any>> = [];
    const waitUntil = vi.fn((p: Promise<any>) => { pending.push(p); });
    const env = { DB: db as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'fake' } as Env;
    const ctx = { waitUntil } as unknown as ExecutionContext;
    const user = { userId: 'u1', email: 'a@b.c' };

    // Stub fetch so enrichAfterSave's chain returns empty fast (no UPDATE fires).
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, text: async () => '' })));
    // Capture [enrichAfterSave] log to witness that the enrichment code path actually ran —
    // positional assertions on mock.calls[i][0] are too weak (would pass if only admin
    // email was waitUntil'd).
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bread', sourceUrl: 'https://www.tiktok.com/@u/video/bread', ingredients: [], steps: [] }),
    });

    await handleCreateRecipe(req, env, ctx, user as any);
    // Drain background work so assertions below reflect what actually ran.
    await Promise.allSettled(pending);

    expect(waitUntil).toHaveBeenCalled();
    // Every waitUntil argument must be a Promise (protects against raw-value misuse).
    waitUntil.mock.calls.forEach(([arg]) => expect(arg).toBeInstanceOf(Promise));
    // Witness: enrichAfterSave ran and logged its structured line.
    const enrichLog = logSpy.mock.calls.find(([tag]) => tag === '[enrichAfterSave]');
    expect(enrichLog).toBeDefined();
    expect(enrichLog![1]).toMatchObject({ winningStrategy: 'none', ingredients_count: 0, steps_count: 0 });
  });

  it('does NOT fire ctx.waitUntil when the duplicate already has content', async () => {
    const existing = { id: 'r-dupe', created_at: new Date().toISOString() };
    const { db } = makeMockDb({ existingRecipe: existing, existingIngredients: ['x'], existingSteps: ['y'] });
    const waitUntil = vi.fn();
    const env = { DB: db as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'fake' } as Env;
    const ctx = { waitUntil } as unknown as ExecutionContext;
    const user = { userId: 'u1', email: 'a@b.c' };
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bread', sourceUrl: 'https://www.tiktok.com/@u/video/bread' }),
    });

    await handleCreateRecipe(req, env, ctx, user as any);
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('re-fires enrichAfterSave on the existing id when the duplicate is empty', async () => {
    const existing = { id: 'r-empty', created_at: new Date().toISOString() };
    const { db } = makeMockDb({ existingRecipe: existing, existingIngredients: [], existingSteps: [] });
    const pending: Array<Promise<any>> = [];
    const waitUntil = vi.fn((p: Promise<any>) => { pending.push(p); });
    const env = { DB: db as unknown as D1Database, GEMINI_SERVICE_ACCOUNT_B64: 'fake' } as Env;
    const ctx = { waitUntil } as unknown as ExecutionContext;
    const user = { userId: 'u1', email: 'a@b.c' };

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, text: async () => '' })));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bread', sourceUrl: 'https://www.tiktok.com/@u/video/bread' }),
    });

    const res = await handleCreateRecipe(req, env, ctx, user as any);
    await Promise.allSettled(pending);

    expect(res.status).toBe(200);
    expect(waitUntil).toHaveBeenCalled();
    const enrichLog = logSpy.mock.calls.find(([tag]) => tag === '[enrichAfterSave]');
    expect(enrichLog).toBeDefined();
  });
});

describe('handleCreateRecipe provenance', () => {
  it('persists provenance from the POST body into the INSERT binding list', async () => {
    const { db, runCalls } = makeMockDb({ existingRecipe: null });
    const env = { DB: db as unknown as D1Database } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };

    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta', provenance: 'inferred' }),
    });

    await handleCreateRecipe(req, env, ctx, user as any);
    const insert = runCalls.find(c => c.sql.includes('INSERT INTO recipes'));
    expect(insert).toBeDefined();
    expect(insert!.binds).toContain('inferred');
  });

  it('defaults provenance to null when the POST body omits it', async () => {
    const { db, runCalls } = makeMockDb({ existingRecipe: null });
    const env = { DB: db as unknown as D1Database } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };

    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta' }),
    });

    await handleCreateRecipe(req, env, ctx, user as any);
    const insert = runCalls.find(c => c.sql.includes('INSERT INTO recipes'));
    expect(insert).toBeDefined();
    expect(insert!.binds).not.toContain('inferred');
    expect(insert!.binds).not.toContain('extracted');
  });
});

describe('handleCreateRecipe sourceUrl allowlist', () => {
  // Defense in depth: even if a client bypasses /recipes/parse, the save
  // endpoint must refuse to persist sourceUrls outside the supported
  // platforms so a malicious link can't be planted in someone's collection
  // (and then surfaced to friends via "View source").
  function makeEmptyDb() {
    return { prepare: (_sql: string) => ({ bind: () => ({ first: async () => null, run: async () => ({ success: true }), all: async () => ({ results: [] }) }) }) };
  }

  it('rejects a sourceUrl pointing at a non-allowlisted host', async () => {
    const env = { DB: makeEmptyDb() as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://evil.example.com/x' }),
    });
    await expect(handleCreateRecipe(req, env, ctx, user as any))
      .rejects.toMatchObject({ status: 400 });
  });

  it('rejects subdomain-spoofing tiktok.com.evil.com', async () => {
    const env = { DB: makeEmptyDb() as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://tiktok.com.evil.com/x' }),
    });
    await expect(handleCreateRecipe(req, env, ctx, user as any))
      .rejects.toMatchObject({ status: 400 });
  });

  it('accepts subdomains of allowlisted hosts (vm.tiktok.com)', async () => {
    // Just verify it doesn't throw at the allowlist gate; the rest of the
    // insert path runs against the empty mock and won't crash.
    const env = { DB: makeEmptyDb() as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://vm.tiktok.com/abc123' }),
    });
    const res = await handleCreateRecipe(req, env, ctx, user as any);
    expect(res.status).toBeLessThan(400);
  });

  it.each([
    'https://www.allrecipes.com/recipe/22941/easy-pasta/',
    'https://cooking.nytimes.com/recipes/1024074-pasta-carbonara',
  ])('accepts %s', async (sourceUrl) => {
    const env = { DB: makeEmptyDb() as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl }),
    });
    const res = await handleCreateRecipe(req, env, ctx, user as any);
    expect(res.status).toBeLessThan(400);
  });

  it('rejects plain nytimes.com (only cooking.nytimes.com is allowed)', async () => {
    const env = { DB: makeEmptyDb() as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Article', sourceUrl: 'https://www.nytimes.com/section/business' }),
    });
    await expect(handleCreateRecipe(req, env, ctx, user as any))
      .rejects.toMatchObject({ status: 400 });
  });

  it('allows recipes saved without a sourceUrl (user-typed)', async () => {
    const env = { DB: makeEmptyDb() as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const req = new Request('https://worker/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Grandma\'s soup' }),
    });
    const res = await handleCreateRecipe(req, env, ctx, user as any);
    expect(res.status).toBeLessThan(400);
  });
});

describe('handleUpdateRecipe provenance', () => {
  function makeUpdateMockDb(existing: { provenance: string | null; ingredients: string[]; steps: string[]; notes: string; title: string }) {
    const runCalls: Array<{ sql: string; binds: any[] }> = [];
    const fullRow = {
      id: 'recipe-1',
      user_id: 'user-abc',
      title: existing.title,
      source_url: 'https://www.tiktok.com/@u/video/x',
      image_url: '',
      image_path: null,
      meal_types: JSON.stringify([]),
      ingredients: JSON.stringify(existing.ingredients),
      steps: JSON.stringify(existing.steps),
      duration_minutes: null,
      notes: existing.notes,
      preview_image: null,
      shared_with_friends: 1,
      provenance: existing.provenance,
      created_at: '2026-04-24T00:00:00.000Z',
      updated_at: '2026-04-24T00:00:00.000Z',
    };
    const db = {
      prepare: (sql: string) => ({
        bind: (...binds: any[]) => ({
          first: async () => (sql.includes('FROM recipes') ? fullRow : null),
          run: async () => { runCalls.push({ sql, binds: [...binds] }); return { success: true }; },
        }),
      }),
    };
    return { db, runCalls };
  }

  it('sets provenance=null when ingredients are edited', async () => {
    const { db, runCalls } = makeUpdateMockDb({
      provenance: 'inferred', ingredients: ['old'], steps: ['old step'], notes: '', title: 'Pasta'
    });
    const env = { DB: db as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes/recipe-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', ingredients: ['new ingredient'] }),
    });
    await handleUpdateRecipe(req, env, user as any, 'recipe-1');
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain(null);
    expect(update!.binds).not.toContain('inferred');
  });

  it('leaves provenance untouched when only title changes', async () => {
    const { db, runCalls } = makeUpdateMockDb({
      provenance: 'inferred', ingredients: ['keep'], steps: ['keep'], notes: 'notes', title: 'Pasta'
    });
    const env = { DB: db as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes/recipe-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed' }),
    });
    await handleUpdateRecipe(req, env, user as any, 'recipe-1');
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('inferred');
  });

  it('leaves provenance untouched when ingredients/steps/notes are sent unchanged (share toggle path)', async () => {
    // Mirrors the client's buildApiRecipePayload: full payload with all
    // enrichment-owned fields included, but their values match `existing`.
    // The public/private share toggle hits this path on every flip — before
    // the fix this wiped provenance and flipped blank-content recipes back
    // to the legacy "Enhance with AI" empty-state template.
    const { db, runCalls } = makeUpdateMockDb({
      provenance: 'title-only', ingredients: [], steps: [], notes: '', title: 'Reel recipe'
    });
    const env = { DB: db as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes/recipe-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Reel recipe',
        ingredients: [],
        steps: [],
        notes: '',
        sharedWithFriends: false,
      }),
    });
    await handleUpdateRecipe(req, env, user as any, 'recipe-1');
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).toContain('title-only');
  });

  it('still clears provenance when steps actually change', async () => {
    const { db, runCalls } = makeUpdateMockDb({
      provenance: 'inferred', ingredients: ['keep'], steps: ['step a'], notes: '', title: 'Pasta'
    });
    const env = { DB: db as unknown as D1Database } as Env;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes/recipe-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ingredients: ['keep'], steps: ['step a', 'step b'] }),
    });
    await handleUpdateRecipe(req, env, user as any, 'recipe-1');
    const update = runCalls.find(c => c.sql.includes('UPDATE recipes'));
    expect(update).toBeDefined();
    expect(update!.binds).not.toContain('inferred');
  });
});

describe('sanitizeCustomTags', () => {
  test('returns empty array for non-array input', () => {
    expect(sanitizeCustomTags(undefined)).toEqual([]);
    expect(sanitizeCustomTags(null)).toEqual([]);
    expect(sanitizeCustomTags('hello')).toEqual([]);
    expect(sanitizeCustomTags(42)).toEqual([]);
  });

  test('trims whitespace and drops empty strings', () => {
    expect(sanitizeCustomTags(['  meal prep  ', '   ', '', 'camping'])).toEqual([
      'meal prep',
      'camping',
    ]);
  });

  test('drops non-string elements', () => {
    expect(sanitizeCustomTags(['valid', 123, null, undefined, 'kept'])).toEqual([
      'valid',
      'kept',
    ]);
  });

  test('dedupes case-insensitively, preserves first occurrence casing', () => {
    expect(sanitizeCustomTags(['Meal Prep', 'meal prep', 'MEAL PREP'])).toEqual([
      'Meal Prep',
    ]);
  });

  test('caps each tag at 30 chars', () => {
    const long = 'a'.repeat(50);
    expect(sanitizeCustomTags([long])).toEqual(['a'.repeat(30)]);
  });

  test('caps the array at 5 tags', () => {
    expect(sanitizeCustomTags(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
  });

  test('combined: trims, dedupes, truncates, caps', () => {
    const input = [
      '  Meal Prep  ',
      'meal prep',
      'Backpacking',
      'a'.repeat(40),
      '',
      42,
      'Camping',
      'Dog Food',
      'Toddler Meals',
      'Sixth Tag',
    ];
    expect(sanitizeCustomTags(input)).toEqual([
      'Meal Prep',
      'Backpacking',
      'a'.repeat(30),
      'Camping',
      'Dog Food',
    ]);
  });
});

describe('normalizeRecipePayload', () => {
  test('normalizeRecipePayload sanitizes customTags', () => {
    const body = {
      title: 'Test recipe',
      sourceUrl: 'https://example.com',
      ingredients: ['a'],
      steps: ['b'],
      customTags: ['Meal Prep', 'meal prep', '  Camping  ', 42, '', '   ', 'Sixth'],
    };
    const { recipe } = normalizeRecipePayload(body, 'user-1');
    expect(recipe.customTags).toEqual(['Meal Prep', 'Camping', 'Sixth']);
  });
});

describe('handleCreateRecipe picked-for-you invalidation', () => {
  it('deletes the user cache entry after a genuine insert', async () => {
    const { db } = makeMockDb({ existingRecipe: null });
    const kvDelete = vi.fn().mockResolvedValue(undefined);
    const env = { DB: db as unknown as D1Database, AI_PICKS_CACHE: { delete: kvDelete } } as unknown as Env;
    const waitUntil = vi.fn((p: Promise<unknown>) => p);
    const ctx = { waitUntil } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta' }),
    });
    const res = await handleCreateRecipe(req, env, ctx, user as any);
    expect(res.status).toBe(201);
    await Promise.all(waitUntil.mock.calls.map((c) => c[0]));
    expect(kvDelete).toHaveBeenCalledWith(pickedForYouCacheKey('user-abc'));
  });

  it('does not touch the cache on a dedup hit', async () => {
    const dupe = { id: 'recipe-existing-123', created_at: new Date(Date.now() - 5 * 86400_000).toISOString() };
    const { db } = makeMockDb({ existingRecipe: dupe, existingIngredients: ['1 cup flour'], existingSteps: ['Mix'] });
    const kvDelete = vi.fn();
    const env = { DB: db as unknown as D1Database, AI_PICKS_CACHE: { delete: kvDelete } } as unknown as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const user = { userId: 'user-abc', email: 'a@b.c' };
    const req = new Request('https://worker/recipes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pasta', sourceUrl: 'https://www.tiktok.com/@u/video/pasta', ingredients: ['1 cup flour'], steps: ['Mix'] }),
    });
    await handleCreateRecipe(req, env, ctx, user as any);
    expect(kvDelete).not.toHaveBeenCalled();
  });
});

describe('normalizeRecipePayload placeholder image', () => {
  test('drops the Instagram logo asset as an imageUrl', () => {
    const { recipe } = normalizeRecipePayload({
      title: 'Instagram', sourceUrl: 'https://www.instagram.com/reel/abc/',
      imageUrl: 'https://static.cdninstagram.com/rsrc.php/v4/yD/r/R0fBIMurK8v.png',
    } as any, 'user-1');
    expect(recipe.imageUrl).toBe('');
  });
  test('keeps real thumbnails', () => {
    const { recipe } = normalizeRecipePayload({
      title: 'x', sourceUrl: 'https://www.instagram.com/reel/abc/',
      imageUrl: 'https://scontent.cdninstagram.com/v/real.jpg',
    } as any, 'user-1');
    expect(recipe.imageUrl).toBe('https://scontent.cdninstagram.com/v/real.jpg');
  });
});
