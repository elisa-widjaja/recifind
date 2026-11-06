import { afterEach, describe, expect, it, vi } from 'vitest';

import { callGemini, callGeminiExtract } from './index';
import type { Env } from './index';

const svcDeps = {
  getAccessToken: async () => 'fake-token',
  getServiceAccount: async () => ({
    client_email: 'svc@example.com',
    private_key: 'fake-key',
    token_uri: 'https://oauth2.googleapis.com/token',
    project_id: 'proj-123'
  })
};

function geminiReturning(textBySequence: string[]) {
  let n = 0;
  return vi.fn(async () => ({
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: textBySequence[Math.min(n++, textBySequence.length - 1)] }] } }]
    })
  })) as unknown as typeof fetch;
}

describe('callGeminiExtract (retry on malformed JSON)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries once when the first response is malformed JSON and returns the valid retry', async () => {
    // First response reproduces the real residual: ingredients array closed with
    // a stray `"` instead of `]` — the `]`->`"` slip that still occurs under JSON mode.
    const malformed = '{ "ingredients": ["1 tsp salt"\n  ", "steps": [] }';
    const valid = '{ "ingredients": ["1 tsp salt"], "steps": ["mix"] }';
    const mockFetch = geminiReturning([malformed, valid]);

    const parsed = await callGeminiExtract({} as Env, 'prompt', { ...svcDeps, fetchImpl: mockFetch });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(parsed).toEqual({ ingredients: ['1 tsp salt'], steps: ['mix'] });
  });

  it('does not retry when the first response parses, even if arrays are empty', async () => {
    const mockFetch = geminiReturning(['{ "ingredients": [], "steps": [] }']);

    const parsed = await callGeminiExtract({} as Env, 'prompt', { ...svcDeps, fetchImpl: mockFetch });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(parsed).toEqual({ ingredients: [], steps: [] });
  });

  it('returns null when every attempt is malformed', async () => {
    const malformed = '{ "ingredients": ["x"\n  ", "steps": [] }';
    const mockFetch = geminiReturning([malformed]);

    const parsed = await callGeminiExtract({} as Env, 'prompt', { ...svcDeps, fetchImpl: mockFetch });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(parsed).toBeNull();
  });
});

describe('callGemini', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls the v1beta gemini-3.6-flash endpoint and returns parsed text', async () => {
    const prompt = 'format this recipe please';
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: ' { "title": "Test" } ' }]
            }
          }
        ]
      })
    })) as unknown as typeof fetch;

    const result = await callGemini(
      {} as Env,
      prompt,
      {
        fetchImpl: mockFetch,
        getAccessToken: async () => 'fake-token',
        getServiceAccount: async () => ({
          client_email: 'svc@example.com',
          private_key: 'fake-key',
          token_uri: 'https://oauth2.googleapis.com/token',
          project_id: 'proj-123'
        })
      }
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent'
    );
    expect(options).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer fake-token',
        'Content-Type': 'application/json',
        'X-Goog-User-Project': 'proj-123'
      })
    });
    const parsedBody = JSON.parse((options as RequestInit).body as string);
    expect(parsedBody.contents[0].parts[0].text).toBe(prompt);
    expect(parsedBody.generationConfig).toEqual({
      maxOutputTokens: 4096,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: 'minimal' }
    });
    expect(JSON.parse(result)).toEqual({ title: 'Test' });
  });

  it('requests structured JSON output via responseMimeType (Gemini JSON mode)', async () => {
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{}' }] } }]
      })
    })) as unknown as typeof fetch;

    await callGemini(
      {} as Env,
      'extract recipe',
      {
        fetchImpl: mockFetch,
        getAccessToken: async () => 'fake-token',
        getServiceAccount: async () => ({
          client_email: 'svc@example.com',
          private_key: 'fake-key',
          token_uri: 'https://oauth2.googleapis.com/token',
          project_id: 'proj-123'
        })
      }
    );

    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const parsedBody = JSON.parse((options as RequestInit).body as string);
    // JSON mode is what prevents the malformed-JSON failures (stray `]`->`"`,
    // hallucinated tokens) that silently dropped ingredients/steps on import.
    expect(parsedBody.generationConfig.responseMimeType).toBe('application/json');
  });

  it('includes a fileData part when videoUrl option is provided', async () => {
    const prompt = 'extract recipe from video';
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: { parts: [{ text: '{"ingredients":[]}' }] }
          }
        ]
      })
    })) as unknown as typeof fetch;

    await callGemini(
      {} as Env,
      prompt,
      {
        fetchImpl: mockFetch,
        getAccessToken: async () => 'fake-token',
        getServiceAccount: async () => ({
          client_email: 'svc@example.com',
          private_key: 'fake-key',
          token_uri: 'https://oauth2.googleapis.com/token',
          project_id: 'proj-123'
        }),
        videoUrl: 'https://www.youtube.com/watch?v=abc123',
      }
    );

    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const parsedBody = JSON.parse((options as RequestInit).body as string);
    expect(parsedBody.contents[0].parts).toHaveLength(2);
    expect(parsedBody.contents[0].parts[0]).toEqual({
      fileData: { fileUri: 'https://www.youtube.com/watch?v=abc123', mimeType: 'video/*' }
    });
    expect(parsedBody.contents[0].parts[1]).toEqual({ text: prompt });
  });
});

describe('callGemini billing/quota alert', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeKv() {
    const store = new Map<string, string>();
    return {
      store,
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
    };
  }

  function geminiFailing(status: number, body = '{"error":{"message":"Your prepayment credits are depleted."}}') {
    return vi.fn(async () => ({ ok: false, status, statusText: 'err', text: async () => body })) as unknown as typeof fetch;
  }

  function envWith(kv: ReturnType<typeof makeKv>) {
    return {
      GEMINI_API_KEY: 'k',
      RESEND_API_KEY: 'resend',
      ADMIN_EMAILS: 'owner@example.com, other@example.com',
      AI_PICKS_CACHE: kv,
    } as unknown as Env;
  }

  it('emails the first admin once per day per status on 402, and still throws', async () => {
    const resend = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{}' }));
    vi.stubGlobal('fetch', resend);
    const kv = makeKv();
    const env = envWith(kv);

    await expect(callGemini(env, 'p', { fetchImpl: geminiFailing(402) })).rejects.toThrow(/Gemini request failed/);
    await expect(callGemini(env, 'p', { fetchImpl: geminiFailing(402) })).rejects.toThrow(/Gemini request failed/);

    expect(resend).toHaveBeenCalledTimes(1);
    const [url, opts] = resend.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    const body = JSON.parse(opts.body as string);
    expect(body.to).toBe('owner@example.com');
    expect(body.subject).toMatch(/402/);
    expect(body.html).toMatch(/prepayment credits are depleted/);
  });

  it('does not alert on transient 500/503 errors', async () => {
    const resend = vi.fn();
    vi.stubGlobal('fetch', resend);
    const env = envWith(makeKv());

    await expect(callGemini(env, 'p', { fetchImpl: geminiFailing(503, 'overloaded') })).rejects.toThrow();
    expect(resend).not.toHaveBeenCalled();
  });

  it('never masks the Gemini error when the alert itself fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('resend down'); }));
    const kv = makeKv();
    kv.get.mockRejectedValue(new Error('kv down'));
    const env = envWith(kv);

    await expect(callGemini(env, 'p', { fetchImpl: geminiFailing(429) })).rejects.toThrow(/Gemini request failed/);
  });
});
