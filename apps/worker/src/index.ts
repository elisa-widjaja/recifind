// === [S03] Recipe share endpoint ===
import { handleShareRecipe } from './routes/share';
// === [/S03] ===
// === [S05] Device registration + push triggers ===
import { handleRegisterDevice, handleUnregisterDevice } from './routes/devices';
import { sendPushToUser } from './push/apns';
// === [/S05] ===
import { ensureEstimatedDuration } from './estimateDuration';
import { extractTikTokItemFromHtml, fetchTikTokItem } from './tiktok';
import { isGenericFacebookTitle, isGenericInstagramTitle, isPlaceholderSocialImage, looksLikeBrokenTitle } from './brokenDigest';
import {
  isCleanDiscoveryTitle,
  isCleanDiscoveryRow,
  fnv1a32,
  currentWeekIndex,
  normalizeSourceUrlForDedup,
} from './discoveryShared';
export { normalizeSourceUrlForDedup } from './discoveryShared';
import {
  buildProfile, reasonFor, pickRecommendations, PICKED_MIN_SAVES,
  type SaveRow, type CandidateRow,
} from './recommend';

const DEFAULT_PAGE_SIZE = 1000;
const MAX_PAGE_SIZE = 1000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB per preview upload.
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes.
const GEMINI_SCOPE = 'https://www.googleapis.com/auth/generative-language';
// gemini-2.5-flash 404s for new API keys ("no longer available to new users",
// 2026-08); 3.6-flash is the current stable Flash tier. NOTE: the GCP abuse-cap
// quota preference is scoped per model — re-scope it when changing this.
const GEMINI_MODEL = 'gemini-3.6-flash';
// The one UA Facebook answers post permalinks with the full page for.
const FACEBOOK_GOOGLEBOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

export interface Env {
  DB: D1Database;
  AI_PICKS_CACHE: KVNamespace;
  KV_RATE: KVNamespace;
  AUTH_ISSUER: string;
  AUTH_AUDIENCE: string;
  AUTH_JWKS_URL: string;
  DEV_API_KEY?: string;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  SUPABASE_STORAGE_BUCKET: string;
  SUPABASE_JWT_SECRET?: string;
  GEMINI_SERVICE_ACCOUNT_B64?: string;
  GEMINI_API_KEY?: string;
  // r.jina.ai reader-proxy auth. Jina 401s anonymous requests from
  // low-reputation ASNs (Cloudflare's included), which killed blog
  // text-inference; an authenticated request restores it.
  JINA_API_KEY?: string;
  RESEND_API_KEY?: string;
  // === [S05] APNs secrets ===
  APNS_AUTH_KEY_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_BUNDLE_ID?: string;
  APNS_HOST?: string;
  // === [/S05] ===
  ADMIN_EMAILS?: string;
  // Kill switch for the hourly nudge-email send. "false" pauses sending
  // (cron still runs admin-stats sync + user-counts cache). Any other value sends.
  NUDGE_EMAILS_ENABLED?: string;
  REFERRAL_PROMO_ENABLED?: string;
  // Percent (0-100) of nudge sends assigned the v2 hero email; rest get v1. "0" = all v1.
  NUDGE_V2_PCT?: string;
}

interface Recipe {
  id: string;
  userId: string;
  title: string;
  sourceUrl: string;
  imageUrl: string;
  imagePath?: string | null;
  mealTypes: string[];
  cuisines: string[];
  customTags: string[];
  ingredients: string[];
  steps: string[];
  durationMinutes: number | null;
  notes?: string;
  createdAt: string;
  updatedAt: string;
  previewImage?: ImageMetadata | null;
  sharedWithFriends?: boolean;
  provenance?: 'extracted' | 'inferred' | 'title-only' | null;
  // Content creator's display name/handle (e.g. "Kalejunkie"), backfilled
  // lazily by /public/oembed-author on recipe-detail views — never written by
  // the import flow. NULL = not yet resolved.
  creator?: string | null;
}

interface UserProfile {
  userId: string;
  email: string;
  displayName: string;
  createdAt: string;
  cookingFor: string | null;
  cuisinePrefs: string[];
  dietaryPrefs: string[];
  avatarUrl: string | null;
}


interface Friend {
  friendId: string;
  friendEmail: string;
  friendName: string;
  connectedAt: string;
}

interface NotificationItem {
  type: 'friend_request' | 'friend_accepted' | 'friend_cooked_recipe' | 'friend_saved_recipe' | 'friend_saved_your_recipe' | 'reward_granted';
  message: string;
  data: Record<string, string>;
  createdAt: string;
  read: boolean;
}


interface ImageMetadata {
  objectKey: string;
  contentType: string;
  size: number;
  source?: string | null;
  uploadedAt: string;
  publicUrl?: string | null;
}

interface PreviewImagePayload {
  data?: string;
  dataUrl?: string;
  contentType?: string;
  url?: string;
  filename?: string;
  remove?: boolean;
}

interface ParsedRecipeDetails {
  title: string;
  ingredients: string[];
  steps: string[];
  mealTypes: string[];
  cuisines: string[];
  durationMinutes: number | null;
  imageUrl: string;
}

interface AuthenticatedUser {
  userId: string;
  email?: string;
  claims: Record<string, unknown>;
}

interface NormalizedRecipePayload {
  recipe: Recipe;
  previewImagePayload: PreviewImagePayload | null;
}

interface ExtendedJsonWebKey extends JsonWebKey {
  kid?: string;
}

interface JwksCacheEntry {
  keys: ExtendedJsonWebKey[];
  expiresAt: number;
}

interface GeminiServiceAccount {
  client_email: string;
  private_key: string;
  token_uri: string;
  project_id?: string;
}

interface CallGeminiDeps {
  fetchImpl?: typeof fetch;
  getAccessToken?: (env: Env) => Promise<string>;
  getServiceAccount?: (env: Env) => Promise<GeminiServiceAccount>;
  videoUrl?: string;
  // Inline image for vision extraction (base64 bytes + mime type) — used by
  // facebookImageVision to transcribe recipe text printed in a post's image.
  imageInline?: { mimeType: string; data: string };
}

interface RecipeCollectionMeta {
  count: number;
  updatedAt: string;
  version: number;
}

const MAX_EXISTING_CONTEXT_CHARS = 2000;
const KNOWN_MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'dessert', 'appetizer', 'snack'];
const textEncoder = new TextEncoder();
const jwksCache = new Map<string, JwksCacheEntry>();
let geminiAccessTokenCache: { token: string; expiresAt: number } | null = null;
let geminiServiceAccountCache: GeminiServiceAccount | null = null;
let geminiSigningKey: CryptoKey | null = null;

class HttpError extends Error {
  status: number;
  details: Record<string, unknown>;

  constructor(status: number, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400'
};

const withCors = (headers: HeadersInit = {}) => ({ ...CORS_HEADERS, ...headers });

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: withCors({ 'Content-Type': 'application/json', ...headers })
  });

function makeEtag(value: string): string {
  return `"${value}"`;
}

function checkConditional(request: Request, etag: string, lastModified?: Date): Response | null {
  const ifNoneMatch = request.headers.get('If-None-Match');
  if (ifNoneMatch) {
    const tags = ifNoneMatch.split(',').map(t => t.trim());
    if (tags.includes(etag) || tags.includes('*')) {
      return new Response(null, { status: 304, headers: withCors({ 'ETag': etag }) });
    }
  }
  if (lastModified) {
    const ifModSince = request.headers.get('If-Modified-Since');
    if (ifModSince) {
      const clientDate = new Date(ifModSince).getTime();
      // Truncate to seconds for HTTP date comparison
      const serverDate = Math.floor(lastModified.getTime() / 1000) * 1000;
      if (!isNaN(clientDate) && serverDate <= clientDate) {
        return new Response(null, { status: 304, headers: withCors({ 'ETag': etag }) });
      }
    }
  }
  return null;
}

function cacheHeaders(opts: {
  visibility: 'public' | 'private';
  maxAge: number;
  etag: string;
  lastModified?: Date;
  immutable?: boolean;
}): Record<string, string> {
  const h: Record<string, string> = {};
  const parts = [opts.visibility, `max-age=${opts.maxAge}`];
  if (opts.immutable) parts.push('immutable');
  h['Cache-Control'] = parts.join(', ');
  h['ETag'] = opts.etag;
  if (opts.lastModified) {
    h['Last-Modified'] = opts.lastModified.toUTCString();
  }
  return h;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);

      // === [rebrand] 301 from old domain (path + query preserved) ===
      if (url.hostname === 'recifind.elisawidjaja.com') {
        const dest = new URL(url.pathname + url.search + url.hash, 'https://recifriend.com');
        return Response.redirect(dest.toString(), 301);
      }
      // === [/rebrand] ===

      if (request.method === 'OPTIONS') {
        return handleOptions();
      }

      if (request.method === 'GET' && url.pathname === '/health') {
        return new Response('ok', { headers: withCors() });
      }

      // Public endpoint to get recipe credit/author from source URL via oEmbed
      if (url.pathname === '/public/oembed-author' && request.method === 'GET') {
        return await handleOembedAuthor(url, env.DB);
      }

      // Public endpoint: headline usage count for the portfolio site. Excludes the
      // owner/test accounts so it matches the case-study figures. Cached at the edge
      // for an hour; the count is a single indexed COUNT(*) on D1.
      if (url.pathname === '/public/stats' && request.method === 'GET') {
        return await (async () => {
          const cache = caches.default;
          const cacheKey = new Request(url.origin + url.pathname, { method: 'GET' });
          const hit = await cache.match(cacheKey);
          if (hit) return hit;
          const placeholders = STATS_EXCLUDED_USER_IDS.map(() => '?').join(',');
          const row = await env.DB.prepare(
            `SELECT COUNT(*) AS n FROM recipes WHERE user_id NOT IN (${placeholders})`
          ).bind(...STATS_EXCLUDED_USER_IDS).first<{ n: number }>();
          const res = json(
            { recipesSaved: Number(row?.n ?? 0), asOf: new Date().toISOString() },
            200,
            { 'Cache-Control': 'public, max-age=3600' }
          );
          ctx.waitUntil(cache.put(cacheKey, res.clone()));
          return res;
        })();
      }

      // Public endpoint to get trending community recipes
      if (url.pathname === '/public/trending-recipes' && request.method === 'GET') {
        return await (async () => {
          const recipes = await getTrendingRecipes(env.DB);
          return json({ recipes }, 200, withCors());
        })();
      }

      // Public endpoint to get discovery feed (social media recipes)
      if (url.pathname === '/public/discover' && request.method === 'GET') {
        return await (async () => {
          const recipes = await getPublicDiscover(env.DB);
          return json({ recipes }, 200, withCors());
        })();
      }

      // Public endpoint to search all public recipes (title + ingredients + tags)
      if (url.pathname === '/public/search' && request.method === 'GET') {
        return await (async () => {
          const q = url.searchParams.get('q') || '';
          const recipes = await searchPublicRecipes(env.DB, q);
          return json({ recipes }, 200, withCors());
        })();
      }

      // Public endpoint to get editor's pick recipes
      if (url.pathname === '/public/editors-pick' && request.method === 'GET') {
        return await (async () => {
          const recipes = await getEditorsPick(env.DB);
          return json({ recipes }, 200, withCors());
        })();
      }

      if (url.pathname === '/public/ai-picks' && request.method === 'GET') {
        return await (async () => {
          const prefs = {
            mealTypes: url.searchParams.get('meal_types') || undefined,
            diet: url.searchParams.get('diet') || undefined,
            skill: url.searchParams.get('skill') || undefined,
            cuisine: url.searchParams.get('cuisine') || undefined,
            cookingFor: url.searchParams.get('cooking_for') || undefined,
          };
          const picks = await getAiPicks(env.DB, env.AI_PICKS_CACHE, callGemini, env, prefs);
          return json({ picks }, 200, withCors());
        })();
      }

      // Public endpoint to submit user feedback
      if (url.pathname === '/feedback' && request.method === 'POST') {
        const body = await request.json() as { message?: string; senderEmail?: string };
        if (!body.message || typeof body.message !== 'string' || !body.message.trim()) {
          return json({ error: 'Message is required' }, 400, withCors());
        }
        const message = body.message.trim().slice(0, 2000);
        const senderEmail = typeof body.senderEmail === 'string' ? body.senderEmail.trim() : '';
        const replyLine = senderEmail ? `<p style="margin: 0 0 8px; color: #555;"><strong>Reply to:</strong> ${senderEmail}</p>` : '';
        await sendEmailNotification(
          env,
          'elisa.widjaja@gmail.com',
          'New ReciFriend feedback',
          `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
            <h2 style="margin: 0 0 16px; font-size: 20px; color: #1a1a1a;">New feedback</h2>
            ${replyLine}
            <p style="margin: 0; font-size: 16px; line-height: 1.6; color: #333; white-space: pre-wrap;">${message.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
          </div>`
        );
        return json({ ok: true }, 200, withCors());
      }

      // Unsubscribe from emails
      if (url.pathname === '/unsubscribe' && request.method === 'GET') {
        return await (async () => {
          const userId = url.searchParams.get('userId');
          const token = url.searchParams.get('token');
          if (!userId || !token) {
            return new Response('Invalid unsubscribe link.', { status: 400, headers: { 'Content-Type': 'text/html' } });
          }
          const secret = env.DEV_API_KEY;
          if (!secret) throw new HttpError(500, 'Server misconfiguration: missing signing key');
          const expected = await computeHmac(secret, userId);
          if (token !== expected) {
            return new Response('Invalid unsubscribe link.', { status: 403, headers: { 'Content-Type': 'text/html' } });
          }
          await env.DB.prepare('UPDATE profiles SET email_opt_out = 1 WHERE user_id = ?').bind(userId).run();
          return new Response(
            '<html><body style="font-family:sans-serif;text-align:center;padding:60px;"><h2>You\'ve been unsubscribed</h2><p>You won\'t receive any more emails from ReciFriend.</p></body></html>',
            { status: 200, headers: { 'Content-Type': 'text/html' } }
          );
        })();
      }

      // Public endpoint to get shared recipe by token (no auth required)
      const shareTokenMatch = url.pathname.match(/^\/public\/share\/([^/]+)$/);
      if (shareTokenMatch && request.method === 'GET') {
        const shareToken = decodeURIComponent(shareTokenMatch[1]);
        return await handleGetSharedRecipe(request, env, shareToken);
      }

      // Public endpoint to get a recipe by userId + recipeId (used by OG tag middleware)
      const publicRecipeMatch = url.pathname.match(/^\/public\/recipe\/([^/]+)\/([^/]+)$/);
      if (publicRecipeMatch && request.method === 'GET') {
        return await (async () => {
          const userId = decodeURIComponent(publicRecipeMatch[1]);
          const recipeId = decodeURIComponent(publicRecipeMatch[2]);
          const row = await env.DB.prepare(
            `SELECT id, title, source_url, image_url, ingredients, steps, custom_tags FROM recipes WHERE user_id = ? AND id = ? AND hidden_at IS NULL`
          ).bind(userId, recipeId).first<Record<string, unknown>>();
          if (!row) return json({ error: 'Not found' }, 404, withCors());
          return json({
            id: String(row.id),
            title: String(row.title),
            sourceUrl: String(row.source_url),
            imageUrl: String(row.image_url),
            ingredients: JSON.parse(String(row.ingredients || '[]')),
            steps: JSON.parse(String(row.steps || '[]')),
            customTags: JSON.parse(String(row.custom_tags || '[]')),
          }, 200, withCors());
        })();
      }

      const isImageRequest = /^\/images\/[^/]+$/.test(url.pathname);
      // /recipes/parse is intentionally unauthenticated so the iOS share
      // extension can fetch a preview before the user has signed in. Only
      // returns og/oEmbed title+image — no user-specific data.
      const isPublicParse = url.pathname === '/recipes/parse' && request.method === 'POST';
      const requiresAuth = !isImageRequest && !isPublicParse;

      const user = requiresAuth ? await authenticateRequest(request, env) : await authenticateRequestOptional(request, env);

      // Admin routes — gated by ADMIN_EMAILS check inside each handler.
      if (url.pathname === '/admin/me' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminMe } = await import('./routes/admin');
        return await handleAdminMe({ user, adminEmails: env.ADMIN_EMAILS });
      }

      if (url.pathname === '/admin/users' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminUsersList } = await import('./routes/admin');
        return await handleAdminUsersList({ env, user, adminEmails: env.ADMIN_EMAILS, url });
      }

      if (url.pathname === '/admin/users/counts' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminUserCounts } = await import('./routes/admin');
        return await handleAdminUserCounts({ env, user, adminEmails: env.ADMIN_EMAILS });
      }

      const adminUserDrilldownMatch = url.pathname.match(/^\/admin\/users\/([^/]+)$/);
      if (adminUserDrilldownMatch && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminUserDrilldown } = await import('./routes/admin');
        return await handleAdminUserDrilldown({
          env, user, adminEmails: env.ADMIN_EMAILS, userId: adminUserDrilldownMatch[1],
        });
      }

      const adminEditUserMatch = url.pathname.match(/^\/admin\/users\/([^/]+)$/);
      if (adminEditUserMatch && request.method === 'PATCH') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminEditUser } = await import('./routes/admin');
        const body = await request.json() as { display_name?: string };
        return await handleAdminEditUser({
          env, user, adminEmails: env.ADMIN_EMAILS, userId: adminEditUserMatch[1], body,
        });
      }

      const adminDeleteUserMatch = url.pathname.match(/^\/admin\/users\/([^/]+)$/);
      if (adminDeleteUserMatch && request.method === 'DELETE') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminSoftDelete } = await import('./routes/admin');
        return await handleAdminSoftDelete({
          env, user, adminEmails: env.ADMIN_EMAILS, userId: adminDeleteUserMatch[1],
        });
      }

      const adminResendMatch = url.pathname.match(/^\/admin\/users\/([^/]+)\/resend-invite$/);
      if (adminResendMatch && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminResendInvite } = await import('./routes/admin');
        const body = await request.json() as { inviteId: string };
        return await handleAdminResendInvite({
          env, user, adminEmails: env.ADMIN_EMAILS, userId: adminResendMatch[1], body,
        });
      }

      const adminForceAcceptMatch = url.pathname.match(/^\/admin\/users\/([^/]+)\/force-accept$/);
      if (adminForceAcceptMatch && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminForceAccept } = await import('./routes/admin');
        const body = await request.json() as { inviteId: string };
        return await handleAdminForceAccept({
          env, user, adminEmails: env.ADMIN_EMAILS, userId: adminForceAcceptMatch[1], body,
        });
      }

      if (url.pathname === '/admin/recipes/search' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminSearchRecipes } = await import('./routes/admin');
        return await handleAdminSearchRecipes({ env, user, adminEmails: env.ADMIN_EMAILS, url });
      }

      const adminHideRecipeMatch = url.pathname.match(/^\/admin\/recipes\/([^/]+)\/hide$/);
      if (adminHideRecipeMatch && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminHideRecipe } = await import('./routes/admin');
        const body = await request.json().catch(() => ({}));
        return await handleAdminHideRecipe({
          env, user, adminEmails: env.ADMIN_EMAILS, recipeId: adminHideRecipeMatch[1], body,
        });
      }

      const adminUnhideRecipeMatch = url.pathname.match(/^\/admin\/recipes\/([^/]+)\/unhide$/);
      if (adminUnhideRecipeMatch && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminUnhideRecipe } = await import('./routes/admin');
        return await handleAdminUnhideRecipe({
          env, user, adminEmails: env.ADMIN_EMAILS, recipeId: adminUnhideRecipeMatch[1],
        });
      }

      const adminMagicLinkMatch = url.pathname.match(/^\/admin\/users\/([^/]+)\/magic-link$/);
      if (adminMagicLinkMatch && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminMagicLink } = await import('./routes/admin');
        return await handleAdminMagicLink({
          env, user, adminEmails: env.ADMIN_EMAILS, userId: adminMagicLinkMatch[1],
        });
      }

      if (url.pathname === '/admin/test-nudge-email' && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleTestNudgeEmail } = await import('./routes/admin');
        return await handleTestNudgeEmail({ env, user, adminEmails: env.ADMIN_EMAILS, request });
      }

      // Dev-only fetch probe: shows how an external host answers ONE request
      // (status + location + og:url) from the worker's datacenter vantage,
      // where redirect behavior differs from residential IPs (e.g. FB login
      // loops). Gated to DEV_API_KEY callers. Removable once fb.watch
      // resolution is settled.
      if (url.pathname === '/admin/fetch-probe' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        if (user.userId !== 'dev-user') throw new HttpError(403, 'DEV_API_KEY required');
        const body = await request.json() as { url?: string; ua?: string; method?: string };
        if (!body.url || !/^https:\/\/(r\.jina\.ai\/https:\/\/)?([a-z0-9-]+\.)*(facebook\.com|fb\.watch)\//i.test(body.url)) {
          throw new HttpError(400, 'url must be a facebook.com or fb.watch https URL (optionally via r.jina.ai)');
        }
        const uas: Record<string, string> = {
          iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
          googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
          bot: 'Mozilla/5.0 (compatible; RecipeBot/1.0)',
        };
        const method = body.method === 'GET' ? 'GET' : 'HEAD';
        const resp = await fetch(body.url, {
          method,
          redirect: 'manual',
          headers: { 'User-Agent': uas[body.ua ?? 'iphone'] ?? uas.iphone },
        });
        let ogUrl: string | null = null;
        let htmlBytes = 0;
        let bodyHead: string | null = null;
        if (method === 'GET' && resp.ok) {
          const html = await resp.text();
          htmlBytes = html.length;
          ogUrl = extractMetaContent(html, 'property', 'og:url');
          bodyHead = html.slice(0, 600);
        }
        return json({ status: resp.status, location: resp.headers.get('location'), ogUrl, htmlBytes, bodyHead });
      }

      // Dev-only push tester. Bypasses friend/canView checks so we can verify
      // APNs end-to-end without setting up a real share. Gated to DEV_API_KEY
      // callers only (user.userId === 'dev-user'). Removable once push is
      // confirmed working.
      if (url.pathname === '/admin/push-test' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        if (user.userId !== 'dev-user') throw new HttpError(403, 'DEV_API_KEY required');
        const body = await request.json() as { user_id?: string; title?: string; body?: string; deep_link?: string };
        if (!body.user_id || typeof body.user_id !== 'string') {
          throw new HttpError(400, 'user_id required');
        }
        const tokenCheck = await env.DB.prepare(
          'SELECT COUNT(*) AS n FROM device_tokens WHERE user_id = ?'
        ).bind(body.user_id).first<{ n: number }>();
        const tokenCount = Number(tokenCheck?.n ?? 0);
        if (tokenCount === 0) {
          return json({ ok: false, tokenCount: 0, message: 'No device tokens registered for this user.' }, 200, withCors());
        }
        try {
          const results = await sendPushToUser(env as any, body.user_id, {
            title: body.title || 'ReciFriend',
            body: body.body || 'Test push',
            deepLink: body.deep_link || 'https://recifriend.com/recipes',
          });
          return json({ ok: true, tokenCount, results }, 200, withCors());
        } catch (e) {
          return json({ ok: false, tokenCount, error: (e as Error).message }, 500, withCors());
        }
      }

      // One-shot backfill: re-host stale external image_urls onto Supabase.
      // Body: { dryRun?: boolean, batchSize?: number, hostnames?: string[] }.
      // Idempotent and batched — call repeatedly until totalRemaining hits 0.
      if (url.pathname === '/admin/migrate-images' && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await handleAdminMigrateImages(request, env, user);
      }

      // Admin re-enrich: re-run the enrichment chain on any user's recipe to
      // replace stale/hallucinated content. Reuses the owner-scoped handler.
      const adminReEnrichMatch = url.pathname.match(/^\/admin\/recipes\/([^/]+)\/re-enrich$/);
      if (adminReEnrichMatch && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const targetId = decodeURIComponent(adminReEnrichMatch[1]);
        // Optional body: { caption } lets an admin paste a Facebook reel's full
        // caption (which the worker can't fetch itself, being login-walled from
        // FB on datacenter IPs) so Gemini can extract its content. Body is
        // optional — existing no-body callers still work.
        const adminReEnrichBody = await readJsonBody(request).catch(() => ({} as Record<string, any>));
        const adminCaption = typeof adminReEnrichBody.caption === 'string' ? adminReEnrichBody.caption : undefined;
        return await handleAdminReEnrichRecipe(env, user, targetId, undefined, adminCaption);
      }

      if (url.pathname === '/admin/metrics/timeseries' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminMetricsTimeseries } = await import('./routes/admin');
        return await handleAdminMetricsTimeseries({ env, user, adminEmails: env.ADMIN_EMAILS, url });
      }

      if (url.pathname === '/admin/metrics/seed-conversions' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminSeedConversions } = await import('./routes/admin');
        return await handleAdminSeedConversions({
          env, user, adminEmails: env.ADMIN_EMAILS, url, seeds: SEEDED_SUGGESTIONS,
        });
      }

      if (url.pathname === '/admin/nudge/requeue' && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminNudgeRequeue } = await import('./routes/admin');
        return await handleAdminNudgeRequeue({ env, user, adminEmails: env.ADMIN_EMAILS, url });
      }

      if (url.pathname === '/admin/metrics/picked-feedback' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminPickedFeedback } = await import('./routes/admin');
        return await handleAdminPickedFeedback({ env, user, adminEmails: env.ADMIN_EMAILS, url });
      }

      if (url.pathname === '/admin/metrics/nudge-ab' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminNudgeAb } = await import('./routes/admin');
        return await handleAdminNudgeAb({ env, user, adminEmails: env.ADMIN_EMAILS, url });
      }

      if (url.pathname === '/admin/audit-log' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        const { handleAdminAuditLog } = await import('./routes/admin');
        return await handleAdminAuditLog({ env, user, adminEmails: env.ADMIN_EMAILS, url });
      }

      if (url.pathname === '/recipes' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await handleListRecipes(request, url, env, user);
      }

      if (url.pathname === '/recipes/count' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await handleRecipeCount(request, env, user);
      }

      if (url.pathname === '/recipes/picked-for-you' && request.method === 'GET') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await (async () => {
          const result = await getPickedForYou(env.DB, env.AI_PICKS_CACHE, user.userId);
          return json(result, 200, withCors());
        })();
      }

      if (url.pathname === '/recipes/picked-for-you/feedback' && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await handlePickedFeedback(request, env, user);
      }

      if (url.pathname === '/recipes' && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await handleCreateRecipe(request, env, ctx, user);
      }

      if (url.pathname === '/recipes/enrich' && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await handleEnrichRecipe(request, env);
      }

      if (url.pathname === '/recipes/parse' && request.method === 'POST') {
        // Public: parse takes only a sourceUrl and returns og/oEmbed title+image.
        // No user-specific data written or read. Needed so the iOS share extension
        // can fetch a preview before the user has signed in on this device.
        return await handleParseRecipe(request, env, ctx);
      }

      if (url.pathname === '/recipes/og-image' && request.method === 'POST') {
        if (!user) {
          throw new HttpError(401, 'Missing Authorization header');
        }
        return await handleGetOgImage(request);
      }

      const recipeMatch = url.pathname.match(/^\/recipes\/([^/]+)$/);
      // === [S03] Recipe share endpoint ===
      // POST /recipes/:id/share — C1 share API (sends recipe to friends)
      const shareMatch = url.pathname.match(/^\/recipes\/([^/]+)\/share$/);
      if (shareMatch && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const recipeId = decodeURIComponent(shareMatch[1]);
        const body = await request.json() as { recipient_user_ids?: unknown };
        return await handleShareRecipe({ env, sharerId: user.userId, recipeId, body: body as any });
      }

      // Legacy token-based shareable link (restored after Story 03 repurposed the old path)
      const shareLinkMatch = url.pathname.match(/^\/recipes\/([^/]+)\/share-link$/);
      if (shareLinkMatch && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Unauthorized');
        const recipeId = decodeURIComponent(shareLinkMatch[1]);
        return await handleCreateShareLink({ env, user, recipeId });
      }
      // === [/S03] ===

      // === [S05] Device registration + push triggers ===
      if (url.pathname === '/devices/register') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const body = await request.json() as { apns_token?: unknown };
        if (request.method === 'POST') {
          return await handleRegisterDevice({ env, userId: user.userId, body: body as any });
        }
        if (request.method === 'DELETE') {
          return await handleUnregisterDevice({ env, userId: user.userId, body: body as any });
        }
      }
      // === [/S05] ===

      // Log cook event
      const cookMatch = url.pathname.match(/^\/recipes\/([^/]+)\/cook$/);
      if (cookMatch && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Unauthorized');
        return await (async () => {
          const recipeId = decodeURIComponent(cookMatch[1]);
          await logCookEvent(env.DB, user.userId, recipeId);
          // Privacy gate: only fan out friend_cooked_recipe notifications
          // when the recipe is public. Private cooks stay invisible to
          // friends — parallel to handleCreateRecipe's friend_saved_recipe
          // gate (line ~1991) and getFriendsRecentlySaved's WHERE clause.
          const recipe = await env.DB.prepare(
            `SELECT title, shared_with_friends FROM recipes WHERE user_id = ? AND id = ?`
          ).bind(user.userId, recipeId).first() as { title?: string; shared_with_friends?: number } | null;
          if (recipe && recipe.shared_with_friends === 1) {
            const friends = await env.DB.prepare(`SELECT friend_id FROM friends WHERE user_id = ?`).bind(user.userId).all();
            const recipeName = recipe.title || 'a recipe';
            const profile = await env.DB.prepare(`SELECT display_name FROM profiles WHERE user_id = ? AND deleted_at IS NULL`).bind(user.userId).first() as { display_name?: string } | null;
            const cookerName = profile?.display_name || 'Someone';
            // Use the existing addNotification helper — it handles the 50-row trim side-effect
            for (const f of (friends.results as Array<{ friend_id: string }>)) {
              await addNotification(env, f.friend_id as unknown as string, {
                type: 'friend_cooked_recipe',
                message: `${cookerName} cooked ${recipeName} 🍳`,
                data: { cookerId: user.userId, recipeId, friendName: cookerName },
                createdAt: new Date().toISOString(),
              });
            }
          }
          return json({ ok: true }, 200, withCors());
        })();
      }

      // Must precede the generic `recipeMatch` block below. recipeMatch's regex
      // rejects slashes in the id, so ordering is technically safe either way —
      // explicit ordering avoids future ambiguity if that regex ever loosens.
      const reEnrichMatch = url.pathname.match(/^\/recipes\/([^/]+)\/re-enrich$/);
      if (reEnrichMatch && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const recipeId = decodeURIComponent(reEnrichMatch[1]);
        return await handleReEnrichRecipe(env, user, recipeId);
      }

      // List the current user's favorited recipe ids. The frontend uses
      // this to seed localStorage from the server on cold start so the
      // favorite set is canonical across browsers / devices / origins
      // (recifriend.com, dev.recifriend.com, iOS WebView all share state).
      if (url.pathname === '/recipes/favorites' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await (async () => {
          const rows = await env.DB.prepare(
            'SELECT id FROM recipes WHERE user_id = ? AND is_favorite = 1'
          ).bind(user.userId).all();
          const ids = (rows.results as Array<Record<string, unknown>>).map(r => String(r.id));
          return json({ ids }, 200, withCors());
        })();
      }

      // Bulk favorites sync — ADDITIVE: marks the given recipe ids as
      // favorited for this user. Does NOT clear any existing favorites,
      // because the frontend calls this on every cold start and a clean
      // browser would otherwise wipe the server-side set (regression bug
      // observed 2026-05-13). Unfavoriting happens via the per-recipe
      // DELETE endpoint below.
      if (url.pathname === '/recipes/favorites/sync' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await (async () => {
          const body = await readJsonBody(request) as { ids?: unknown };
          const rawIds = Array.isArray(body.ids) ? body.ids : [];
          const ids = rawIds
            .filter((v): v is string => typeof v === 'string' && v.length > 0);
          if (ids.length === 0) {
            return json({ ok: true, favoriteCount: 0, note: 'no-op (empty list)' }, 200, withCors());
          }
          const placeholders = ids.map(() => '?').join(', ');
          await env.DB.prepare(
            `UPDATE recipes SET is_favorite = 1 WHERE user_id = ? AND id IN (${placeholders})`
          ).bind(user.userId, ...ids).run();
          return json({ ok: true, favoriteCount: ids.length }, 200, withCors());
        })();
      }

      // Per-recipe favorite toggle. POST = favorite, DELETE = unfavorite.
      const favoriteMatch = url.pathname.match(/^\/recipes\/([^/]+)\/favorite$/);
      if (favoriteMatch && (request.method === 'POST' || request.method === 'DELETE')) {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await (async () => {
          const recipeId = decodeURIComponent(favoriteMatch[1]);
          const isFavorite = request.method === 'POST' ? 1 : 0;
          await env.DB.prepare(
            'UPDATE recipes SET is_favorite = ? WHERE user_id = ? AND id = ?'
          ).bind(isFavorite, user.userId, recipeId).run();
          return new Response(null, { status: 204, headers: withCors() });
        })();
      }

      if (recipeMatch) {
        const recipeId = decodeURIComponent(recipeMatch[1]);
        if (request.method === 'GET') {
          if (!user) {
            throw new HttpError(401, 'Missing Authorization header');
          }
          return await handleGetRecipe(request, env, user, recipeId);
        }
        if (request.method === 'PUT' || request.method === 'PATCH') {
          if (!user) {
            throw new HttpError(401, 'Missing Authorization header');
          }
          return await handleUpdateRecipe(request, env, user, recipeId);
        }
        if (request.method === 'DELETE') {
          if (!user) {
            throw new HttpError(401, 'Missing Authorization header');
          }
          return await handleDeleteRecipe(env, user, recipeId);
        }
        return methodNotAllowed(['GET', 'PUT', 'PATCH', 'DELETE']);
      }

      // ── Profile routes ─────────────────────────────────────────────
      if (url.pathname === '/profile' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleGetProfile(env, user);
      }
      if (url.pathname === '/profile' && request.method === 'PATCH') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleUpdateProfile(request, env, user);
      }
      if (url.pathname === '/profile' && request.method === 'DELETE') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        // User-initiated "delete my account" — MUST stay a full hard delete.
        return await handleDeleteAccount(env, user, 'hard');
      }
      if (url.pathname === '/profile/avatar' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleUploadAvatar(request, env, user);
      }
      if (url.pathname === '/profile/avatar' && request.method === 'DELETE') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleDeleteAvatar(env, user);
      }

      // ── Friends routes ─────────────────────────────────────────────
      if (url.pathname === '/friends' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleListFriends(env, user);
      }
      if (url.pathname === '/friends/requests' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleListFriendRequests(env, user);
      }
      if (url.pathname === '/friends/request' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleSendFriendRequest(request, env, user, ctx);
      }
      if (url.pathname === '/friends/requests/sent' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleListSentFriendRequests(env, user);
      }
      if (url.pathname === '/friends/invites/sent' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleListSentInvites(env, user);
      }
      if (url.pathname === '/friends/accept-invite' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleAcceptInvite(request, env, user, ctx);
      }
      if (url.pathname === '/friends/check-invites' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleCheckInvites(env, user, ctx);
      }
      if (url.pathname === '/friends/open-invite' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleGetOpenInvite(env, user);
      }
      if (url.pathname === '/friends/open-invite' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleCreateOpenInvite(request, env, user);
      }
      if (url.pathname === '/friends/open-invite/regenerate' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleRegenerateOpenInvite(request, env, user);
      }
      if (url.pathname === '/friends/accept-open-invite' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleAcceptOpenInvite(request, env, user);
      }
      if (url.pathname === '/friends/referral-progress' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await (async () => {
          const { getReferralProgress } = await import('./referrals');
          return json(await getReferralProgress(env, user.userId));
        })();
      }
      if (url.pathname === '/friends/referral-dialog-event' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await (async () => {
          const body = await request.json().catch(() => ({})) as { event?: string };
          if (body.event !== 'shown' && body.event !== 'acted') {
            throw new HttpError(400, 'Invalid event');
          }
          const { recordReferralDialogEvent } = await import('./referrals');
          await recordReferralDialogEvent(env, user.userId, body.event);
          return json({ ok: true });
        })();
      }
      const cancelInviteMatch = url.pathname.match(/^\/friends\/invites\/([^/]+)$/);
      if (cancelInviteMatch && request.method === 'DELETE') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const inviteId = decodeURIComponent(cancelInviteMatch[1]);
        return await handleCancelInvite(env, user, inviteId);
      }
      if (url.pathname === '/friends/notifications' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleGetNotifications(env, user);
      }
      if (url.pathname === '/friends/notifications/read' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleMarkNotificationsRead(env, user);
      }
      if (url.pathname === '/friends/activity' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Unauthorized');
        return await (async () => {
          const activity = await getFriendActivity(env.DB, user.userId);
          return json({ activity }, 200, withCors());
        })();
      }
      if (url.pathname === '/friends/recently-saved' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Unauthorized');
        return await (async () => {
          const items = await getFriendsRecentlySaved(env.DB, user.userId);
          return json({ items }, 200, withCors());
        })();
      }
      // === [S03] Recipe share endpoint ===
      if (url.pathname === '/friends/recently-shared' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Unauthorized');
        return await (async () => {
          const items = await getFriendsRecentlyShared(env.DB, user.userId);
          return json({ items }, 200, withCors());
        })();
      }
      // === [/S03] ===
      // GET /friends/suggestions — People you may know
      if (url.pathname === '/friends/suggestions' && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await (async () => {
          const suggestions = await handleFriendSuggestions(env.DB, user.userId);
          return json(suggestions, 200, withCors());
        })();
      }

      // POST /friends/suggestions/dismiss — permanently hide a suggestion.
      // Inserts (current user, target) into dismissed_suggestions; the
      // suggestion query filters that set out, so the card never returns.
      if (url.pathname === '/friends/suggestions/dismiss' && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        return await handleDismissSuggestion(request, env, user);
      }
      const cancelSentMatch = url.pathname.match(/^\/friends\/requests\/sent\/([^/]+)\/cancel$/);
      if (cancelSentMatch && request.method === 'DELETE') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const toUserId = decodeURIComponent(cancelSentMatch[1]);
        return await handleCancelSentFriendRequest(env, user, toUserId);
      }
      const friendRequestActionMatch = url.pathname.match(/^\/friends\/requests\/([^/]+)\/(accept|decline)$/);
      if (friendRequestActionMatch) {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const fromUserId = decodeURIComponent(friendRequestActionMatch[1]);
        if (friendRequestActionMatch[2] === 'accept' && request.method === 'POST') {
          return await handleAcceptFriendRequest(request, env, user, fromUserId, ctx);
        }
        if (friendRequestActionMatch[2] === 'decline' && request.method === 'DELETE') {
          return await handleDeclineFriendRequest(env, user, fromUserId);
        }
      }
      const friendRecipesMatch = url.pathname.match(/^\/friends\/([^/]+)\/recipes$/);
      if (friendRecipesMatch && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const friendId = decodeURIComponent(friendRecipesMatch[1]);
        return await handleGetFriendRecipes(request, env, user, friendId);
      }

      // GET /users/:id/recipes — preview a non-friend's shared recipes.
      // Used by the "Suggested friends" suggestion cards: tap a suggestion
      // to peek at their shared recipes before deciding to send a friend
      // request. Returns the same `shared_with_friends = 1` set as the friends
      // endpoint but without the friendship check, since that flag is the
      // public-share flag (see isPublic = Boolean(recipe.sharedWithFriends)).
      const userRecipesMatch = url.pathname.match(/^\/users\/([^/]+)\/recipes$/);
      if (userRecipesMatch && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const targetId = decodeURIComponent(userRecipesMatch[1]);
        return await handleGetUserSharedRecipes(request, env, user, targetId);
      }

      // GET /users/:id/friend-view-stats — recipe count, friend count, and the
      // friends list (full for friends, mutuals only otherwise) for the Friend Drawer tabs.
      const friendViewStatsMatch = url.pathname.match(/^\/users\/([^/]+)\/friend-view-stats$/);
      if (friendViewStatsMatch && request.method === 'GET') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const targetId = decodeURIComponent(friendViewStatsMatch[1]);
        const stats = await handleFriendViewStats(env.DB, user.userId, targetId);
        return json(stats, 200, withCors());
      }

      const friendRecipeShareMatch = url.pathname.match(/^\/friends\/([^/]+)\/recipes\/([^/]+)\/share$/);
      if (friendRecipeShareMatch && request.method === 'POST') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const friendId = decodeURIComponent(friendRecipeShareMatch[1]);
        const recipeId = decodeURIComponent(friendRecipeShareMatch[2]);
        return await handleCreateFriendShareLink(env, friendId, recipeId);
      }
      const friendMatch = url.pathname.match(/^\/friends\/([^/]+)$/);
      if (friendMatch && request.method === 'DELETE') {
        if (!user) throw new HttpError(401, 'Missing Authorization header');
        const friendId = decodeURIComponent(friendMatch[1]);
        return await handleRemoveFriend(env, user, friendId);
      }

      const imageMatch = url.pathname.match(/^\/images\/([^/]+)$/);
      if (imageMatch && request.method === 'GET') {
        const recipeId = decodeURIComponent(imageMatch[1]);
        return await handleImageRequest(request, url, env, user, recipeId);
      }

      return json({ error: 'Not Found' }, 404);
    } catch (error) {
      console.error('Top-level worker error:', error);
      try {
        return handleError(error);
      } catch (innerError) {
        console.error('handleError itself failed:', innerError);
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
          status: 500,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
        });
      }
    }
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // Refresh denormalized admin user stats (isolated so a failure never blocks nudges).
    try {
      const { syncAdminUserStats } = await import('./routes/admin');
      const result = await syncAdminUserStats(env);
      console.log('[cron] syncAdminUserStats done', result);
    } catch (err) {
      console.error('[cron] syncAdminUserStats failed', err);
    }

    // Cache the global Users-page counts off the freshly-synced stats (isolated
    // so a failure never blocks the sync above or the nudges below).
    try {
      const { computeUserCounts, USER_COUNTS_KV_KEY, USER_COUNTS_TTL } = await import('./routes/admin');
      const counts = await computeUserCounts(env);
      await env.AI_PICKS_CACHE.put(USER_COUNTS_KV_KEY, JSON.stringify(counts), { expirationTtl: USER_COUNTS_TTL });
      console.log('[cron] user counts cached', { total: counts.total });
    } catch (err) {
      console.error('[cron] user counts cache failed', err);
    }

    // Daily digest of broken Facebook imports (generic/empty title or no image).
    // Isolated + read-only; internally gated to fire ~once/day. Placed BEFORE the
    // nudge kill-switch return below so it runs even while nudges are paused.
    try {
      const { runBrokenRecipeDigest } = await import('./brokenDigest');
      const result = await runBrokenRecipeDigest(env);
      console.log('[cron] brokenRecipeDigest', result);
    } catch (err) {
      console.error('[cron] brokenRecipeDigest failed', err);
    }

    // Founding Chef referral rewards + solo-user promo nudge. Isolated so a
    // failure never blocks nudges; internally gated to the 17:00 UTC tick.
    // See docs/superpowers/specs/2026-08-14-founding-chef-referral-program-design.md
    try {
      const { runReferralRewards, isRewardTick } = await import('./referrals');
      if (isRewardTick(new Date(event.scheduledTime))) {
        const result = await runReferralRewards(env, new Date(event.scheduledTime));
        console.log('[cron] referralRewards', result);
      }
    } catch (err) {
      console.error('[cron] referralRewards failed', err);
    }

    // Kill switch: pause nudge-email sending while leaving the rest of the cron running.
    // Flip via NUDGE_EMAILS_ENABLED in wrangler.toml [vars]; "false" = paused.
    if (env.NUDGE_EMAILS_ENABLED === 'false') {
      console.log('[cron] nudge emails paused (NUDGE_EMAILS_ENABLED=false)');
      return;
    }

    // Send window: the cron runs hourly (admin-stats/user-counts/digest above run
    // every tick), but nudges only go out on the 16:00 UTC tick (~9am PT / 12pm ET),
    // just ahead of the observed engagement peak (activity analysis 2026-06-30).
    const NUDGE_SEND_HOUR_UTC = 16;
    if (new Date(event.scheduledTime).getUTCHours() !== NUDGE_SEND_HOUR_UTC) {
      console.log('[cron] nudge send skipped (outside 16:00 UTC window)');
      return;
    }

    // User-independent pieces, fetched once for the whole batch. The founder
    // card (profile card + CTA) and the v2 hero/shelf are identical across
    // recipients; only v1's Recommended grid is personalized per user below.
    const founderProfile = await getFounderProfile(env.DB);
    const nudgeHero = await getNudgeHero(env.DB);
    const founderShelf = await getFounderShelf(env.DB, nudgeHero?.id ?? '', 6);
    const v1FounderCard = buildFounderCardHtml({ ...founderProfile, body: NUDGE_V1_FOUNDER_BODY });
    const v2FounderCard = buildFounderCardHtml({ ...founderProfile, body: NUDGE_V2_FOUNDER_BODY });

    const now = new Date().toISOString();
    const BATCH_SIZE = 20;

    // Find due nudge emails
    const rows = await env.DB.prepare(
      `SELECT n.user_id, n.email, n.display_name
       FROM nudge_emails n
       JOIN profiles p ON p.user_id = n.user_id
       WHERE n.send_after <= ? AND n.sent = 0 AND p.email_opt_out = 0
         AND p.deleted_at IS NULL
       LIMIT ?`
    ).bind(now, BATCH_SIZE).all();

    for (const row of rows.results) {
      const userId = row.user_id as string;
      const email = row.email as string;
      const displayName = row.display_name as string;

      // Check if user has saved any recipes
      const countResult = await env.DB.prepare(
        'SELECT COUNT(*) as cnt FROM recipes WHERE user_id = ?'
      ).bind(userId).first();
      const recipeCount = (countResult?.cnt as number) || 0;

      if (recipeCount > 3) {
        // Well-activated (4+ recipes) — a nudge adds nothing, skip
        await env.DB.prepare(
          'UPDATE nudge_emails SET sent = 2, sent_at = ? WHERE user_id = ?'
        ).bind(now, userId).run();
        continue;
      }

      // Variant is targeted by engagement (random-hash A/B retired 2026-07-01):
      //   0 recipes    -> v1 activation nudge ("your recipes are waiting")
      //   1-3 recipes  -> v2 retention nudge (hero "tonight's dinner, sorted")
      const variant: 'v1' | 'v2' = recipeCount === 0 ? 'v1' : 'v2';

      const secret = env.DEV_API_KEY;
      if (!secret) return; // Can't sign unsubscribe tokens without DEV_API_KEY
      const unsubToken = await computeHmac(secret, userId);

      let html: string;
      if (variant === 'v2') {
        // v2: pinned hero (Coconut curry ramen) + founder card + 6-card founder shelf.
        html = buildNudgeEmailHtmlV2(displayName, nudgeHero, v2FounderCard, founderShelf);
      } else {
        // v1: step-by-step hook + pinned Recommended grid + founder card.
        const recipes = await getNudgeRecommended(env.DB, 6);
        html = buildNudgeEmailHtml(displayName, recipes, null, v1FounderCard);
      }
      html = html.replace('__USER_ID__', encodeURIComponent(userId));
      html = html.replace('__TOKEN__', unsubToken);

      const subject = variant === 'v2'
        ? (nudgeHero ? `Tonight's dinner, sorted: ${nudgeHero.title}` : `Your next favorite recipe, ${displayName}`)
        : `Your recipes are waiting, ${displayName}!`;

      await sendEmailNotification(env, email, subject, html);

      await env.DB.prepare(
        'UPDATE nudge_emails SET sent = 1, sent_at = ?, variant = ? WHERE user_id = ?'
      ).bind(now, variant, userId).run();
    }
  },
};

function handleOptions() {
  return new Response(null, { status: 204, headers: withCors() });
}

function methodNotAllowed(allowed: string[]) {
  return json({ error: 'Method Not Allowed', allowed }, 405, { Allow: allowed.join(', ') });
}

function handleError(error: unknown) {
  if (error instanceof HttpError) {
    const body = { error: error.message, ...error.details };
    return json(body, error.status);
  }

  console.error('Recipes worker error', error);
  return json({ error: 'Internal Server Error' }, 500);
}

async function authenticateRequest(
  request: Request,
  env: Env
): Promise<AuthenticatedUser> {
  const header = request.headers.get('Authorization');
  if (!header || !header.startsWith('Bearer ')) {
    throw new HttpError(401, 'Missing Authorization header');
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new HttpError(401, 'Missing bearer token');
  }

  if (env.DEV_API_KEY && token === env.DEV_API_KEY) {
    return {
      userId: 'dev-user',
      email: 'dev@example.com',
      claims: { sub: 'dev-user', provider: 'dev-key' }
    };
  }

  const payload = await verifyJwt(token, env);
  const userId = typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  if (!userId) {
    throw new HttpError(401, 'Token is missing a subject');
  }

  return {
    userId,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    claims: payload
  };
}

async function authenticateRequestOptional(
  request: Request,
  env: Env
): Promise<AuthenticatedUser | null> {
  const header = request.headers.get('Authorization');
  if (!header) {
    return null;
  }
  try {
    return await authenticateRequest(request, env);
  } catch (error) {
    return null;
  }
}

async function verifyJwt(token: string, env: Env): Promise<Record<string, any>> {
  const [encodedHeader, encodedPayload, encodedSignature] = token.split('.');
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new HttpError(401, 'Malformed JWT');
  }

  const header = parseJsonSegment(encodedHeader) as { alg?: string; kid?: string; typ?: string };
  const payload = parseJsonSegment(encodedPayload) as Record<string, any>;
  const alg = header.alg;

  let verified = false;

  if (alg === 'HS256') {
    // Verify with HMAC-SHA256 using JWT secret
    if (!env.SUPABASE_JWT_SECRET) {
      throw new HttpError(500, 'SUPABASE_JWT_SECRET is not configured for HS256 verification');
    }
    // Use the JWT secret as raw UTF-8 bytes
    const key = await crypto.subtle.importKey(
      'raw',
      textEncoder.encode(env.SUPABASE_JWT_SECRET),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    verified = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlToUint8Array(encodedSignature),
      textEncoder.encode(`${encodedHeader}.${encodedPayload}`)
    );
  } else if (alg === 'RS256') {
    // Verify with RSA-SHA256 using JWKS
    const jwk = await getSigningKey(env.AUTH_JWKS_URL, header.kid);
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
      'verify'
    ]);
    verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      base64UrlToUint8Array(encodedSignature),
      textEncoder.encode(`${encodedHeader}.${encodedPayload}`)
    );
  } else {
    throw new HttpError(401, `Unsupported signing algorithm: ${alg ?? 'unknown'}`);
  }

  if (!verified) {
    throw new HttpError(401, 'Invalid token signature');
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && now >= payload.exp) {
    throw new HttpError(401, 'Token expired');
  }

  if (payload.iss && env.AUTH_ISSUER && payload.iss !== env.AUTH_ISSUER) {
    throw new HttpError(401, 'Invalid issuer');
  }

  const expectedAud = env.AUTH_AUDIENCE;
  if (expectedAud) {
    const aud = payload.aud;
    const matches = Array.isArray(aud) ? aud.includes(expectedAud) : aud === expectedAud;
    if (!matches) {
      throw new HttpError(401, 'Invalid audience');
    }
  }

  return payload;
}

async function getSigningKey(jwksUrl: string, kid?: string): Promise<ExtendedJsonWebKey> {
  if (!jwksUrl) {
    throw new HttpError(500, 'AUTH_JWKS_URL is not configured');
  }

  const cached = jwksCache.get(jwksUrl);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    const key = pickJwk(cached.keys, kid);
    if (key) {
      return key;
    }
  }

  const response = await fetch(jwksUrl, { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!response.ok) {
    throw new HttpError(500, 'Failed to download JWKS');
  }
  const { keys } = (await response.json()) as { keys?: ExtendedJsonWebKey[] };
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new HttpError(500, 'JWKS endpoint returned no keys');
  }

  jwksCache.set(jwksUrl, { keys, expiresAt: now + JWKS_CACHE_TTL_MS });
  const key = pickJwk(keys, kid);
  if (!key) {
    throw new HttpError(401, 'Unable to find matching signing key');
  }
  return key;
}

function pickJwk(keys: ExtendedJsonWebKey[], kid?: string) {
  if (kid) {
    const match = keys.find((key) => key.kid === kid);
    if (match) {
      return match;
    }
  }
  return keys[0];
}

function parseJsonSegment(segment: string) {
  const jsonString = new TextDecoder().decode(base64UrlToUint8Array(segment));
  try {
    return JSON.parse(jsonString);
  } catch (error) {
    throw new HttpError(401, 'Failed to parse token segment');
  }
}

function base64UrlToUint8Array(segment: string) {
  const padLength = (4 - (segment.length % 4)) % 4;
  const base64 = `${segment}${'='.repeat(padLength)}`.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function rowToRecipe(row: Record<string, unknown>): Recipe {
  return {
    id: row.id as string,
    userId: row.user_id as string,
    title: row.title as string,
    sourceUrl: (row.source_url as string) || '',
    imageUrl: (row.image_url as string) || '',
    imagePath: (row.image_path as string) || null,
    mealTypes: JSON.parse((row.meal_types as string) || '[]'),
    cuisines: JSON.parse((row.cuisines as string) || '[]'),
    customTags: JSON.parse((row.custom_tags as string) || '[]'),
    ingredients: JSON.parse((row.ingredients as string) || '[]'),
    steps: JSON.parse((row.steps as string) || '[]'),
    durationMinutes: row.duration_minutes as number | null,
    notes: (row.notes as string) || '',
    previewImage: row.preview_image ? JSON.parse(row.preview_image as string) : null,
    sharedWithFriends: Boolean(row.shared_with_friends),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    provenance: (row.provenance as 'extracted' | 'inferred' | 'title-only' | null) ?? null,
    creator: (row.creator as string) || null,
  };
}

async function handleListRecipes(request: Request, url: URL, env: Env, user: AuthenticatedUser) {
  const limitParamRaw = url.searchParams.get('limit');
  const limitParsed = limitParamRaw === null ? NaN : Number(limitParamRaw);
  const limit = Number.isFinite(limitParsed)
    ? Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(limitParsed)))
    : DEFAULT_PAGE_SIZE;
  const offset = Number(url.searchParams.get('offset') || '0') || 0;

  const meta = await getCollectionMeta(env, user.userId);
  const etag = makeEtag(`recipes-${user.userId}-${meta?.version ?? 0}`);
  const notModified = checkConditional(request, etag);
  if (notModified) return notModified;

  const result = await env.DB.prepare(
    'SELECT * FROM recipes WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'
  ).bind(user.userId, limit, offset).all();

  const recipes = (result.results || []).map(rowToRecipe);

  return json({
    recipes,
    cursor: recipes.length < limit ? null : offset + limit
  }, 200, cacheHeaders({
    visibility: 'private', maxAge: 0, etag,
    lastModified: meta?.updatedAt ? new Date(meta.updatedAt) : undefined
  }));
}

async function handleRecipeCount(request: Request, env: Env, user: AuthenticatedUser) {
  const meta = await getCollectionMeta(env, user.userId);
  const etag = makeEtag(`count-${user.userId}-${meta?.version ?? 0}`);
  const notModified = checkConditional(request, etag);
  if (notModified) return notModified;

  return json({
    count: meta?.count ?? 0,
    updatedAt: meta?.updatedAt ?? null,
    version: meta?.version ?? 0
  }, 200, cacheHeaders({ visibility: 'private', maxAge: 0, etag }));
}

async function handleGetProfile(env: Env, user: AuthenticatedUser) {
  const profile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const meta = await getCollectionMeta(env, user.userId);
  const onboardingRow = await env.DB.prepare(
    'SELECT onboarding_seen, founding_chef_at FROM profiles WHERE user_id = ?'
  ).bind(user.userId).first<{ onboarding_seen: number | null; founding_chef_at: string | null }>();
  // Server-side derivation for the "Share a recipe" onboarding step so it
  // survives app reinstall (the localStorage flag gets wiped with WebView
  // data on reinstall). Mirrors the `friends.length > 0` fallback the
  // invite step already has.
  const sharedRow = await env.DB.prepare(
    'SELECT 1 FROM recipe_shares WHERE sharer_id = ? LIMIT 1'
  ).bind(user.userId).first<{ '1': number } | undefined>();
  return json({
    displayName: profile.displayName,
    email: profile.email,
    createdAt: profile.createdAt,
    recipeCount: meta?.count ?? 0,
    cookingFor: profile.cookingFor,
    cuisinePrefs: profile.cuisinePrefs,
    dietaryPrefs: profile.dietaryPrefs,
    avatarUrl: profile.avatarUrl,
    onboardingSeen: Boolean(onboardingRow?.onboarding_seen),
    hasSharedRecipe: Boolean(sharedRow),
    foundingChefAt: onboardingRow?.founding_chef_at ?? null,
  });
}

async function handleUpdateProfile(request: Request, env: Env, user: AuthenticatedUser) {
  const body = await request.json() as { displayName?: string; mealTypePrefs?: string[]; dietaryPrefs?: string[]; skillLevel?: string; cookingFor?: string; cuisinePrefs?: string[]; onboardingSeen?: boolean; avatarUrl?: string | null };

  // Prepare optional fields
  const mealTypePrefs = typeof body.mealTypePrefs !== 'undefined' ? JSON.stringify(body.mealTypePrefs) : undefined;
  const dietaryPrefs = typeof body.dietaryPrefs !== 'undefined' ? JSON.stringify(body.dietaryPrefs) : undefined;
  const skillLevel = typeof body.skillLevel !== 'undefined' ? String(body.skillLevel) : undefined;

  // Validate displayName if provided
  if (body.displayName !== undefined) {
    const displayName = body.displayName?.trim();
    if (!displayName || displayName.length === 0) {
      throw new HttpError(400, 'Display name is required');
    }
    if (displayName.length > 50) {
      throw new HttpError(400, 'Display name must be 50 characters or less');
    }
  }

  // Validate cuisinePrefs if provided
  if (body.cuisinePrefs !== undefined && !Array.isArray(body.cuisinePrefs)) {
    throw new HttpError(400, 'cuisinePrefs must be an array');
  }

  // Build dynamic UPDATE for only provided fields
  const fields: string[] = [];
  const values: unknown[] = [];
  if (body.displayName !== undefined) {
    fields.push('display_name = ?');
    values.push(String(body.displayName).trim());
  }
  if (mealTypePrefs !== undefined) {
    fields.push('meal_type_prefs = ?');
    values.push(mealTypePrefs);
  }
  if (dietaryPrefs !== undefined) {
    fields.push('dietary_prefs = ?');
    values.push(dietaryPrefs);
  }
  if (skillLevel !== undefined) {
    fields.push('skill_level = ?');
    values.push(skillLevel);
  }
  if (body.cookingFor !== undefined) {
    fields.push('cooking_for = ?');
    values.push(String(body.cookingFor));
  }
  if (body.cuisinePrefs !== undefined) {
    fields.push('cuisine_prefs = ?');
    values.push(JSON.stringify(body.cuisinePrefs));
  }
  if (body.onboardingSeen !== undefined) {
    fields.push('onboarding_seen = ?');
    values.push(body.onboardingSeen ? 1 : 0);
  }
  if (body.avatarUrl !== undefined) {
    // Accept string (new URL) or null (clear).
    fields.push('avatar_url = ?');
    values.push(body.avatarUrl === null ? null : String(body.avatarUrl));
  }

  if (fields.length === 0) {
    throw new HttpError(400, 'At least one field must be provided for update');
  }

  values.push(user.userId);
  await env.DB.prepare(`UPDATE profiles SET ${fields.join(', ')} WHERE user_id = ?`).bind(...values).run();

  // friends.friend_name is a denormalized snapshot taken at connection time.
  // When the user renames, refresh every row where they appear as someone
  // else's friend so friends lists don't keep showing the old name.
  if (body.displayName !== undefined) {
    const newName = String(body.displayName).trim();
    await env.DB.prepare(
      'UPDATE friends SET friend_name = ? WHERE friend_id = ?'
    ).bind(newName, user.userId).run();
  }

  // Return updated fields
  const response: Record<string, any> = {};
  if (body.displayName !== undefined) response.displayName = String(body.displayName).trim();
  if (mealTypePrefs !== undefined) response.mealTypePrefs = body.mealTypePrefs;
  if (dietaryPrefs !== undefined) response.dietaryPrefs = body.dietaryPrefs;
  if (skillLevel !== undefined) response.skillLevel = body.skillLevel;
  if (body.cookingFor !== undefined) response.cookingFor = body.cookingFor;
  if (body.cuisinePrefs !== undefined) response.cuisinePrefs = body.cuisinePrefs;
  if (body.onboardingSeen !== undefined) response.onboardingSeen = Boolean(body.onboardingSeen);
  if (body.avatarUrl !== undefined) response.avatarUrl = body.avatarUrl === null ? null : String(body.avatarUrl);

  return json(response);
}

async function handleUploadAvatar(request: Request, env: Env, user: AuthenticatedUser) {
  const body = await request.json() as { dataUrl?: string; contentType?: string };
  if (!body.dataUrl) {
    throw new HttpError(400, 'dataUrl is required');
  }
  // Reuse the same data-URL parser used by recipe-preview uploads.
  const { mime, buffer } = parseDataUrl(body.dataUrl);
  const contentType = body.contentType?.trim() || mime || 'image/jpeg';

  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new HttpError(413, 'Avatar image is larger than 5MB limit');
  }

  // Object key uses a timestamp so updates bust browser/CDN cache without
  // needing a query-string cache-buster. Old objects are deleted below so
  // we don't accumulate stale uploads in the bucket.
  const ext = mime === 'image/png' ? 'png'
    : mime === 'image/webp' ? 'webp'
    : mime === 'image/gif' ? 'gif'
    : 'jpg';
  const objectKey = `avatars/${user.userId}-${Date.now()}.${ext}`;
  const publicUrl = await uploadToSupabaseStorage(env, objectKey, buffer, contentType);

  // Read the prior URL so we can clean up the old object after we've safely
  // committed the new one.
  const priorRow = await env.DB.prepare(
    'SELECT avatar_url FROM profiles WHERE user_id = ?'
  ).bind(user.userId).first<{ avatar_url: string | null }>();

  await env.DB.prepare(
    'UPDATE profiles SET avatar_url = ? WHERE user_id = ?'
  ).bind(publicUrl, user.userId).run();

  // Best-effort cleanup of the previous avatar object. Errors are swallowed
  // — a leaked object isn't a correctness problem.
  if (priorRow?.avatar_url) {
    const priorKey = extractAvatarObjectKey(priorRow.avatar_url, env);
    if (priorKey && priorKey !== objectKey) {
      try { await deleteSupabaseObject(env, priorKey); } catch (_) { /* swallow */ }
    }
  }

  return json({ avatarUrl: publicUrl });
}

async function handleDeleteAvatar(env: Env, user: AuthenticatedUser) {
  const row = await env.DB.prepare(
    'SELECT avatar_url FROM profiles WHERE user_id = ?'
  ).bind(user.userId).first<{ avatar_url: string | null }>();

  await env.DB.prepare(
    'UPDATE profiles SET avatar_url = NULL WHERE user_id = ?'
  ).bind(user.userId).run();

  if (row?.avatar_url) {
    const key = extractAvatarObjectKey(row.avatar_url, env);
    if (key) {
      try { await deleteSupabaseObject(env, key); } catch (_) { /* swallow */ }
    }
  }

  return json({ avatarUrl: null });
}

// Full account-deletion handler. Removes the user from every D1 table that
// stores their data, cleans up Supabase Storage objects (preview images +
// avatar), and finally deletes the Supabase auth user so the JWT becomes
// unusable. Best-effort on each step: a failure in one cleanup branch
// shouldn't strand the user with a half-deleted account.
async function handleDeleteAccount(
  env: Env,
  user: AuthenticatedUser,
  mode: 'hard' | 'soft' = 'hard',
) {
  const userId = user.userId;

  if (mode === 'soft') {
    // Soft delete: leave all other tables intact. Task 3's
    // `deleted_at IS NULL` filters make the user vanish from feeds/graphs.
    await env.DB.prepare(`UPDATE profiles SET deleted_at = ? WHERE user_id = ?`)
      .bind(new Date().toISOString(), userId).run();
    return new Response(null, { status: 204, headers: withCors() });
  }

  // 1) Collect storage object keys before deleting D1 rows.
  const recipesWithImages = await env.DB.prepare(
    'SELECT preview_image FROM recipes WHERE user_id = ? AND preview_image IS NOT NULL'
  ).bind(userId).all<{ preview_image: string | null }>();
  const objectKeysToDelete: string[] = [];
  for (const row of (recipesWithImages.results || [])) {
    try {
      const parsed = row.preview_image ? JSON.parse(row.preview_image as unknown as string) : null;
      if (parsed?.objectKey && typeof parsed.objectKey === 'string') {
        objectKeysToDelete.push(parsed.objectKey);
      }
    } catch { /* malformed row; skip */ }
  }
  const avatarRow = await env.DB.prepare(
    'SELECT avatar_url FROM profiles WHERE user_id = ?'
  ).bind(userId).first<{ avatar_url: string | null }>();
  const avatarKey = avatarRow?.avatar_url ? extractAvatarObjectKey(avatarRow.avatar_url, env) : null;

  // 2) Delete D1 rows. Order is dependency-first → leafy tables before
  //    profiles. Each statement is scoped tightly so we never touch other
  //    users' data.
  // Notifications: this user's inbox + any notifications anywhere that
  // reference them as actor (saver/sharer/cooker/from_user) so the row
  // doesn't keep surfacing "X did Y" in friends' activity feeds after X is gone.
  await env.DB.prepare(`DELETE FROM notifications WHERE user_id = ?`).bind(userId).run();
  await env.DB.prepare(
    `DELETE FROM notifications WHERE json_extract(data, '$.saverId') = ? OR json_extract(data, '$.sharerId') = ? OR json_extract(data, '$.cookerId') = ? OR json_extract(data, '$.fromUserId') = ?`
  ).bind(userId, userId, userId, userId).run();

  await env.DB.prepare(`DELETE FROM cook_events WHERE user_id = ?`).bind(userId).run();
  await env.DB.prepare(`DELETE FROM dismissed_suggestions WHERE user_id = ? OR dismissed_user_id = ?`).bind(userId, userId).run();
  await env.DB.prepare(`DELETE FROM recipe_shares WHERE sharer_id = ? OR recipient_id = ?`).bind(userId, userId).run();
  await env.DB.prepare(`DELETE FROM friend_requests WHERE from_user_id = ? OR to_user_id = ?`).bind(userId, userId).run();
  await env.DB.prepare(`DELETE FROM friend_requests_sent WHERE from_user_id = ? OR to_user_id = ?`).bind(userId, userId).run();
  await env.DB.prepare(`DELETE FROM friends WHERE user_id = ? OR friend_id = ?`).bind(userId, userId).run();
  await env.DB.prepare(`DELETE FROM pending_invites WHERE inviter_user_id = ?`).bind(userId).run();
  await env.DB.prepare(`DELETE FROM recipes WHERE user_id = ?`).bind(userId).run();
  await env.DB.prepare(`DELETE FROM profiles WHERE user_id = ?`).bind(userId).run();

  // 3) Delete Supabase Storage objects (best-effort). A leaked object is not
  //    a correctness problem and most of these will age out naturally if the
  //    bucket has a lifecycle policy.
  for (const key of objectKeysToDelete) {
    try { await deleteSupabaseObject(env, key); } catch (_) { /* swallow */ }
  }
  if (avatarKey) {
    try { await deleteSupabaseObject(env, avatarKey); } catch (_) { /* swallow */ }
  }

  // 4) Delete the Supabase auth user. Without this the user could still
  //    sign in (their auth row would just create a brand-new empty profile).
  try {
    if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
      await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        },
      });
    }
  } catch (_) {
    // Even if this fails the D1 wipe means a re-login would land on an empty
    // account; the user can email support to fully purge.
  }

  return new Response(null, { status: 204, headers: withCors() });
}

// Pull the storage object key out of a public URL we previously generated via
// buildSupabasePublicUrl. Used for cleanup of replaced/cleared avatars.
function extractAvatarObjectKey(publicUrl: string, env: Env): string | null {
  if (!env.SUPABASE_URL || !env.SUPABASE_STORAGE_BUCKET) return null;
  const base = env.SUPABASE_URL.replace(/\/$/, '');
  const bucket = encodeURIComponent(env.SUPABASE_STORAGE_BUCKET);
  const prefix = `${base}/storage/v1/object/public/${bucket}/`;
  if (!publicUrl.startsWith(prefix)) return null;
  const remaining = publicUrl.slice(prefix.length);
  try {
    return remaining.split('/').map((seg) => decodeURIComponent(seg)).join('/');
  } catch {
    return null;
  }
}

async function handleGetRecipe(request: Request, env: Env, user: AuthenticatedUser, recipeId: string) {
  let recipe: Recipe;
  try {
    recipe = await loadRecipe(env, user.userId, recipeId);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) {
      // === [S03] Recipe share endpoint ===
      // Caller doesn't own the recipe — check if they received it via a share
      const shareRow = await env.DB.prepare(
        'SELECT recipe_id FROM recipe_shares WHERE recipient_id = ? AND recipe_id = ? LIMIT 1'
      ).bind(user.userId, recipeId).first<{ recipe_id: string }>();
      if (!shareRow) throw e; // re-throw 404

      // Load recipe by id (any owner) since recipient has access
      const row = await env.DB.prepare(
        'SELECT * FROM recipes WHERE id = ? AND hidden_at IS NULL'
      ).bind(recipeId).first();
      if (!row) throw e;
      recipe = rowToRecipe(row as Record<string, unknown>);
      // === [/S03] ===
    } else {
      throw e;
    }
  }
  const lastModified = new Date(recipe.updatedAt);
  const etag = makeEtag(`recipe-${recipe.id}-${recipe.updatedAt}`);
  const notModified = checkConditional(request, etag, lastModified);
  if (notModified) return notModified;

  return json({ recipe }, 200, cacheHeaders({
    visibility: 'private', maxAge: 60, etag, lastModified
  }));
}


function generateShareToken(): string {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

async function handleCreateShareLink({ env, user, recipeId }: { env: Env; user: AuthenticatedUser; recipeId: string }) {
  const recipe = await env.DB.prepare(
    'SELECT id FROM recipes WHERE user_id = ? AND id = ?'
  ).bind(user.userId, recipeId).first();
  if (!recipe) {
    return json({ error: 'Recipe not found' }, 404, withCors());
  }

  const existing = await env.DB.prepare(
    'SELECT token FROM share_links WHERE user_id = ? AND recipe_id = ?'
  ).bind(user.userId, recipeId).first<{ token: string }>();
  if (existing) {
    return json({ token: existing.token }, 200, withCors());
  }

  const token = generateShareToken();
  await env.DB.prepare(
    'INSERT INTO share_links (token, user_id, recipe_id, created_at) VALUES (?, ?, ?, ?)'
  ).bind(token, user.userId, recipeId, new Date().toISOString()).run();

  return json({ token }, 201, withCors());
}

async function handleCreateFriendShareLink(env: Env, friendId: string, recipeId: string) {
  // Only share if the recipe is shared with friends
  const recipe = await env.DB.prepare(
    'SELECT id FROM recipes WHERE user_id = ? AND id = ? AND shared_with_friends = 1 AND hidden_at IS NULL'
  ).bind(friendId, recipeId).first();
  if (!recipe) {
    return json({ error: 'Recipe not found or not shared' }, 404, withCors());
  }

  const existing = await env.DB.prepare(
    'SELECT token FROM share_links WHERE user_id = ? AND recipe_id = ?'
  ).bind(friendId, recipeId).first<{ token: string }>();
  if (existing) {
    return json({ token: existing.token }, 200, withCors());
  }

  const token = generateShareToken();
  await env.DB.prepare(
    'INSERT INTO share_links (token, user_id, recipe_id, created_at) VALUES (?, ?, ?, ?)'
  ).bind(token, friendId, recipeId, new Date().toISOString()).run();

  return json({ token }, 201, withCors());
}

// Resolves the content creator's display name for a social source URL, live.
// TikTok via oEmbed; Instagram via og:title with a Jina fallback. Returns null
// when nothing resolves (blocked fetch, unsupported host, malformed URL).
async function resolveOembedAuthor(sourceUrl: string, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const parsed = new URL(sourceUrl);
    const host = parsed.hostname.toLowerCase();

    // TikTok: oEmbed first, then the video page JSON
    if (host.includes('tiktok.com')) {
      const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(sourceUrl)}`;
      const res = await fetchImpl(oembedUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)', 'Accept': 'application/json' }
      });
      if (res.ok) {
        const payload = await res.json() as { author_name?: string };
        if (payload.author_name) {
          return payload.author_name;
        }
      }
      // oEmbed stopped returning author_name in late 2026; the video page's
      // embedded item JSON still has the creator's display name.
      const ttItem = await fetchTikTokItem(sourceUrl, fetchImpl);
      if (ttItem?.author) return ttItem.author;
    }

    // For Instagram, try multiple strategies to get the author
    if (host.includes('instagram.com')) {
      // Strategy 1: Fetch HTML directly and parse og:title
      try {
        const htmlRes = await fetchImpl(sourceUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; RecipeWorker/1.0)',
            'Accept': 'text/html,application/xhtml+xml'
          },
          redirect: 'follow',
          cf: { cacheTtl: 86400 }
        });
        if (htmlRes.ok) {
          const html = await htmlRes.text();
          const ogTitle = extractMetaContent(html, 'property', 'og:title');
          if (ogTitle) {
            const match = ogTitle.match(/^(.+?)\s+on\s+Instagram/i);
            if (match) {
              return match[1].trim();
            }
          }
        }
      } catch { /* fall through */ }

      // Strategy 2: Use Jina proxy (handles JS-rendered pages)
      try {
        const jinaRes = await fetchImpl(`https://r.jina.ai/${sourceUrl}`, {
          headers: { 'User-Agent': 'RecipeWorker/1.0' }
        });
        if (jinaRes.ok) {
          const text = await jinaRes.text();
          // Jina markdown output often includes "By AuthorName" or "AuthorName on Instagram"
          const match = text.match(/^Title:\s*(.+?)\s+on\s+Instagram/im) ||
                        text.match(/(.+?)\s+on\s+Instagram/i);
          if (match) {
            return match[1].trim();
          }
        }
      } catch { /* fall through */ }
    }

    return null;
  } catch {
    return null;
  }
}

export async function handleOembedAuthor(
  url: URL,
  db: D1Database,
  deps: { fetchImpl?: typeof fetch } = {},
) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sourceUrl = url.searchParams.get('url');
  if (!sourceUrl) {
    return json({ author: null }, 400, withCors());
  }

  // Read-first: a previously stored creator answers without a live fetch —
  // the IG fetch only lands ~20% of the time from worker IPs, so once any
  // view has backfilled a recipe, later views stop hammering Instagram.
  try {
    const row = await db.prepare(
      `SELECT creator FROM recipes WHERE source_url = ? AND creator IS NOT NULL AND creator != '' LIMIT 1`
    ).bind(sourceUrl).first<{ creator: string }>();
    if (row?.creator) {
      return json({ author: row.creator }, 200, {
        ...withCors(), 'Cache-Control': 'public, max-age=86400'
      });
    }
  } catch {
    // Best-effort read; fall through to a live resolve.
  }

  const author = await resolveOembedAuthor(sourceUrl, fetchImpl);
  if (!author) {
    return json({ author: null }, 200, withCors());
  }

  // Lazy backfill: persist the creator on every copy of this source so
  // creator search (Discover + recipe list) matches it from now on. The
  // value comes from fetching the source page itself — never from the
  // (unauthenticated) request — and only rows already holding this
  // source_url are touched, so the endpoint can't be used to plant text.
  try {
    await db.prepare(
      `UPDATE recipes SET creator = ? WHERE source_url = ? AND (creator IS NULL OR creator = '')`
    ).bind(author, sourceUrl).run();
  } catch {
    // Best-effort write; still serve the resolved author.
  }

  return json({ author }, 200, {
    ...withCors(), 'Cache-Control': 'public, max-age=86400'
  });
}

// Optional hand-picked recipe IDs to pin to the front of the Discover "From the Community"
// shelf. Empty = shelf is purely recency-based (newest shared community recipes). Add IDs
// here (must exist in D1, shared_with_friends = 1) to pin them ahead of the recent feed.
const CURATED_YOUTUBE_SHORTS_IDS: string[] = [];

type DiscoverRecipe = {
  id: string; userId: string; title: string; sourceUrl: string; imageUrl: string;
  mealTypes: string[]; customTags: string[]; durationMinutes: number | null;
  ingredients: string[]; steps: string[]; creator: string | null;
};

function mapDiscoverRow(r: Record<string, unknown>): DiscoverRecipe {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    title: String(r.title),
    sourceUrl: String(r.source_url),
    imageUrl: String(r.image_url),
    mealTypes: JSON.parse(String(r.meal_types || '[]')),
    customTags: JSON.parse(String(r.custom_tags || '[]')),
    durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null,
    ingredients: JSON.parse(String(r.ingredients || '[]')),
    steps: JSON.parse(String(r.steps || '[]')),
    creator: r.creator ? String(r.creator) : null,
  };
}

// A community-shelf ("/public/discover") card looks broken when it has no image
// or a placeholder / generic Facebook title — unfixed FB imports surface as
// "Facebook Reel", "Redirecting…", "fb.watch", or bare "Facebook". Kept
// deliberately NARROW: unlike isCleanDiscoveryRow it does NOT require
// ingredients/steps or reject emoji/caption titles, since the community shelf is
// social-video recipes whose titles are frequently the original caption.
function isBrokenDiscoverRow(r: Record<string, unknown>): boolean {
  const imageUrl = String(r.image_url ?? '').trim();
  if (!imageUrl) return true;                          // no image
  return isGenericFacebookTitle(String(r.title ?? '')); // generic/empty title
}

const DISCOVER_SELECT = `SELECT id, user_id, title, source_url, image_url, meal_types, custom_tags, duration_minutes, ingredients, steps, creator FROM recipes`;

export async function getPublicDiscover(db: D1Database): Promise<DiscoverRecipe[]> {
  // Privacy gate: every public-feed query requires shared_with_friends = 1.
  // If the recipe's owner ever toggles "Make public" off, the recipe drops
  // out of every discovery surface (curated lists included).
  let curatedShorts: DiscoverRecipe[] = [];
  if (CURATED_YOUTUBE_SHORTS_IDS.length > 0) {
    const placeholders = CURATED_YOUTUBE_SHORTS_IDS.map(() => '?').join(', ');
    const curatedRows = await db.prepare(
      `${DISCOVER_SELECT} WHERE id IN (${placeholders}) AND shared_with_friends = 1 AND hidden_at IS NULL AND (is_food IS NULL OR is_food = 1)`
    ).bind(...CURATED_YOUTUBE_SHORTS_IDS).all();
    curatedShorts = (curatedRows.results as Array<Record<string, unknown>>).map(mapDiscoverRow);
  }

  const curatedIds = new Set(curatedShorts.map(r => r.id));

  // Fill the rest with recent TikTok/Instagram/YouTube Shorts, excluding already-fetched curated ones
  const rows = await db.prepare(
    `${DISCOVER_SELECT}
     WHERE shared_with_friends = 1
       AND hidden_at IS NULL
       AND (is_food IS NULL OR is_food = 1)
       AND (source_url LIKE '%tiktok.com%' OR source_url LIKE '%instagram.com%'
            OR source_url LIKE '%youtube.com/shorts%' OR source_url LIKE '%facebook.com%')
     ORDER BY created_at DESC
     LIMIT 20`
  ).all();
  const rest = (rows.results as Array<Record<string, unknown>>)
    .filter(r => !isBrokenDiscoverRow(r))
    .map(mapDiscoverRow)
    .filter(r => !curatedIds.has(r.id));

  return [...curatedShorts, ...rest];
}

// Escape SQL LIKE wildcards so user search input matches literally. Caller
// wraps the result as `%${escapeLikeTerm(term)}%` and binds it under an
// `ESCAPE '\'` clause. Backslash is escaped FIRST so we don't double-escape
// the escapes we add for % and _.
export function escapeLikeTerm(term: string): string {
  return term
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

// Search all public recipes by title + ingredients + tags + creator. Title matches are
// ranked first (SQL CASE), then newest. A leading-wildcard LIKE forces a full
// table scan, which is fine at this table size (~1.3k rows). We over-fetch to
// 60, drop broken cards (no image / generic FB title) in JS, then cap at 30.
const SEARCH_RESULT_LIMIT = 30;

// A duplicate group's best representative: prefer a copy that has structured
// content (ingredients + steps) and a clean, presentable title. Image is
// already guaranteed (broken rows are filtered before dedup).
function representativeScore(r: DiscoverRecipe): number {
  const hasContent = r.ingredients.length > 0 && r.steps.length > 0;
  const cleanTitle = isCleanDiscoveryTitle(r.title);
  return (hasContent ? 2 : 0) + (cleanTitle ? 1 : 0);
}

// Collapse recipes that point at the same source video (saved by different
// users) into one card. Each source appears once, at the rank position of its
// first occurrence, but shows the highest-scoring representative copy. Recipes
// with no source URL are never merged. Order is otherwise preserved.
export function dedupeSearchResults(recipes: DiscoverRecipe[]): DiscoverRecipe[] {
  const bestByKey = new Map<string, DiscoverRecipe>();
  for (const r of recipes) {
    const key = normalizeSourceUrlForDedup(r.sourceUrl);
    if (!key) continue;
    const existing = bestByKey.get(key);
    if (!existing || representativeScore(r) > representativeScore(existing)) {
      bestByKey.set(key, r);
    }
  }
  const out: DiscoverRecipe[] = [];
  const emitted = new Set<string>();
  for (const r of recipes) {
    const key = normalizeSourceUrlForDedup(r.sourceUrl);
    if (!key) { out.push(r); continue; }
    if (emitted.has(key)) continue;
    emitted.add(key);
    out.push(bestByKey.get(key)!);
  }
  return out;
}

// Social CDN thumbnails (TikTok, Instagram, Facebook) are signed and expire
// after a few months, then 403 and render as a broken image. The expiry is
// encoded in the URL — TikTok's `x-expires` (unix seconds), Meta's `oe` (hex
// unix seconds) — so we can detect a dead thumbnail without a network fetch and
// keep it out of search results. Gated by host so a stray `oe`/`x-expires` on
// some other CDN (or a durable Supabase preview) is never misread. now is ms.
export function isExpiredThumbnailUrl(url: string, now: number = Date.now()): boolean {
  const raw = (url || '').trim();
  if (!raw) return false;
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  const host = u.host.toLowerCase();
  const nowSec = Math.floor(now / 1000);
  if (host.includes('tiktokcdn')) {
    const x = u.searchParams.get('x-expires');
    if (x && /^\d+$/.test(x)) return Number(x) < nowSec;
  }
  if (host.includes('cdninstagram') || host.includes('fbcdn')) {
    const oe = u.searchParams.get('oe');
    if (oe && /^[0-9a-fA-F]+$/.test(oe)) {
      const exp = parseInt(oe, 16);
      if (Number.isFinite(exp) && exp > 0) return exp < nowSec;
    }
  }
  return false;
}

export async function searchPublicRecipes(
  db: D1Database,
  rawQuery: string,
): Promise<DiscoverRecipe[]> {
  const term = (rawQuery || '').trim().slice(0, 60);
  if (term.length < 2) return [];

  const like = `%${escapeLikeTerm(term)}%`;
  const rows = await db.prepare(
    `${DISCOVER_SELECT}
     WHERE shared_with_friends = 1
       AND hidden_at IS NULL
       AND (title LIKE ? ESCAPE '\\'
            OR ingredients LIKE ? ESCAPE '\\'
            OR custom_tags LIKE ? ESCAPE '\\'
            OR meal_types LIKE ? ESCAPE '\\'
            OR creator LIKE ? ESCAPE '\\')
     ORDER BY CASE WHEN title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, created_at DESC
     LIMIT 60`
  ).bind(like, like, like, like, like, like).all();

  const mapped = (rows.results as Array<Record<string, unknown>>)
    .filter(r => !isBrokenDiscoverRow(r))
    .filter(r => !isExpiredThumbnailUrl(String(r.image_url ?? '')))
    .map(r => {
      // A row with malformed JSON (meal_types/custom_tags/ingredients/steps)
      // would otherwise throw and 500 the whole search. Since this scans the
      // entire public recipe set, drop just that row instead of crashing.
      try {
        return mapDiscoverRow(r);
      } catch {
        return null;
      }
    })
    .filter((r): r is DiscoverRecipe => r !== null);

  // Collapse the same source video saved by multiple users to one card,
  // showing the cleanest copy. Dedup runs before the cap so we still return
  // up to SEARCH_RESULT_LIMIT distinct recipes.
  return dedupeSearchResults(mapped).slice(0, SEARCH_RESULT_LIMIT);
}

// Trending Now (public homepage) pulls from the same favorites pool as
// Editor's Picks but uses a different hash seed AND explicitly excludes the
// IDs already chosen for this week's Editor's Picks — guaranteeing the two
// shelves never share a recipe within the same week.
const TRENDING_WEEKLY_LIMIT = 5;

export async function getTrendingRecipes(
  db: D1Database,
  userId: string = EDITORS_PICK_USER_ID,
  now: number = Date.now(),
): Promise<Array<{
  id: string; userId: string; title: string; sourceUrl: string; imageUrl: string;
  mealTypes: string[]; customTags: string[]; durationMinutes: number | null;
  ingredients: string[]; steps: string[];
}>> {
  const rows = await db.prepare(
    `SELECT id, user_id, title, source_url, image_url, meal_types, custom_tags, duration_minutes, ingredients, steps
     FROM recipes
     WHERE user_id = ?
       AND is_favorite = 1
       AND shared_with_friends = 1
       AND hidden_at IS NULL`
  ).bind(userId).all();
  const all = (rows.results as Array<Record<string, unknown>>).filter(isCleanDiscoveryRow);
  const week = currentWeekIndex(now);
  // Reproduce the Editor's Picks top-7 for this week so we can exclude them.
  // Same input + same seed → same ordering, so the two endpoints always agree
  // on which rows belong to Editor's Picks this week.
  const editorsIds = new Set(
    all
      .map((r) => ({ id: String(r.id), key: fnv1a32(`${week}:${String(r.id)}`) }))
      .sort((a, b) => a.key - b.key)
      .slice(0, EDITORS_PICK_WEEKLY_LIMIT)
      .map((x) => x.id)
  );
  const ranked = all
    .filter((r) => !editorsIds.has(String(r.id)))
    .map((r) => ({ row: r, key: fnv1a32(`${week}:trending:${String(r.id)}`) }))
    .sort((a, b) => a.key - b.key)
    .slice(0, TRENDING_WEEKLY_LIMIT);
  return ranked.map(({ row: r }) => ({
    id: String(r.id),
    userId: String(r.user_id),
    title: String(r.title),
    sourceUrl: String(r.source_url),
    imageUrl: String(r.image_url),
    mealTypes: JSON.parse(String(r.meal_types || '[]')),
    customTags: JSON.parse(String(r.custom_tags || '[]')),
    durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null,
    ingredients: JSON.parse(String(r.ingredients || '[]')),
    steps: JSON.parse(String(r.steps || '[]')),
  }));
}

// IMPORTANT: These titles must exactly match the `title` column values stored in D1.
// Before deploying, verify by running:
//   npx wrangler d1 execute recipes-db --remote --command="SELECT title FROM recipes WHERE title LIKE '%Stew%' OR title LIKE '%moco%' LIMIT 20"
// Adjust casing below to match what is actually stored. SQLite IN() is case-sensitive for ASCII.
// Editor's Picks are curated by Elisa (elisa.widjaja@gmail.com): her own
// public recipes that she has marked as favorites. The set is updated by
// hearting/unhearting recipes in her account; no code change needed to
// adjust the picks.
export const EDITORS_PICK_USER_ID = '8e4dfd5e-bb6a-4890-98cd-d9ac6ce655a2';
// Owner/test accounts left out of public usage stats (the founder account above
// plus two personal accounts). Same exclusion the case-study numbers use.
const STATS_EXCLUDED_USER_IDS = [
  EDITORS_PICK_USER_ID,
  'dfa74750-9b9a-4f71-b533-aa042572ab11',
  '9e64c68d-47d1-48b4-b443-d25e80ea58eb',
];
const EDITORS_PICK_WEEKLY_LIMIT = 3;

// Deterministic 0-99 bucket for nudge A/B assignment. Reuses fnv1a32 (no crypto,
// stable across runtimes). bucket < NUDGE_V2_PCT -> v2.
export function nudgeVariantBucket(userId: string): number {
  return fnv1a32(userId) % 100;
}

export function pickNudgeVariant(userId: string, v2Pct: number): 'v1' | 'v2' {
  return nudgeVariantBucket(userId) < v2Pct ? 'v2' : 'v1';
}

export async function getEditorsPick(
  db: D1Database,
  userId: string = EDITORS_PICK_USER_ID,
  now: number = Date.now(),
): Promise<Array<{
  id: string; userId: string; title: string; sourceUrl: string; imageUrl: string;
  mealTypes: string[]; customTags: string[]; durationMinutes: number | null;
  ingredients: string[]; steps: string[];
}>> {
  const rows = await db.prepare(
    `SELECT id, user_id, title, source_url, image_url, meal_types, custom_tags, duration_minutes, ingredients, steps
     FROM recipes
     WHERE user_id = ?
       AND is_favorite = 1
       AND shared_with_friends = 1
       AND hidden_at IS NULL`
  ).bind(userId).all();
  const all = (rows.results as Array<Record<string, unknown>>).filter(isCleanDiscoveryRow);
  // Weekly rotation: deterministic shuffle keyed on (recipe id, current
  // week). Same week → same 7 picks; new week → new set, but always a stable
  // ordering within the week.
  const week = currentWeekIndex(now);
  // Week-AT-START so the fnv1a32 cascade fully mixes per week. With week at
  // the end (`${id}:${week}`), changing only the last input char shifts every
  // recipe's hash by ±0x01000193 (the FNV prime), preserving relative ordering
  // and producing near-identical top-7 week-over-week.
  const ranked = all
    .map((r) => ({ row: r, key: fnv1a32(`${week}:${String(r.id)}`) }))
    .sort((a, b) => a.key - b.key)
    .slice(0, EDITORS_PICK_WEEKLY_LIMIT);
  return ranked.map(({ row: r }) => ({
    id: String(r.id),
    userId: String(r.user_id),
    title: String(r.title),
    sourceUrl: String(r.source_url),
    imageUrl: String(r.image_url),
    mealTypes: JSON.parse(String(r.meal_types || '[]')),
    customTags: JSON.parse(String(r.custom_tags || '[]')),
    durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null,
    ingredients: JSON.parse(String(r.ingredients || '[]')),
    steps: JSON.parse(String(r.steps || '[]')),
  }));
}

// === Picked for you ===
// Save-based recommendations for signed-in users with PICKED_MIN_SAVES+
// saves. Pure scoring lives in recommend.ts; this function owns the D1
// reads and the per-user KV cache. See
// docs/superpowers/specs/2026-09-22-picked-for-you-design.md.

export type PickedForYouResult = {
  eligible: boolean;
  reason: string | null;
  recipes: DiscoverRecipe[];
  // recipeId -> 1 ("Good pick") | -1 ("Not for me"). Read fresh on every
  // request, never cached, so the shelf can render locked/dimmed state.
  ratings: Record<string, 1 | -1>;
};

const PICKED_CACHE_VERSION = 'v2';
const PICKED_CACHE_TTL_SECONDS = 24 * 60 * 60;

export function pickedForYouCacheKey(userId: string): string {
  return `picked:${PICKED_CACHE_VERSION}:${userId}`;
}

const PICKED_CANDIDATE_SELECT = `SELECT id, user_id, title, source_url, image_url, preview_image, meal_types, custom_tags,
  duration_minutes, ingredients, steps, cuisines, creator, created_at, is_food
  FROM recipes
  WHERE user_id != ?
    AND shared_with_friends = 1
    AND hidden_at IS NULL
    AND (is_food IS NULL OR is_food = 1)
    AND (provenance IS NULL OR provenance != 'title-only')`;

// Tolerant array parser for JSON text columns: anything unparseable or
// non-array yields [] instead of throwing. Unlike recommend.ts's parseList,
// this does NOT lowercase/trim entries -- these values are shown as-is.
function parseStringArrayTolerant(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

// Same shape as mapDiscoverRow, but never throws: isRecommendableRow only
// guards ingredients/steps/meal_types/custom_tags parsing to arrays, not
// their contents, so a picked row is mapped with a tolerant parser rather
// than the unguarded JSON.parse in mapDiscoverRow. Also normalizes a null
// source_url to '' instead of the literal string "null".
function mapPickedRow(r: Record<string, unknown>): DiscoverRecipe {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    title: String(r.title),
    sourceUrl: String(r.source_url || ''),
    imageUrl: String(r.image_url),
    mealTypes: parseStringArrayTolerant(r.meal_types),
    customTags: parseStringArrayTolerant(r.custom_tags),
    durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null,
    ingredients: parseStringArrayTolerant(r.ingredients),
    steps: parseStringArrayTolerant(r.steps),
    creator: r.creator ? String(r.creator) : null,
  };
}

export async function getPickedForYou(
  db: D1Database,
  kv: KVNamespace,
  userId: string,
  now: number = Date.now(),
): Promise<PickedForYouResult> {
  const key = pickedForYouCacheKey(userId);

  // Feedback is tiny (one row per rated recipe) and must be fresh, so it is
  // read on every request and layered over the cached picks.
  const ratings = await loadPickedRatings(db, userId);

  let cached: (Omit<PickedForYouResult, 'ratings'> & { computedAt?: number }) | null = null;
  try {
    cached = await kv.get(key, { type: 'json' }) as (Omit<PickedForYouResult, 'ratings'> & { computedAt?: number }) | null;
  } catch (err) {
    console.log('[picked-for-you] kv read failed', { userId, error: String(err) });
  }
  if (cached && typeof cached.eligible === 'boolean' && Array.isArray(cached.recipes)) {
    return { eligible: cached.eligible, reason: cached.reason ?? null, recipes: cached.recipes, ratings };
  }

  const downvoted = new Set(Object.entries(ratings).filter(([, r]) => r === -1).map(([id]) => id));
  const result = await computePickedForYou(db, userId, now, downvoted);

  try {
    await kv.put(key, JSON.stringify({ ...result, computedAt: now }), { expirationTtl: PICKED_CACHE_TTL_SECONDS });
  } catch (err) {
    console.log('[picked-for-you] kv write failed', { userId, error: String(err) });
  }
  return { ...result, ratings };
}

async function loadPickedRatings(db: D1Database, userId: string): Promise<Record<string, 1 | -1>> {
  const res = await db.prepare(
    `SELECT recipe_id, rating FROM recommendation_feedback WHERE user_id = ?`
  ).bind(userId).all();
  const ratings: Record<string, 1 | -1> = {};
  for (const row of (res.results as Array<{ recipe_id: string; rating: number }>) || []) {
    const r = Number(row.rating);
    if (r === 1 || r === -1) ratings[String(row.recipe_id)] = r;
  }
  return ratings;
}

const PICKED_FEEDBACK_REASON_MAX = 200;

// POST /recipes/picked-for-you/feedback { recipeId, rating: 1 | -1, reason? }
// One row per (user, recipe); a second tap overwrites. "Not for me" (-1)
// also drops that recipe from the user's future recomputes.
async function handlePickedFeedback(request: Request, env: Env, user: AuthenticatedUser) {
  const body = await readJsonBody(request);
  const recipeId = typeof body.recipeId === 'string' ? body.recipeId.trim() : '';
  const rating = body.rating;
  if (!recipeId) throw new HttpError(400, 'recipeId is required');
  if (rating !== 1 && rating !== -1) throw new HttpError(400, 'rating must be 1 or -1');
  const reason = typeof body.reason === 'string' && body.reason.trim()
    ? body.reason.trim().slice(0, PICKED_FEEDBACK_REASON_MAX)
    : null;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO recommendation_feedback (user_id, recipe_id, rating, reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, recipe_id) DO UPDATE SET rating = excluded.rating, reason = excluded.reason, updated_at = excluded.updated_at`
  ).bind(user.userId, recipeId, rating, reason, now, now).run();
  return json({ ok: true }, 200, withCors());
}

async function computePickedForYou(
  db: D1Database, userId: string, now: number, downvoted: Set<string> = new Set(),
): Promise<Omit<PickedForYouResult, 'ratings'>> {
  const savesRes = await db.prepare(
    `SELECT source_url, cuisines, meal_types, ingredients, creator, is_food
     FROM recipes WHERE user_id = ? AND hidden_at IS NULL`
  ).bind(userId).all();
  const saves = (savesRes.results as SaveRow[]) || [];
  if (saves.length < PICKED_MIN_SAVES) {
    return { eligible: false, reason: null, recipes: [] };
  }

  const profile = buildProfile(saves);

  // Never show the same recipe twice on Discover.
  const editors = await getEditorsPick(db, EDITORS_PICK_USER_ID, now);
  const excludeIds = new Set([...editors.map((r) => r.id), ...downvoted]);

  const poolRes = await db.prepare(PICKED_CANDIDATE_SELECT).bind(userId).all();
  // Only recipes with a durable (Supabase-hosted) image. Raw Instagram/TikTok
  // CDN links expire within days and would rot inside the 24h cache; the card
  // gets the durable URL so the thumbnail never breaks.
  const candidates: CandidateRow[] = [];
  for (const row of (poolRes.results as CandidateRow[]) || []) {
    const durable = durablePreviewUrl(row as Record<string, unknown>);
    if (!durable) continue;
    candidates.push({ ...row, image_url: durable });
  }

  const picked = pickRecommendations({ profile, candidates, excludeIds, now });
  if (picked.length === 0) {
    return { eligible: true, reason: null, recipes: [] };
  }
  return {
    eligible: true,
    reason: reasonFor(profile),
    recipes: picked.map((r) => mapPickedRow(r as Record<string, unknown>)),
  };
}

type AiPick = {
  topic: string;
  hashtag: string;
  reason: string;
  recipe: {
    id: string; userId: string; title: string; imageUrl: string;
    mealTypes: string[]; customTags: string[]; durationMinutes: number | null;
    sourceUrl: string; ingredients: string[]; steps: string[];
  }
};

// Returns a durable (Supabase-hosted) preview URL for a recipe row, or null when
// the only image is an external URL (Instagram/FB CDN, etc.) that can expire or
// block hotlinking from a logged-out browser. Prefers a Supabase image_url, else
// the re-hosted publicUrl inside preview_image. Used to keep missing/broken
// thumbnails off the AI-picks ("Trending in health & nutrition") shelf.
const SUPABASE_PUBLIC_MARKER = '/storage/v1/object/public/';
export function durablePreviewUrl(row: Record<string, unknown>): string | null {
  const img = String(row.image_url ?? '');
  if (img.includes(SUPABASE_PUBLIC_MARKER)) return img;
  try {
    const pv = row.preview_image ? JSON.parse(String(row.preview_image)) : null;
    const url = pv && typeof pv.publicUrl === 'string' ? pv.publicUrl : '';
    if (url.includes(SUPABASE_PUBLIC_MARKER)) return url;
  } catch { /* malformed preview_image JSON */ }
  return null;
}

export async function getAiPicks(
  db: D1Database,
  kv: KVNamespace,
  gemini: (env: Env, prompt: string) => Promise<string>,
  env: Partial<Env>,
  prefs: { diet?: string; cuisine?: string; cookingFor?: string } = {}
): Promise<AiPick[]> {
  // v3: personalizes by diet, cuisine, cookingFor (dropped mealTypes and skill)
  const cuisineSorted = prefs.cuisine
    ? prefs.cuisine.split(',').map(s => s.trim().toLowerCase()).sort().join(',')
    : 'all';
  const cacheKey = `ai-picks:v5:${prefs.diet || 'any'}:${cuisineSorted}:${prefs.cookingFor || 'any'}`;
  const cached = await kv.get(cacheKey);
  if (cached) return JSON.parse(cached) as AiPick[];

  // Fetch a pool of candidate recipes from D1 so Gemini picks from real titles
  // Require a durable (Supabase-hosted) preview so the shelf never shows a
  // missing/broken thumbnail. External Instagram/FB CDN image_urls expire and
  // block hotlinking from a logged-out browser, so they're excluded at the query.
  const candidateRows = await db.prepare(
    `SELECT id, user_id, title, image_url, preview_image, meal_types, custom_tags, duration_minutes, source_url, ingredients, steps
     FROM recipes
     WHERE shared_with_friends = 1 AND hidden_at IS NULL
       AND (image_url LIKE '%/storage/v1/object/public/%' OR (preview_image IS NOT NULL AND preview_image != ''))
     ORDER BY RANDOM() LIMIT 40`
  ).all();
  // Only include recipes with clean, structured ingredients and steps (not Instagram captions)
  const isCleanList = (items: string[]) =>
    items.length > 0 &&
    items.every(s =>
      s.length <= 200 &&                          // no paragraph-length items
      !/\d+[Kk]?\s+likes/i.test(s) &&            // no engagement metrics
      !/\d+\s+comments/i.test(s) &&
      !/@\w{3,}/.test(s) &&                       // no @handles
      !/^\s*#\w+/.test(s)                         // not a hashtag line
    );

  const candidates = (candidateRows.results as Array<Record<string, unknown>>).filter(r => {
    if (durablePreviewUrl(r) === null) return false; // guard malformed preview_image
    try {
      const steps: string[] = JSON.parse(String(r.steps || '[]'));
      const ingredients: string[] = JSON.parse(String(r.ingredients || '[]'));
      return isCleanList(ingredients) && isCleanList(steps);
    } catch { return false; }
  });
  if (!candidates.length) return [];

  const titleList = candidates.map(r => String(r.title)).join('\n');
  const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9, \-]/g, '').slice(0, 200);
  const contextParts: string[] = [];
  if (prefs.diet) contextParts.push(`diet=${sanitize(prefs.diet)}`);
  if (prefs.cuisine) contextParts.push(`preferred cuisines=${sanitize(prefs.cuisine)}`);
  if (prefs.cookingFor) contextParts.push(`cooking for=${sanitize(prefs.cookingFor)}`);
  const prefsNote = contextParts.length > 0
    ? `User context: ${contextParts.join(', ')}.`
    : '';

  const prompt = `You are a cooking trend analyst. ${prefsNote} Below is a list of real recipes. Pick 3 that best match current trending health or nutrition topics. For each pick, name the topic, create a hashtag, write a one-sentence reason why this recipe fits the trend, and copy the recipe title EXACTLY as it appears in the list. Return ONLY a JSON array with no markdown:\n[{"topic":"string","hashtag":"string","reason":"one sentence why this fits the trend","match":"exact recipe title from list"}]\n\nRecipes:\n${titleList}`;

  let parsed: Array<{ topic: string; hashtag: string; reason: string; match: string }> = [];
  try {
    const raw = await gemini(env as Env, prompt);
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    parsed = JSON.parse(cleaned);
  } catch (err) {
    console.error('[getAiPicks] Gemini parse/call failed:', err);
    return [];
  }

  // Build a lookup map from title → candidate row
  const byTitle = new Map(candidates.map(r => [String(r.title).toLowerCase(), r]));

  const picks: AiPick[] = [];
  for (const item of parsed.slice(0, 3)) {
    const row = byTitle.get(item.match?.toLowerCase()) ?? null;
    if (row) {
      picks.push({
        topic: item.topic,
        hashtag: item.hashtag,
        reason: item.reason || '',
        recipe: {
          id: String(row.id),
          userId: String(row.user_id || ''),
          title: String(row.title),
          imageUrl: durablePreviewUrl(row) ?? String(row.image_url),
          mealTypes: JSON.parse(String(row.meal_types || '[]')),
          customTags: JSON.parse(String(row.custom_tags || '[]')),
          durationMinutes: row.duration_minutes != null ? Number(row.duration_minutes) : null,
          sourceUrl: String(row.source_url || ''),
          ingredients: JSON.parse(String(row.ingredients || '[]')),
          steps: JSON.parse(String(row.steps || '[]')),
        }
      });
    }
  }

  if (picks.length > 0) {
    await kv.put(cacheKey, JSON.stringify(picks), { expirationTtl: 604800 }); // 7 days
  }
  return picks;
}

type FriendRecipeItem = {
  friendName: string;
  friendId: string;
  avatarUrl?: string | null;
  recipe: {
    id: string;
    title: string;
    imageUrl: string | null;
    sourceUrl: string;
    mealTypes: string[];
    customTags: string[];
    durationMinutes: number | null;
    createdAt: string;
    ingredients: string[];
    steps: string[];
  }
};

export async function getFriendActivity(
  db: D1Database,
  userId: string
): Promise<Array<{
  id: number;
  type: string;
  message: string;
  friendName: string | null;
  fromUserId?: string;
  // Generic id of the friend the activity is "from". Populated for save /
  // share / cook events from data.saverId / data.sharerId / data.cookerId
  // and for friend_request from data.fromUserId. Lets the UI link the
  // avatar to that friend's recipes drawer regardless of activity type.
  friendUserId?: string;
  avatarUrl?: string | null;
  resolved?: boolean;
  recipe: { id: string; userId: string; title: string; imageUrl: string | null; sourceUrl: string; ingredients: string[]; steps: string[]; customTags: string[] } | null;
  createdAt: string;
  read: boolean;
}>> {
  const rows = await db.prepare(
    `SELECT id, type, message, data, created_at, read FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 10`
  ).bind(userId).all();

  const parsed = (rows.results as Array<Record<string, unknown>>).map(r => ({
    id: Number(r.id),
    type: String(r.type),
    message: String(r.message),
    data: JSON.parse(String(r.data || '{}')),
    createdAt: String(r.created_at),
    read: Boolean(r.read),
  }));

  // Friend_request notifications are "resolved" once the pending row is gone
  // (either accepted or declined). One query fetches all still-pending senders
  // for this recipient, then we check each notification against the set.
  const pendingRows = await db.prepare(
    `SELECT from_user_id FROM friend_requests WHERE to_user_id = ? AND status = 'pending'`
  ).bind(userId).all<{ from_user_id: string }>();
  const pendingFromUserIds = new Set(
    (pendingRows.results || []).map(r => String(r.from_user_id))
  );

  // Collect unique recipeIds for batch fetch — bounded to ≤10 by the LIMIT 10 in the notifications query above
  const recipeIds = [...new Set(
    parsed
      .map(item => (item.data as Record<string, unknown>).recipeId as string | undefined)
      .filter((id): id is string => Boolean(id))
  )];

  // Batch fetch recipes in one query. shared_with_friends = 1 gate matches
  // the rest of the friends-feed surface and catches the public→private
  // toggle case: notifications fired when a recipe was public get cleanly
  // dropped from the activity feed once the owner makes it private. The
  // filter on parsed.filter(...) below drops the now-empty notification.
  // Fetch by id with only the hidden_at gate. The public/private gate is
  // applied per-notification-type in the filter below: generic feed items
  // still require shared_with_friends = 1 (so a public→private toggle drops
  // them), but "someone saved/shared YOUR recipe" types resolve even when
  // private — the viewer is the owner / an explicit share recipient and has
  // a legitimate right to see it.
  const recipeMap = new Map<string, { id: string; title: string; imageUrl: string | null; sourceUrl: string; ingredients: string[]; steps: string[]; customTags: string[]; ownerId: string; isPublic: boolean }>();
  if (recipeIds.length > 0) {
    const placeholders = recipeIds.map(() => '?').join(', ');
    const recipeRows = await db.prepare(
      `SELECT id, user_id, shared_with_friends, title, image_url, source_url, ingredients, steps, custom_tags FROM recipes WHERE id IN (${placeholders}) AND hidden_at IS NULL`
    ).bind(...recipeIds).all();
    for (const r of (recipeRows.results as Array<Record<string, unknown>>)) {
      recipeMap.set(String(r.id), {
        id: String(r.id),
        title: String(r.title),
        imageUrl: r.image_url ? String(r.image_url) : null,
        sourceUrl: r.source_url ? String(r.source_url) : '',
        ingredients: (() => { try { return JSON.parse(String(r.ingredients || '[]')); } catch { return []; } })(),
        steps: (() => { try { return JSON.parse(String(r.steps || '[]')); } catch { return []; } })(),
        customTags: (() => { try { return JSON.parse(String(r.custom_tags || '[]')); } catch { return []; } })(),
        ownerId: String(r.user_id),
        isPublic: Number(r.shared_with_friends) === 1,
      });
    }
  }

  // Types where the viewer is entitled to see the recipe even if it's
  // private: they own it (someone saved it) or it was explicitly shared
  // with them.
  const OWNER_VISIBLE_TYPES = new Set(['friend_saved_your_recipe', 'friend_shared_recipe', 'reward_granted']);

  // Resolve actor display names LIVE from profiles. The notification message
  // and data.friendName are baked at event time, so they go stale when the
  // actor renames — and the stale-vs-live mismatch makes the explicit
  // "saved your recipe" and generic "saved X" variants carry different names,
  // breaking the client-side dedup (duplicate rows, old + new name). Looking
  // the name up by actor id keeps the feed fresh and lets dedup collapse.
  // Recipe actors (saver/sharer/cooker) plus the friend_request sender
  // (fromUserId) — the latter so the activity feed can show the requester's
  // avatar. friend_request still renders its NAME from item.message (the
  // dedup keys depend on that), so we only use fromUserId for the avatar.
  // friend_accepted notifications are the outlier: handleAcceptFriendRequest
  // writes the accepter's id under `friendId` (not fromUserId), so include
  // it here too — without this, the activity row falls back to the colored
  // initial even when the accepter has an avatar in their profile.
  const actorIds = [...new Set(
    parsed.flatMap(item => {
      const d = item.data as Record<string, unknown>;
      return [d.saverId, d.sharerId, d.cookerId, d.fromUserId, d.friendId]
        .filter((v): v is string => typeof v === 'string' && v.length > 0);
    })
  )];
  const actorNameById = new Map<string, string>();
  const actorAvatarById = new Map<string, string>();
  // Actors whose profile row EXISTS (even if nameless). Lets us tell a
  // nameless relay profile (row present, display_name NULL → show the generic)
  // apart from a genuinely missing/deleted profile (no row → keep the baked
  // message name, which is a real name we'd otherwise lose).
  const actorRowFound = new Set<string>();
  if (actorIds.length > 0) {
    const ph = actorIds.map(() => '?').join(', ');
    const actorRows = await db.prepare(
      `SELECT user_id, display_name, avatar_url FROM profiles WHERE user_id IN (${ph}) AND deleted_at IS NULL`
    ).bind(...actorIds).all();
    for (const r of (actorRows.results as Array<Record<string, unknown>>)) {
      actorRowFound.add(String(r.user_id));
      if (r.display_name) actorNameById.set(String(r.user_id), String(r.display_name));
      if (r.avatar_url) actorAvatarById.set(String(r.user_id), String(r.avatar_url));
    }
  }

  return parsed
    .filter(item => {
      // friend_request items have no recipeId and pass through unaffected.
      const recipeId = (item.data as Record<string, unknown>).recipeId as string | undefined;
      if (!recipeId) return true;
      const rec = recipeMap.get(recipeId);
      // Drop notifications referencing a deleted/hidden recipe.
      if (!rec) return false;
      // Public recipes always pass. Private recipes only pass for the
      // owner-visible types above (keeps the public→private drop intact for
      // generic feed items like friend_saved_recipe / friend_cooked_recipe).
      if (rec.isPublic) return true;
      return OWNER_VISIBLE_TYPES.has(item.type);
    })
    .map(item => {
      const d = item.data as Record<string, unknown>;
      const recipeId = d.recipeId as string | undefined;
      const fromUserId = typeof d.fromUserId === 'string' ? d.fromUserId : undefined;
      const saverId = typeof d.saverId === 'string' ? d.saverId : undefined;
      const sharerId = typeof d.sharerId === 'string' ? d.sharerId : undefined;
      const cookerId = typeof d.cookerId === 'string' ? d.cookerId : undefined;
      // friend_accepted stores the accepter under `friendId` rather than the
      // recipe-actor keys above; include it so the avatar + tap-to-open-drawer
      // both resolve for that type.
      const friendIdFromData = typeof d.friendId === 'string' ? d.friendId : undefined;
      // Live name by recipe-actor id first; fall back to the baked name,
      // then the first word of the baked message (friend_request path).
      const actorId = saverId ?? sharerId ?? cookerId;
      const liveName = (actorId ? actorNameById.get(actorId) : undefined)
        ?? (friendIdFromData ? actorNameById.get(friendIdFromData) : undefined);
      // When the actor's profile row EXISTS but carries no name (a relay /
      // Hide-My-Email signup), show the friendly generic instead of the baked
      // name/message, which for those users is a gibberish handle. If the row
      // is absent (deleted/missing profile) we keep the baked message name —
      // it's a real name we'd otherwise lose. friend_request items have no
      // actorId/friendIdFromData here, so they keep the message-derived name
      // (the dedup path the comment above relies on).
      const namelessActor =
        (actorId != null && actorRowFound.has(actorId) && !actorNameById.has(actorId)) ||
        (friendIdFromData != null && actorRowFound.has(friendIdFromData) && !actorNameById.has(friendIdFromData));
      const friendName: string | null =
        liveName
        ?? (namelessActor ? GENERIC_DISPLAY_NAME : undefined)
        ?? (d.friendName as string | undefined)
        ?? item.message.split(' ')[0]
        ?? null;
      const friendUserId = fromUserId ?? saverId ?? sharerId ?? cookerId ?? friendIdFromData;
      // Avatar by friendUserId so friend_request (fromUserId) resolves too,
      // not just recipe actors.
      const avatarUrl = friendUserId ? (actorAvatarById.get(friendUserId) ?? null) : null;
      const resolved = item.type === 'friend_request' && fromUserId
        ? !pendingFromUserIds.has(fromUserId)
        : undefined;
      const rec = recipeId ? recipeMap.get(recipeId) : undefined;
      // Project to the public recipe shape. Carry ownerId through as `userId`
      // (matching every other feed source — friend drawer, recently-saved,
      // recently-shared, discovery). The share-link builder needs the recipe's
      // owner to construct `?recipe={id}&user={owner}`; without it, sharing a
      // recipe opened from this feed fell back to the viewer's own id, yielding
      // a link that resolved to "recipe not found" with no SMS/OG preview.
      // isPublic stays internal — it's used only by the privacy filter above.
      const recipe = rec
        ? {
            id: rec.id,
            userId: rec.ownerId,
            title: rec.title,
            imageUrl: rec.imageUrl,
            sourceUrl: rec.sourceUrl,
            ingredients: rec.ingredients,
            steps: rec.steps,
            customTags: rec.customTags,
          }
        : null;
      return {
        id: item.id,
        type: item.type,
        message: item.message,
        friendName,
        ...(fromUserId ? { fromUserId } : {}),
        ...(friendUserId ? { friendUserId } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(resolved !== undefined ? { resolved } : {}),
        recipe,
        createdAt: item.createdAt,
        read: item.read,
      };
    });
}

export async function getFriendsRecentlySaved(db: D1Database, userId: string): Promise<FriendRecipeItem[]> {
  // JOIN profiles so friendName is the current display_name, not the
  // connection-time snapshot. A stale snapshot here makes the same save
  // surface under an old name via /recently-saved while /activity carries
  // the live name — the two then miss each other in the client dedup.
  const friends = await db.prepare(
    `SELECT f.friend_id,
            COALESCE(NULLIF(p.display_name, ''), NULLIF(f.friend_name, '')) AS friend_name,
            p.avatar_url AS avatar_url
     FROM friends f
     LEFT JOIN profiles p ON p.user_id = f.friend_id AND p.deleted_at IS NULL
     WHERE f.user_id = ?`
  ).bind(userId).all();
  const items: FriendRecipeItem[] = [];
  for (const friend of (friends.results as Array<Record<string, unknown>>)) {
    const rows = await db.prepare(
      // Public saves only — private recipes (shared_with_friends NULL or 0)
      // stay in the saver's own collection and never surface to friends.
      // Mirrors the gate added to handleCreateRecipe's notification fanout
      // so /friends/activity and /friends/recently-saved agree.
      `SELECT id, title, source_url, image_url, meal_types, custom_tags, duration_minutes, created_at, ingredients, steps FROM recipes WHERE user_id = ? AND shared_with_friends = 1 AND hidden_at IS NULL ORDER BY created_at DESC LIMIT 2`
    ).bind(String(friend.friend_id)).all();
    for (const r of (rows.results as Array<Record<string, unknown>>)) {
      items.push({
        friendName: friend.friend_name ? String(friend.friend_name) : GENERIC_DISPLAY_NAME,
        friendId: String(friend.friend_id),
        avatarUrl: friend.avatar_url ? String(friend.avatar_url) : null,
        recipe: { id: String(r.id), userId: String(friend.friend_id), title: String(r.title), sourceUrl: r.source_url ? String(r.source_url) : null, imageUrl: r.image_url ? String(r.image_url) : null, mealTypes: JSON.parse(String(r.meal_types || '[]')), customTags: JSON.parse(String(r.custom_tags || '[]')), durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null, createdAt: String(r.created_at), ingredients: JSON.parse(String(r.ingredients || '[]')), steps: JSON.parse(String(r.steps || '[]')) }
      });
    }
  }
  return items.sort((a, b) => b.recipe.createdAt.localeCompare(a.recipe.createdAt)).slice(0, 8);
}

// === [S03] Recipe share endpoint ===
export async function getFriendsRecentlyShared(db: D1Database, userId: string): Promise<FriendRecipeItem[]> {
  // Query recipes shared directly with this user via recipe_shares table
  const rows = await db.prepare(
    `SELECT r.id, r.user_id, r.title, r.source_url, r.image_url, r.meal_types,
            r.custom_tags, r.duration_minutes, r.created_at, r.ingredients, r.steps,
            rs.created_at as shared_at, rs.sharer_id,
            p.display_name as sharer_name, p.avatar_url as sharer_avatar
     FROM recipe_shares rs
     JOIN recipes r ON r.id = rs.recipe_id
     LEFT JOIN profiles p ON p.user_id = rs.sharer_id AND p.deleted_at IS NULL
     WHERE rs.recipient_id = ? AND r.hidden_at IS NULL
     ORDER BY rs.created_at DESC
     LIMIT 10`
  ).bind(userId).all();

  return (rows.results as Array<Record<string, unknown>>).map((r) => ({
    friendName: r.sharer_name ? String(r.sharer_name) : GENERIC_DISPLAY_NAME,
    friendId: String(r.sharer_id),
    avatarUrl: r.sharer_avatar ? String(r.sharer_avatar) : null,
    recipe: {
      id: String(r.id),
      userId: String(r.user_id),
      title: String(r.title),
      sourceUrl: r.source_url ? String(r.source_url) : null,
      imageUrl: r.image_url ? String(r.image_url) : null,
      mealTypes: JSON.parse(String(r.meal_types || '[]')),
      customTags: JSON.parse(String(r.custom_tags || '[]')),
      durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null,
      createdAt: String(r.shared_at ?? r.created_at),
      ingredients: JSON.parse(String(r.ingredients || '[]')),
      steps: JSON.parse(String(r.steps || '[]')),
    },
  }));
}
// === [/S03] ===

export async function logCookEvent(db: D1Database, userId: string, recipeId: string): Promise<void> {
  await db.prepare(
    `INSERT INTO cook_events (user_id, recipe_id, cooked_at) VALUES (?, ?, ?)`
  ).bind(userId, recipeId, new Date().toISOString()).run();
}

async function handleGetSharedRecipe(request: Request, env: Env, token: string) {
  const shareLink = await env.DB.prepare(
    'SELECT * FROM share_links WHERE token = ?'
  ).bind(token).first<{ user_id: string; recipe_id: string }>();
  if (!shareLink) {
    return json({ error: 'Share link not found or expired' }, 404, withCors());
  }

  const row = await env.DB.prepare(
    'SELECT * FROM recipes WHERE user_id = ? AND id = ? AND hidden_at IS NULL'
  ).bind(shareLink.user_id, shareLink.recipe_id).first();
  if (!row) {
    return json({ error: 'Recipe not found' }, 404, withCors());
  }

  const recipe = rowToRecipe(row as Record<string, unknown>);
  const lastModified = new Date(recipe.updatedAt);
  const etag = makeEtag(`share-${token}-${recipe.updatedAt}`);
  const notModified = checkConditional(request, etag, lastModified);
  if (notModified) return notModified;

  return json({
    id: recipe.id,
    title: recipe.title,
    sourceUrl: recipe.sourceUrl || '',
    imageUrl: recipe.imageUrl || '',
    imagePath: recipe.imagePath || '',
    mealTypes: recipe.mealTypes || [],
    cuisines: recipe.cuisines || [],
    ingredients: recipe.ingredients || [],
    steps: recipe.steps || null,
    durationMinutes: recipe.durationMinutes || null,
    notes: recipe.notes || ''
  }, 200, cacheHeaders({
    visibility: 'public', maxAge: 300, etag, lastModified
  }));
}

// Heal an empty (no ingredients/steps) existing recipe from a re-save that
// carries content. Only fills columns the old row lacks — never overwrites a
// non-empty title/image. Used by the duplicate-detection path in
// handleCreateRecipe so a failed import the user re-saves gets repaired instead
// of dead-ending. Returns the refreshed recipe.
export async function backfillEmptyRecipe(
  env: Env,
  userId: string,
  recipeId: string,
  recipe: { title: string; imageUrl: string; ingredients: string[]; steps: string[] }
): Promise<Recipe> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE recipes
     SET ingredients = ?, steps = ?,
         title = CASE WHEN title IS NULL OR title = '' THEN ? ELSE title END,
         image_url = CASE WHEN image_url IS NULL OR image_url = '' THEN ? ELSE image_url END,
         updated_at = ?
     WHERE id = ? AND user_id = ?`
  ).bind(
    JSON.stringify(recipe.ingredients),
    JSON.stringify(recipe.steps),
    recipe.title,
    recipe.imageUrl,
    now,
    recipeId,
    userId
  ).run();
  return loadRecipe(env, userId, recipeId);
}

async function handleCreateRecipe(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  user: AuthenticatedUser
) {
  const body = await readJsonBody(request);
  const { recipe, previewImagePayload } = normalizeRecipePayload(body, user.userId);

  // Allowlist check at save time — defense in depth so a client that bypasses
  // /recipes/parse can't store an arbitrary URL. Only enforced when a
  // sourceUrl is actually supplied; recipes saved without a sourceUrl are
  // user-typed and have no external link to abuse.
  if (recipe.sourceUrl) {
    let parsedSource: URL;
    try {
      parsedSource = new URL(recipe.sourceUrl);
    } catch {
      throw new HttpError(400, 'sourceUrl must be a valid URL');
    }
    if (!['http:', 'https:'].includes(parsedSource.protocol)) {
      throw new HttpError(400, 'sourceUrl must use http or https');
    }
    if (!isAllowedSourceHost(parsedSource.hostname)) {
      throw new HttpError(400, 'Only TikTok, Instagram, Facebook, YouTube, Allrecipes, NYT Cooking, and Fresh Off The Grid links are supported right now.');
    }
    if (isFacebookLinkShim(parsedSource)) {
      throw new HttpError(400, 'That Facebook link is a redirect, not a recipe. Paste the reel or video link directly.');
    }
  }

  // Duplicate detection: a recipe with the same (user_id, source_url) already
  // exists. Never create a second row. Exact-URL match (tracking-param variants
  // intentionally not normalized — see spec). Replaces the old 60s window so
  // re-saves days apart are also caught.
  //
  // resolveDuplicate takes a known existing row for this (user_id, source_url)
  // and either heals an empty row from a content-bearing re-save, retries
  // enrichment on a still-empty row, or returns a pure dedup hit. Shared by the
  // pre-insert SELECT below and the post-insert UNIQUE-constraint catch (the
  // concurrent-save race) so both paths behave identically.
  const resolveDuplicate = async (dupeId: string): Promise<Response> => {
    const existing = await loadRecipe(env, user.userId, dupeId);
    const existingEmpty = existing.ingredients.length === 0 && existing.steps.length === 0;
    const incomingHasContent = recipe.ingredients.length > 0 || recipe.steps.length > 0;

    if (existingEmpty && incomingHasContent) {
      // Failed-import retry where the re-save carries content: heal the row.
      const refreshed = await backfillEmptyRecipe(env, user.userId, dupeId, recipe);
      return json({ recipe: refreshed, duplicate: true }, 200);
    }

    if (existingEmpty) {
      // Failed-import retry, re-save also empty: give enrichment another shot
      // on the EXISTING id (preserves the old after-60s retry path).
      ctx.waitUntil(
        enrichAfterSave(env, user.userId, dupeId, recipe.sourceUrl, recipe.title)
          .catch(err => console.error('[enrichAfterSave] failed', { recipeId: dupeId, err: String(err) }))
      );
      return json({ recipe: existing, duplicate: true }, 200);
    }

    // Existing row already has content -> pure dedup, no write.
    return json({ recipe: existing, duplicate: true }, 200);
  };

  if (recipe.sourceUrl) {
    const dupe = await env.DB.prepare(
      `SELECT id FROM recipes WHERE user_id = ? AND source_url = ? ORDER BY created_at DESC LIMIT 1`
    ).bind(user.userId, recipe.sourceUrl).first() as { id: string } | null;

    if (dupe) {
      return await resolveDuplicate(dupe.id);
    }
  }

  const effectivePreviewPayload =
    previewImagePayload && hasPreviewUpload(previewImagePayload)
      ? previewImagePayload
      : deriveImplicitPreviewPayload(recipe.imageUrl, env);
  const preview = await persistPreviewImage(effectivePreviewPayload, env, user.userId, recipe.id);
  if (preview) {
    recipe.previewImage = preview;
    recipe.imagePath = buildImagePath(recipe.id);
    recipe.imageUrl = preview.publicUrl || recipe.imageUrl;
  }

  try {
    await env.DB.prepare(
      `INSERT INTO recipes (id, user_id, title, source_url, image_url, image_path, meal_types, cuisines, custom_tags, ingredients, steps, duration_minutes, notes, preview_image, shared_with_friends, provenance, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      recipe.id, recipe.userId, recipe.title, recipe.sourceUrl, recipe.imageUrl,
      recipe.imagePath ?? null, JSON.stringify(recipe.mealTypes),
      JSON.stringify(recipe.cuisines || []),
      JSON.stringify(recipe.customTags || []),
      JSON.stringify(recipe.ingredients),
      JSON.stringify(recipe.steps), recipe.durationMinutes, recipe.notes || '',
      recipe.previewImage ? JSON.stringify(recipe.previewImage) : null,
      recipe.sharedWithFriends ? 1 : 0,
      recipe.provenance ?? null,
      recipe.createdAt, recipe.updatedAt
    ).run();
  } catch (err) {
    // A concurrent save of the same (user_id, source_url) can slip past the
    // SELECT above and race us here. The partial UNIQUE index
    // idx_recipes_user_source_unique makes the loser's INSERT fail; resolve to
    // the winning row and return the dedup response instead of a 500.
    const msg = err instanceof Error ? err.message : String(err);
    if (recipe.sourceUrl && /UNIQUE constraint failed/i.test(msg)) {
      const dupe = await env.DB.prepare(
        `SELECT id FROM recipes WHERE user_id = ? AND source_url = ? ORDER BY created_at DESC LIMIT 1`
      ).bind(user.userId, recipe.sourceUrl).first() as { id: string } | null;
      if (dupe) {
        return await resolveDuplicate(dupe.id);
      }
    }
    throw err;
  }
  await updateCollectionMeta(env, user.userId, { countDelta: 1 });

  // A new save changes the taste profile; drop the cached picked-for-you
  // shelf so the next Discover visit recomputes. Best-effort: the entry
  // expires in 24h regardless. Guarded because some test envs omit KV.
  if (env.AI_PICKS_CACHE && typeof env.AI_PICKS_CACHE.delete === 'function') {
    ctx.waitUntil(
      env.AI_PICKS_CACHE.delete(pickedForYouCacheKey(user.userId))
        .catch((err: unknown) => console.log('[picked-for-you] kv delete failed', { userId: user.userId, error: String(err) }))
    );
  }

  // Notify friends that this user saved a recipe.
  //
  // If the saved recipe is a copy of another user's recipe (the request body
  // includes `originalUserId`), the original owner gets a more specific
  // "saved your recipe" notification instead of the generic one. This applies
  // even if the original owner is not yet a friend of the saver — the act of
  // saving someone's recipe is itself a connection signal.
  const originalUserId = typeof (body as Record<string, unknown> | null)?.originalUserId === 'string'
    ? String((body as Record<string, unknown>).originalUserId)
    : null;
  const notifyOwnerSeparately = !!(originalUserId && originalUserId !== user.userId);

  const [friendRows, profileRow] = await Promise.all([
    env.DB.prepare(`SELECT friend_id FROM friends WHERE user_id = ?`).bind(user.userId).all(),
    env.DB.prepare(`SELECT display_name FROM profiles WHERE user_id = ? AND deleted_at IS NULL`).bind(user.userId).first() as Promise<{ display_name?: string } | null>,
  ]);
  const saverName = profileRow?.display_name || 'Someone';
  const isPublic = Boolean(recipe.sharedWithFriends);
  // Only fan out friend_saved_recipe notifications when the recipe is
  // public. Private saves stay in the saver's collection only — friends
  // shouldn't see them in the activity feed (parallel change in
  // getFriendsRecentlySaved). The owner-specific friend_saved_your_recipe
  // below still fires regardless of public/private — the original creator
  // has a legitimate interest in knowing someone saved their recipe.
  if (isPublic) {
    for (const f of (friendRows.results as Array<{ friend_id: string }>)) {
      // Skip the original owner here — they get the specific
      // friend_saved_your_recipe notification below instead of the generic one.
      if (notifyOwnerSeparately && f.friend_id === originalUserId) continue;
      await addNotification(env, f.friend_id, {
        type: 'friend_saved_recipe',
        message: `${saverName} saved ${recipe.title}`,
        data: { saverId: user.userId, recipeId: recipe.id, friendName: saverName },
        createdAt: new Date().toISOString(),
      });
      // === [S05] Push notification to friend when a public recipe is saved ===
      sendPushToUser(env as any, f.friend_id, {
        title: 'ReciFriend',
        body: `${saverName} saved ${recipe.title}`,
        deepLink: `https://recifriend.com/recipes/${recipe.id}?user=${user.userId}`,
      }).catch(() => { /* silent — push is best-effort */ });
      // === [/S05] ===
    }
  }

  // Specific notification to the original recipe owner: "{saver} saved your
  // recipe {title}". recipeId here points to the saver's new copy so the
  // entry dedups against /friends/recently-saved (when the owner is also a
  // friend of the saver) — both entries reference the same recipe id.
  if (notifyOwnerSeparately) {
    await addNotification(env, originalUserId!, {
      type: 'friend_saved_your_recipe',
      message: `${saverName} saved your recipe ${recipe.title}`,
      data: { saverId: user.userId, recipeId: recipe.id, friendName: saverName },
      createdAt: new Date().toISOString(),
    });
    sendPushToUser(env as any, originalUserId!, {
      title: 'ReciFriend',
      body: `${saverName} saved your recipe ${recipe.title}`,
      deepLink: `https://recifriend.com/recipes/${recipe.id}?user=${user.userId}`,
    }).catch(() => { /* silent — push is best-effort */ });
  }

  // Notify admin of user activity — fires only on genuine new inserts, not dedup hits.
  // TEMPORARILY DISABLED while iterating: every save burns one Resend send and we're
  // close to the free-tier monthly quota. Uncomment to re-enable after testing.
  // ctx.waitUntil(sendEmailNotification(
  //   env,
  //   'elisa.widjaja@gmail.com',
  //   `Recipe saved by ${user.email}`,
  //   `<div style="font-family:sans-serif;padding:24px;"><strong>${user.email}</strong> saved a recipe: <strong>${recipe.title}</strong></div>`
  // ));

  // Kick off enrichment asynchronously — response returns in ~300ms, enrichment
  // runs up to 30s in the background. B1: silent on failure. Gated with AND so
  // web-drawer saves that already carry partial data aren't overwritten by a
  // re-enrichment pass. Symmetric with enrichAfterSave's internal empty check.
  if (recipe.sourceUrl && recipe.ingredients.length === 0 && recipe.steps.length === 0) {
    ctx.waitUntil(
      enrichAfterSave(env, user.userId, recipe.id, recipe.sourceUrl, recipe.title)
        .catch(err => console.error('[enrichAfterSave] failed', { recipeId: recipe.id, err: String(err) }))
    );
  }

  return json({ recipe, duplicate: false }, 201);
}

async function handleGetOgImage(request: Request) {
  const body = await readJsonBody(request);
  const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim() : '';

  if (!sourceUrl) {
    throw new HttpError(400, 'sourceUrl is required');
  }

  const imageUrl = await fetchOgImage(sourceUrl);

  return json({ imageUrl: imageUrl || '' });
}

export async function handleParseRecipe(request: Request, env: Env, ctx: ExecutionContext) {
  const body = await readJsonBody(request);
  const rawSourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim() : '';

  if (!rawSourceUrl) {
    throw new HttpError(400, 'sourceUrl is required');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawSourceUrl);
  } catch (error) {
    throw new HttpError(400, 'sourceUrl must be a valid URL');
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new HttpError(400, 'sourceUrl must use http or https');
  }

  // Reject before any network fetch — the allowlist is the cheapest filter we
  // have, so failing fast here saves a redirect-resolve round trip on
  // obviously-unsupported URLs.
  if (!isAllowedSourceHost(parsedUrl.hostname)) {
    throw new HttpError(400, 'Only TikTok, Instagram, Facebook, YouTube, Allrecipes, NYT Cooking, and Fresh Off The Grid links are supported right now.');
  }
  if (isFacebookLinkShim(parsedUrl)) {
    throw new HttpError(400, 'That Facebook link is a redirect, not a recipe. Paste the reel or video link directly.');
  }

  // Resolve iOS short URLs (vm.tiktok.com/xxx, youtu.be/xxx) to their
  // canonical form so oEmbed + og scraping work the same as when a user
  // pastes a full URL on web.
  const resolved = await resolveSourceUrl(parsedUrl.toString());
  try {
    parsedUrl = new URL(resolved);
  } catch {
    // Fall back to the original parsedUrl if resolution produced something bad.
  }

  // Re-check after redirect resolution. A short-URL host on the allowlist
  // (e.g. youtu.be, vm.tiktok.com) could in principle resolve to a non-
  // allowlisted destination if the platform ever links out — keep the
  // resolved URL inside the same allowlist before we save or fetch it.
  if (!isAllowedSourceHost(parsedUrl.hostname)) {
    throw new HttpError(400, 'That link redirected to an unsupported source.');
  }
  if (isFacebookLinkShim(parsedUrl)) {
    throw new HttpError(400, 'That Facebook link is a redirect, not a recipe. Paste the reel or video link directly.');
  }

  // KV cache lookup. Instagram aggressively rate-limits Cloudflare's
  // datacenter IPs — even when our retry strategy works, IG often serves
  // the stripped login wall on consecutive calls from the same edge.
  // Once any caller has successfully parsed a given URL, the next 7 days
  // of /recipes/parse calls for that URL skip the network fetch entirely.
  // Captions are immutable per post so a long TTL is safe.
  const canonicalUrl = parsedUrl.toString();
  const isTikTokSource = parsedUrl.hostname.includes('tiktok.com');
  // TikTok gets its own key version: entries written while TikTok's oEmbed
  // was returning no caption (late 2026) hold an empty generic result and
  // must not be served for their 7-day TTL.
  const parseCacheKey = isTikTokSource ? `parse:tt2:${canonicalUrl}` : `parse:${canonicalUrl}`;
  try {
    const cached = await env.AI_PICKS_CACHE.get(parseCacheKey, { type: 'json' }) as { title?: string; imageUrl?: string } | null;
    // Skip entries poisoned by IG's placeholder page before the guard below
    // existed (title "Instagram" / logo image); a live refetch overwrites them.
    if (cached && !isPlaceholderSocialImage(cached.imageUrl) && !isGenericInstagramTitle(cached.title)) {
      return json({ parsed: cached });
    }
  } catch {
    // Cache lookup is best-effort; on any error fall through to live fetch.
  }

  // TikTok: og tags on the page are generic ("TikTok - Make Your Day"), so the
  // caption comes from the page's embedded item JSON (fetchTikTokItem), with
  // oEmbed as a single backup attempt. oEmbed used to be the primary source
  // but stopped returning title/thumbnail_url in late 2026.
  if (isTikTokSource) {
    const ttItem = await fetchTikTokItem(parsedUrl.toString());
    if (ttItem?.caption) {
      const title = extractTikTokRecipeTitle(ttItem.caption);
      const tiktokParsed = {
        title,
        ingredients: [],
        steps: [],
        mealTypes: inferMealTypesFromTitle(title),
        cuisines: [],
        durationMinutes: null,
        imageUrl: ttItem.coverUrl
      };
      ctx?.waitUntil?.(
        env.AI_PICKS_CACHE.put(parseCacheKey, JSON.stringify(tiktokParsed), { expirationTtl: 7 * 24 * 60 * 60 })
      );
      return json({ parsed: tiktokParsed });
    }
    // Backup: one oEmbed attempt (was 4 when it was the primary source; it
    // now returns no caption, so retries would only burn the 4s budget).
    const TT_MAX_ATTEMPTS = 1;
    for (let attempt = 0; attempt < TT_MAX_ATTEMPTS; attempt++) {
      const isLast = attempt === TT_MAX_ATTEMPTS - 1;
      try {
        const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(parsedUrl.toString())}`;
        const oembedResponse = await fetch(oembedUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)',
            'Accept': 'application/json'
          }
        });
        if (!oembedResponse.ok) {
          if (isLast) break;
          continue;
        }
        const payload = await oembedResponse.json() as { title?: string; thumbnail_url?: string };
        const caption = (payload.title || '').trim();
        if (!caption) {
          if (isLast) break;
          continue;
        }
        const title = extractTikTokRecipeTitle(caption);
        const tiktokParsed = {
          title,
          ingredients: [],
          steps: [],
          mealTypes: inferMealTypesFromTitle(title),
          cuisines: [],
          durationMinutes: null,
          imageUrl: (payload.thumbnail_url || '').trim() || null
        };
        // Cache for 7 days so subsequent shares of the same TikTok URL
        // bypass IG/TT rate limits and respond instantly.
        ctx?.waitUntil?.(
          env.AI_PICKS_CACHE.put(parseCacheKey, JSON.stringify(tiktokParsed), { expirationTtl: 7 * 24 * 60 * 60 })
        );
        return json({ parsed: tiktokParsed });
      } catch {
        if (isLast) break;
      }
    }
    // Fall through to HTML parsing
  }

  const html = await fetchRecipeHtml(parsedUrl.toString(), { jinaApiKey: env.JINA_API_KEY });
  if (!html) {
    return json({ parsed: null });
  }

  const parsed = extractRecipeDetailsFromHtml(html, parsedUrl.toString());
  if (!parsed) {
    return json({ parsed: null });
  }

  // Instagram placeholder page survived every retry: never hand the logo to a
  // client (it would be re-hosted as the thumbnail) and never cache the junk
  // for 7 days. enrichAfterSave heals the generic title from the extraction.
  const placeholderImage = isPlaceholderSocialImage(parsed.imageUrl);
  if (placeholderImage) parsed.imageUrl = '';
  if (placeholderImage || isGenericInstagramTitle(parsed.title)) {
    return json({ parsed });
  }

  // TikTok reaching the generic HTML path means no caption was found — a
  // transient failure, so don't pin it in the cache for a week.
  if (isTikTokSource) {
    return json({ parsed });
  }

  // Cache for 7 days. Captions don't change per-URL.
  ctx?.waitUntil?.(
    env.AI_PICKS_CACHE.put(parseCacheKey, JSON.stringify(parsed), { expirationTtl: 7 * 24 * 60 * 60 })
  );
  return json({ parsed });
}

async function handleEnrichRecipe(request: Request, env: Env) {
  const body = await readJsonBody(request);
  const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const caption = typeof body.caption === 'string' ? body.caption.trim().slice(0, 10_000) : '';

  if (!sourceUrl) {
    throw new HttpError(400, 'sourceUrl is required');
  }

  // Allowlist check before any work — both fail-fast on the input and after
  // redirect resolution. Same gate as /recipes/parse.
  let parsedInput: URL;
  try {
    parsedInput = new URL(sourceUrl);
  } catch {
    throw new HttpError(400, 'sourceUrl must be a valid URL');
  }
  if (!['http:', 'https:'].includes(parsedInput.protocol)) {
    throw new HttpError(400, 'sourceUrl must use http or https');
  }
  if (!isAllowedSourceHost(parsedInput.hostname)) {
    throw new HttpError(400, 'Only TikTok, Instagram, Facebook, YouTube, Allrecipes, NYT Cooking, and Fresh Off The Grid links are supported right now.');
  }
  if (isFacebookLinkShim(parsedInput)) {
    throw new HttpError(400, 'That Facebook link is a redirect, not a recipe. Paste the reel or video link directly.');
  }

  if (!env.GEMINI_API_KEY && !env.GEMINI_SERVICE_ACCOUNT_B64) {
    throw new HttpError(503, 'Enrichment service is not configured');
  }

  // Resolve short URLs once up front so every strategy sees the canonical form.
  const resolvedUrl = await resolveSourceUrl(sourceUrl);
  try {
    const resolvedHost = new URL(resolvedUrl).hostname;
    if (!isAllowedSourceHost(resolvedHost)) {
      throw new HttpError(400, 'That link redirected to an unsupported source.');
    }
    if (isFacebookLinkShim(new URL(resolvedUrl))) {
      throw new HttpError(400, 'That Facebook link is a redirect, not a recipe. Paste the reel or video link directly.');
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // Resolution produced an unparseable URL — fall through and let the chain
    // try the original sourceUrl; isAllowedSourceHost has already passed it.
  }

  const startedAt = Date.now();
  // og:image fetch runs in parallel with the strategy chain — it is never blocked by
  // (and never blocks) strategy fall-through.
  const ogImagePromise = fetchOgImage(resolvedUrl);

  const { result, winningStrategy } = await runEnrichmentChain(env, resolvedUrl, title, {
    structuredHtml,
    captionExtract,
    youtubeVideo,
    textInference,
    captionProvided: (e, cap) => geminiExtractFromCaption(e, cap, { lenient: true }),
    imageVision: facebookImageVision,
  }, caption);
  const ogImage = await ogImagePromise;

  console.log('[enrich]', {
    url: resolvedUrl,
    winningStrategy: winningStrategy ?? 'none',
    total_duration_ms: Date.now() - startedAt,
    ingredients_count: result.ingredients.length,
    steps_count: result.steps.length,
  });

  // Stamp 'title-only' on the response when the chain produced no
  // content. The frontend snackbar + Auto-fill UI gate key off this
  // flag — without it, an Auto-fill tap on a reel with no extractable
  // content would surface the misleading "rate-limited, try again"
  // copy and the button would stay visible.
  const empty = result.ingredients.length === 0 && result.steps.length === 0;
  const responseProvenance: 'extracted' | 'inferred' | 'title-only' | null =
    empty ? 'title-only' : (result.provenance ?? null);

  return json({
    enriched: {
      title: result.title || title,
      sourceUrl, // original input, not resolvedUrl — preserves today's behavior
      imageUrl: ogImage || result.imageUrl || '',
      mealTypes: result.mealTypes,
      cuisines: result.cuisines || [],
      ingredients: result.ingredients,
      steps: result.steps,
      durationMinutes: result.durationMinutes,
      notes: result.notes,
      provenance: responseProvenance,
    },
  });
}

async function handleUpdateRecipe(request: Request, env: Env, user: AuthenticatedUser, recipeId: string) {
  const existing = await loadRecipe(env, user.userId, recipeId);
  const body = await readJsonBody(request);
  const { recipe, previewImagePayload } = normalizeRecipePayload(body, user.userId, existing);

  const shouldRemoveImage = Boolean(previewImagePayload?.remove);
  if (shouldRemoveImage && existing.previewImage?.objectKey) {
    await deleteSupabaseObject(env, existing.previewImage.objectKey);
    recipe.previewImage = null;
    recipe.imagePath = null;
  }

  const hasUpload = previewImagePayload && hasPreviewUpload(previewImagePayload);
  // If the update sets imageUrl to a different external URL with no explicit
  // upload payload (e.g. background-enrichment PATCH discovers an og:image),
  // derive a payload from imageUrl so the worker re-hosts it on Supabase
  // instead of saving the raw external URL. Mirrors the create-path defense.
  const implicitRehostPayload =
    !hasUpload && recipe.imageUrl !== existing.imageUrl
      ? deriveImplicitPreviewPayload(recipe.imageUrl, env)
      : null;
  const effectivePreviewPayload = hasUpload ? previewImagePayload : implicitRehostPayload;
  if (effectivePreviewPayload) {
    if (existing.previewImage?.objectKey) {
      await deleteSupabaseObject(env, existing.previewImage.objectKey);
    }
    const preview = await persistPreviewImage(effectivePreviewPayload, env, user.userId, recipe.id);
    if (preview) {
      recipe.previewImage = preview;
      recipe.imagePath = buildImagePath(recipe.id);
      recipe.imageUrl = preview.publicUrl || recipe.imageUrl;
    }
  }

  // Clear provenance ONLY when the user has actually changed enrichment-
  // owned fields. Key presence is the wrong signal — buildApiRecipePayload
  // on the client always sends ingredients/steps/notes, even on no-op
  // updates like the public/private share toggle. Wiping provenance on
  // every PUT flipped blank-content recipes back to the legacy "Enhance
  // with AI" empty-state template the moment the share checkbox was
  // touched. Compare actual values instead.
  const stringArraysEqual = (a: unknown, b: unknown): boolean => {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  };
  const ingredientsChanged = 'ingredients' in body && !stringArraysEqual(body.ingredients, existing.ingredients);
  const stepsChanged = 'steps' in body && !stringArraysEqual(body.steps, existing.steps);
  const notesChanged = 'notes' in body && (body.notes || '') !== (existing.notes || '');
  const contentEdited = ingredientsChanged || stepsChanged || notesChanged;
  const effectiveProvenance = contentEdited ? null : (existing.provenance ?? null);

  await env.DB.prepare(
    `UPDATE recipes SET title = ?, source_url = ?, image_url = ?, image_path = ?, meal_types = ?, cuisines = ?, custom_tags = ?, ingredients = ?, steps = ?, duration_minutes = ?, notes = ?, preview_image = ?, shared_with_friends = ?, provenance = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`
  ).bind(
    recipe.title, recipe.sourceUrl, recipe.imageUrl, recipe.imagePath ?? null,
    JSON.stringify(recipe.mealTypes),
    JSON.stringify(recipe.cuisines || []),
    JSON.stringify(recipe.customTags || []),
    JSON.stringify(recipe.ingredients), JSON.stringify(recipe.steps),
    recipe.durationMinutes, recipe.notes || '',
    recipe.previewImage ? JSON.stringify(recipe.previewImage) : null,
    recipe.sharedWithFriends ? 1 : 0,
    effectiveProvenance,
    recipe.updatedAt,
    user.userId, recipe.id
  ).run();
  await updateCollectionMeta(env, user.userId, { countDelta: 0 });

  const updated: Recipe = { ...recipe, provenance: effectiveProvenance };
  return json({ recipe: updated });
}

// One-shot backfill that re-hosts stale external image_urls (Instagram/TikTok
// CDN URLs with expiring oh/oe signatures) onto Supabase storage. Iterates in
// caller-controlled batches; safe to call repeatedly until totalRemaining
// reaches zero. Default dryRun=true.
async function handleAdminMigrateImages(
  request: Request,
  env: Env,
  user: AuthenticatedUser
): Promise<Response> {
  const { isAdminEmail, writeAuditLog } = await import('./routes/admin');
  if (!isAdminEmail(user.email, env.ADMIN_EMAILS)) {
    return json({ code: 'FORBIDDEN', message: 'Not an admin' }, 403);
  }

  const body = (await request.json().catch(() => ({}))) as {
    dryRun?: boolean;
    batchSize?: number;
    hostnames?: string[];
    recipeIds?: string[];
  };
  const dryRun = body.dryRun !== false;
  // Each candidate triggers up to ~3 subrequests (source fetch, image fetch,
  // Supabase upload). Paid Workers ceiling is 1000 — keep generous headroom.
  const batchSize = Math.min(Math.max(body.batchSize ?? 10, 1), 200);
  const hostnames = Array.isArray(body.hostnames) && body.hostnames.length > 0
    ? body.hostnames.filter((h): h is string => typeof h === 'string' && h.length > 0)
    : ['cdninstagram.com', 'tiktokcdn'];
  if (hostnames.length === 0) {
    return json({ code: 'BAD_REQUEST', message: 'hostnames must be non-empty' }, 400);
  }
  const recipeIds = Array.isArray(body.recipeIds)
    ? body.recipeIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : null;

  const wherePatternSql = hostnames.map(() => 'image_url LIKE ?').join(' OR ');
  const patternValues = hostnames.map((h) => `%${h}%`);

  const totalRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM recipes WHERE (${wherePatternSql}) AND hidden_at IS NULL`
  ).bind(...patternValues).first<{ cnt: number }>();
  const totalRemaining = Number(totalRow?.cnt ?? 0);

  // When the caller pins specific recipeIds, target only those — skip the
  // hostname/created_at ordering. Useful for spot-fixing or verification
  // without churning through every candidate.
  const candidates = recipeIds && recipeIds.length > 0
    ? await env.DB.prepare(
        `SELECT id, user_id, title, source_url, image_url FROM recipes
         WHERE id IN (${recipeIds.map(() => '?').join(',')}) AND hidden_at IS NULL`
      ).bind(...recipeIds).all<{ id: string; user_id: string; title: string; source_url: string; image_url: string }>()
    : await env.DB.prepare(
        `SELECT id, user_id, title, source_url, image_url FROM recipes
         WHERE (${wherePatternSql}) AND hidden_at IS NULL
         ORDER BY created_at DESC
         LIMIT ?`
      ).bind(...patternValues, batchSize).all<{ id: string; user_id: string; title: string; source_url: string; image_url: string }>();

  type Status = 'rehosted' | 'cleared' | 'failed' | 'dry-run';
  const results: Array<{ id: string; title: string; userId: string; status: Status; oldUrl: string; newUrl?: string; reason?: string }> = [];

  for (const row of (candidates.results || [])) {
    const recipeId = String(row.id);
    const userId = String(row.user_id);
    const title = String(row.title || '');
    const sourceUrl = String(row.source_url || '');
    const oldUrl = String(row.image_url || '');

    if (dryRun) {
      results.push({ id: recipeId, title, userId, status: 'dry-run', oldUrl });
      continue;
    }

    try {
      const fresh = sourceUrl ? await fetchOgImage(sourceUrl) : null;
      const payload = deriveImplicitPreviewPayload(fresh, env);
      if (!payload) {
        await env.DB.prepare(
          'UPDATE recipes SET image_url = ?, image_path = NULL, preview_image = NULL WHERE id = ?'
        ).bind('', recipeId).run();
        results.push({ id: recipeId, title, userId, status: 'cleared', oldUrl, reason: 'no og:image from source' });
        continue;
      }

      const preview = await persistPreviewImage(payload, env, userId, recipeId);
      if (!preview?.publicUrl) {
        await env.DB.prepare(
          'UPDATE recipes SET image_url = ?, image_path = NULL, preview_image = NULL WHERE id = ?'
        ).bind('', recipeId).run();
        results.push({ id: recipeId, title, userId, status: 'cleared', oldUrl, reason: 'rehost upload returned no publicUrl' });
        continue;
      }

      await env.DB.prepare(
        'UPDATE recipes SET image_url = ?, image_path = ?, preview_image = ? WHERE id = ?'
      ).bind(
        preview.publicUrl,
        buildImagePath(recipeId),
        JSON.stringify(preview),
        recipeId
      ).run();
      results.push({ id: recipeId, title, userId, status: 'rehosted', oldUrl, newUrl: preview.publicUrl });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      results.push({ id: recipeId, title, userId, status: 'failed', oldUrl, reason });
    }
  }

  const counts = {
    rehosted: results.filter((r) => r.status === 'rehosted').length,
    cleared: results.filter((r) => r.status === 'cleared').length,
    failed: results.filter((r) => r.status === 'failed').length,
    dryRun: results.filter((r) => r.status === 'dry-run').length,
  };

  if (!dryRun) {
    await writeAuditLog(env.DB, {
      adminEmail: user.email || 'unknown',
      action: 'migrate-images',
      payload: { batchSize, hostnames, totalRemaining, counts },
    });
  }

  return json({
    dryRun,
    hostnames,
    batchSize,
    totalRemaining,
    processed: results.length,
    counts,
    results,
  });
}

async function handleDeleteRecipe(env: Env, user: AuthenticatedUser, recipeId: string) {
  const recipe = await loadRecipe(env, user.userId, recipeId);
  if (recipe.previewImage?.objectKey) {
    await deleteSupabaseObject(env, recipe.previewImage.objectKey);
  }
  await env.DB.prepare(
    'DELETE FROM recipes WHERE user_id = ? AND id = ?'
  ).bind(user.userId, recipeId).run();
  // Clear orphan rows that reference this recipe so friends' activity feeds
  // and recently-shared sections don't show stale, untappable items.
  await env.DB.prepare(
    `DELETE FROM notifications WHERE json_extract(data, '$.recipeId') = ?`
  ).bind(recipeId).run();
  await env.DB.prepare(
    'DELETE FROM recipe_shares WHERE recipe_id = ?'
  ).bind(recipeId).run();
  await updateCollectionMeta(env, user.userId, { countDelta: -1 });
  return new Response(null, { status: 204, headers: withCors() });
}

export async function handleReEnrichRecipe(
  env: Env,
  user: AuthenticatedUser,
  recipeId: string,
  deps: { runEnrichmentChain?: typeof runEnrichmentChain } = {},
  caption?: string
) {
  if (!env.GEMINI_API_KEY && !env.GEMINI_SERVICE_ACCOUNT_B64) {
    throw new HttpError(503, 'Enrichment service is not configured');
  }

  // loadRecipe already filters by user_id and throws 404 for missing/other-owner rows.
  const existing = await loadRecipe(env, user.userId, recipeId);

  if (!existing.sourceUrl) {
    throw new HttpError(400, 'source_url required for re-enrich');
  }

  const resolvedUrl = await resolveSourceUrl(existing.sourceUrl);
  const runChain = deps.runEnrichmentChain ?? runEnrichmentChain;
  // Facebook reels are login-walled from the worker's datacenter IPs, so the
  // chain can only recover their content from a caller-supplied caption (the
  // iOS Share Extension's on-device residential fetch, or an admin paste via
  // the admin re-enrich endpoint). Mirror handleEnrichRecipe: always wire
  // captionProvided; runEnrichmentChain only invokes it when a caption is
  // actually present and the source is FB.
  // Pasted caption wins; otherwise fall back to the per-URL cached caption
  // (cached during the original import's /recipes/enrich) so a FB reel can be
  // re-enriched in one click without re-pasting the caption.
  let effectiveCaption = (caption ?? '').trim().slice(0, 10_000);
  if (!effectiveCaption) {
    try {
      const c = await env.AI_PICKS_CACHE?.get(`caption:${resolvedUrl}`);
      if (typeof c === 'string' && c) effectiveCaption = c.slice(0, 10_000);
    } catch { /* best-effort cache read */ }
  }
  const { result, winningStrategy } = await runChain(env, resolvedUrl, existing.title, {
    structuredHtml,
    captionExtract,
    youtubeVideo,
    textInference,
    captionProvided: (e, cap) => geminiExtractFromCaption(e, cap, { lenient: true }),
    imageVision: facebookImageVision,
  }, effectiveCaption || undefined);
  ensureEstimatedDuration(result);

  console.log('[re-enrich]', {
    recipeId,
    url: resolvedUrl,
    winningStrategy: winningStrategy ?? 'none',
    provenance: result.provenance ?? null,
    ingredients_count: result.ingredients.length,
    steps_count: result.steps.length,
  });

  // Preserve-on-empty: refuse to overwrite existing content with a blank result.
  // "Empty" = BOTH ingredients and steps returned empty, matching the spec and
  // the symmetric guard in enrichAfterSave. A partial chain result (e.g., a
  // shopping list without steps) still goes through — we treat partial data as
  // better than nothing.
  if (result.ingredients.length === 0 && result.steps.length === 0) {
    // Content is preserved, but a confident non-food verdict still lands:
    // re-enrich is the heal path for junk already on the community shelf,
    // and without this stamp the discover filter could never drop the row.
    if (result.isFood === false) {
      const now = new Date().toISOString();
      await env.DB.prepare(
        `UPDATE recipes SET is_food = ?, updated_at = ? WHERE user_id = ? AND id = ?`
      ).bind(0, now, user.userId, recipeId).run();
    }
    return json({ recipe: existing });
  }

  const now = new Date().toISOString();
  // image_url is intentionally NOT updated (same policy as enrichAfterSave).
  // A broken title (generic FB placeholder or a raw caption dump) is replaced
  // with the extracted dish name; a clean/user-set title is preserved.
  const healedTitle = looksLikeBrokenTitle(existing.title) && result.title ? result.title : existing.title;
  await env.DB.prepare(
    `UPDATE recipes
     SET title = ?, ingredients = ?, steps = ?, meal_types = ?, cuisines = ?, duration_minutes = ?, notes = ?, provenance = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`
  ).bind(
    healedTitle,
    JSON.stringify(result.ingredients),
    JSON.stringify(result.steps),
    JSON.stringify(result.mealTypes),
    JSON.stringify(result.cuisines || []),
    result.durationMinutes,
    result.notes || '',
    result.provenance ?? null,
    now,
    user.userId,
    recipeId
  ).run();
  // Bump version so the frontend's lightweight syncRecipesFromApi check
  // refetches and picks up the re-enrichment results across views/devices.
  await updateCollectionMeta(env, user.userId, { countDelta: 0 });

  const refreshed: Recipe = {
    ...existing,
    title: healedTitle,
    ingredients: result.ingredients,
    steps: result.steps,
    mealTypes: result.mealTypes,
    cuisines: result.cuisines,
    durationMinutes: result.durationMinutes,
    notes: result.notes || '',
    provenance: result.provenance ?? null,
    updatedAt: now,
  };
  return json({ recipe: refreshed });
}

// Admin-only re-enrich: lets an admin re-run the enrichment chain on ANY user's
// recipe (e.g. to fix hallucinated content from the old implementation). Reuses
// handleReEnrichRecipe unchanged by resolving the recipe's owner and acting as
// them, so the shared enrichment functions and the import flow are untouched.
export async function handleAdminReEnrichRecipe(
  env: Env,
  user: AuthenticatedUser,
  recipeId: string,
  deps: { runEnrichmentChain?: typeof runEnrichmentChain } = {},
  caption?: string
): Promise<Response> {
  const { isAdminEmail, writeAuditLog } = await import('./routes/admin');
  if (!isAdminEmail(user.email, env.ADMIN_EMAILS)) {
    return json({ code: 'FORBIDDEN', message: 'Not an admin' }, 403);
  }

  const ownerRow = await env.DB.prepare(
    'SELECT user_id FROM recipes WHERE id = ?'
  ).bind(recipeId).first<{ user_id: string }>();
  if (!ownerRow?.user_id) {
    throw new HttpError(404, 'Recipe not found');
  }
  const ownerId = String(ownerRow.user_id);

  // Act as the owner so handleReEnrichRecipe's owner-scoped loadRecipe/UPDATE resolve.
  const ownerUser: AuthenticatedUser = { userId: ownerId, claims: {} };
  const response = await handleReEnrichRecipe(env, ownerUser, recipeId, deps, caption);

  await writeAuditLog(env.DB, {
    adminEmail: user.email || 'unknown',
    action: 're-enrich',
    targetUserId: ownerId,
    targetRecipeId: recipeId,
  });

  return response;
}

async function handleImageRequest(
  request: Request,
  url: URL,
  env: Env,
  user: AuthenticatedUser | null,
  recipeId: string
) {
  let row: Record<string, unknown> | null = null;
  if (user?.userId) {
    row = await env.DB.prepare(
      'SELECT * FROM recipes WHERE user_id = ? AND id = ?'
    ).bind(user.userId, recipeId).first();
  }
  if (!row) {
    row = await env.DB.prepare(
      'SELECT * FROM recipes WHERE id = ? AND hidden_at IS NULL LIMIT 1'
    ).bind(recipeId).first();
  }
  if (!row) {
    throw new HttpError(404, 'Recipe preview not found');
  }
  const recipe = rowToRecipe(row as Record<string, unknown>);
  if (!recipe.previewImage?.objectKey) {
    throw new HttpError(404, 'Recipe preview not found');
  }

  const etag = makeEtag(recipe.previewImage.objectKey);
  const notModified = checkConditional(request, etag);
  if (notModified) return notModified;

  const objectResponse = await fetchSupabaseObject(env, recipe.previewImage.objectKey);
  const headers = new Headers(withCors());
  const contentType =
    recipe.previewImage.contentType ||
    objectResponse.headers.get('Content-Type') ||
    objectResponse.headers.get('content-type') ||
    'application/octet-stream';
  headers.set('Content-Type', contentType);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('ETag', etag);
  headers.set('X-Image-Source', recipe.previewImage.objectKey);

  const requestedSize = Number(url.searchParams.get('size'));
  if (Number.isFinite(requestedSize) && requestedSize > 0) {
    headers.set('X-Image-Resize', `${requestedSize}`);
    // TODO: Integrate Cloudflare Images for real resizing once enabled.
  }

  return new Response(objectResponse.body, { status: 200, headers });
}

// ── Friends route handlers ───────────────────────────────────────────

export async function resolveEmailFromUserId(db: D1Database, userId: string): Promise<string | null> {
  const row = await db.prepare(
    'SELECT email FROM profiles WHERE user_id = ? AND deleted_at IS NULL'
  ).bind(userId).first<{ email: string }>();
  return row?.email ?? null;
}

// Curated accounts surfaced in the friend-suggestion shelf when a user's real
// social graph (friend-of-friend) is thin. They go through the normal
// friend-request flow — no auto-accept. Order matters: founder first.
// Both emails are owner-controlled and are already in METRICS_EXCLUDED_EMAILS,
// so seeded connections don't inflate the has_friends activation segment.
export const SEEDED_SUGGESTIONS: ReadonlyArray<{ email: string; label: string }> = [
  { email: 'elisa.widjaja@gmail.com', label: 'ReciFriend Founder' },
  { email: 'mochislime02@gmail.com', label: 'Top contributor' },
];

export async function handleFriendSuggestions(
  db: D1Database,
  userId: string
): Promise<{
  suggestions: Array<
    | { userId: string; name: string; avatarUrl: string | null; foundingChefAt: string | null; kind: 'fof'; mutualCount: number; requestSent: boolean }
    | { userId: string; name: string; avatarUrl: string | null; foundingChefAt: string | null; kind: 'seed'; label: string; requestSent: boolean }
  >;
}> {
  // Pre-load this user's pending sent-request set so we can surface a
  // requestSent flag on each suggestion (instead of excluding them — that
  // dropped the "Requested" card from the list after relaunch).
  // Accepted friendships are still excluded by the friends-table NOT IN
  // clauses, so cards disappear once the request becomes a connection.
  const sentRows = await db.prepare(
    'SELECT to_user_id FROM friend_requests_sent WHERE from_user_id = ?'
  ).bind(userId).all<{ to_user_id: string }>();
  const sentToIds = new Set((sentRows.results || []).map(r => String(r.to_user_id)));

  // --- FOF pass (no GROUP_CONCAT, no name leak) ---
  // Excludes already-friends AND any user this person previously dismissed
  // via the X on a suggestion card (dismissed_suggestions).
  const fofRows = await db.prepare(`
    SELECT
      f2.friend_id                  AS userId,
      p.display_name                AS name,
      p.avatar_url                  AS avatarUrl,
      p.founding_chef_at            AS foundingChefAt,
      COUNT(DISTINCT f1.friend_id)  AS mutualCount
    FROM friends f1
    JOIN friends f2 ON f2.user_id = f1.friend_id
    JOIN profiles p ON p.user_id = f2.friend_id
    WHERE f1.user_id = ?
      AND f2.friend_id != ?
      AND f2.friend_id NOT IN (SELECT friend_id FROM friends WHERE user_id = ?)
      AND f2.friend_id NOT IN (SELECT dismissed_user_id FROM dismissed_suggestions WHERE user_id = ?)
      AND p.deleted_at IS NULL
      -- Hide nameless profiles (relay/Hide-My-Email signups we couldn't name);
      -- a card showing a gibberish handle reads as spam.
      AND p.display_name IS NOT NULL AND TRIM(p.display_name) <> ''
    GROUP BY f2.friend_id
    -- Primary signal is shared friends; break ties by how many (non-hidden)
    -- recipes the candidate has, so active cooks surface above empty accounts
    -- when several share the same mutual count.
    ORDER BY mutualCount DESC,
             (SELECT COUNT(*) FROM recipes r
              WHERE r.user_id = f2.friend_id AND r.hidden_at IS NULL) DESC
    LIMIT 10
  `).bind(userId, userId, userId, userId).all<{ userId: string; name: string; avatarUrl: string | null; foundingChefAt: string | null; mutualCount: number }>();

  const fofSuggestions = (fofRows.results || [])
    // Guard in JS too: the SQL filters nameless rows, but this keeps a
    // gibberish/blank name from ever reaching a suggestion card if one slips
    // through (e.g. a row not yet caught by the backfill).
    .filter(row => row.name && String(row.name).trim())
    .map(row => ({
      userId: row.userId,
      name: row.name,
      avatarUrl: row.avatarUrl ?? null,
      foundingChefAt: row.foundingChefAt ?? null,
      kind: 'fof' as const,
      mutualCount: row.mutualCount,
      requestSent: sentToIds.has(row.userId),
    }));

  if (fofSuggestions.length >= 5) {
    return { suggestions: fofSuggestions };
  }

  // --- Seeded fallback ---
  // FOF is thin (< 5). Instead of suggesting unlabeled strangers, top up with a
  // small, curated set of labeled accounts (founder + a top contributor),
  // resolved by email. These use the normal friend-request flow — no
  // auto-accept. Excludes self, already-friends, and dismissed, mirroring FOF;
  // a pending sent-request is surfaced (requestSent) rather than excluded.
  const alreadySuggested = new Set(fofSuggestions.map(s => s.userId));
  const seedEmails = SEEDED_SUGGESTIONS.map(s => s.email);
  const emailPlaceholders = seedEmails.map(() => '?').join(', ');

  const seedRows = await db.prepare(`
    SELECT p.user_id AS userId, p.display_name AS name, p.avatar_url AS avatarUrl, p.founding_chef_at AS foundingChefAt, p.email AS email
    FROM profiles p
    WHERE p.email IN (${emailPlaceholders})
      AND p.user_id != ?
      AND p.user_id NOT IN (SELECT friend_id FROM friends WHERE user_id = ?)
      AND p.user_id NOT IN (SELECT dismissed_user_id FROM dismissed_suggestions WHERE user_id = ?)
      AND p.deleted_at IS NULL
      AND p.display_name IS NOT NULL AND TRIM(p.display_name) <> ''
  `).bind(...seedEmails, userId, userId, userId).all<{
    userId: string;
    name: string;
    avatarUrl: string | null;
    foundingChefAt: string | null;
    email: string;
  }>();

  const labelByEmail = new Map(SEEDED_SUGGESTIONS.map(s => [s.email, s.label]));
  const orderByEmail = new Map(SEEDED_SUGGESTIONS.map((s, i) => [s.email, i]));

  const seedSuggestions = (seedRows.results || [])
    .filter(row => !alreadySuggested.has(row.userId))
    .filter(row => row.name && String(row.name).trim())
    // Preserve config order (founder first) regardless of DB row order.
    .sort((a, b) => (orderByEmail.get(a.email) ?? 99) - (orderByEmail.get(b.email) ?? 99))
    .map(row => ({
      userId: row.userId,
      name: row.name,
      avatarUrl: row.avatarUrl ?? null,
      foundingChefAt: row.foundingChefAt ?? null,
      kind: 'seed' as const,
      label: labelByEmail.get(row.email) || '',
      requestSent: sentToIds.has(row.userId),
    }));

  return { suggestions: [...fofSuggestions, ...seedSuggestions] };
}

async function handleDismissSuggestion(request: Request, env: Env, user: AuthenticatedUser) {
  const body = await readJsonBody(request);
  const targetId = typeof body.userId === 'string' ? body.userId.trim() : '';
  if (!targetId) throw new HttpError(400, 'userId is required');
  if (targetId === user.userId) {
    return json({ ok: true }, 200, withCors());
  }
  await env.DB.prepare(
    'INSERT OR IGNORE INTO dismissed_suggestions (user_id, dismissed_user_id) VALUES (?, ?)'
  ).bind(user.userId, targetId).run();
  return json({ ok: true }, 200, withCors());
}

// Renders a 28px avatar for email bodies. If avatarUrl is set, emits an
// <img>; otherwise emits a colored circle with the first letter, picking
// the color via the same hash → palette mapping as the in-app avatar
// (apps/recipe-ui/src/lib/avatarColor.js) so the email matches the app UI.
// Span-based fallback works in Gmail / Apple Mail / iOS Mail / Outlook 365;
// classic Outlook desktop falls back to a square.
const EMAIL_AVATAR_PALETTE = ['#7c3aed', '#10b981', '#f59e0b', '#ef4444', '#06b6d4'];
function emailAvatarColor(id: string): string {
  if (!id) return EMAIL_AVATAR_PALETTE[0];
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = id.charCodeAt(i) + ((hash << 5) - hash);
  return EMAIL_AVATAR_PALETTE[Math.abs(hash) % EMAIL_AVATAR_PALETTE.length];
}
function renderEmailAvatar(opts: { displayName: string; avatarUrl?: string | null; userId?: string }): string {
  if (opts.avatarUrl) {
    return `<img src="${opts.avatarUrl}" width="28" height="28" alt="" style="width: 28px; height: 28px; border-radius: 50%; vertical-align: middle; margin-right: 8px; object-fit: cover;" />`;
  }
  const letter = (opts.displayName || '?').charAt(0).toUpperCase();
  const color = emailAvatarColor(opts.userId || '');
  return `<span style="display: inline-block; width: 28px; height: 28px; line-height: 28px; border-radius: 50%; background-color: ${color}; color: #fff; text-align: center; font-weight: 600; font-size: 13px; vertical-align: middle; margin-right: 8px;">${letter}</span>`;
}

async function handleSendFriendRequest(request: Request, env: Env, user: AuthenticatedUser, ctx: ExecutionContext) {
  const body = await readJsonBody(request);
  let email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  // userId path: frontend passes userId directly (avoids exposing emails in API responses)
  if (!email && typeof body.userId === 'string' && body.userId.trim()) {
    const resolved = await resolveEmailFromUserId(env.DB, body.userId.trim());
    if (!resolved) throw new HttpError(404, 'User not found');
    email = resolved.toLowerCase();
  }

  if (!email) throw new HttpError(400, 'Email or userId is required');

  if (user.email && email === user.email.toLowerCase()) {
    throw new HttpError(400, 'You cannot add yourself as a friend');
  }

  const targetUser = await lookupUserByEmail(env, email);
  if (!targetUser) {
    // User not on ReciFind yet — send an invite instead
    const existingInvite = await env.DB.prepare(
      'SELECT 1 FROM pending_invites WHERE inviter_user_id = ? AND invited_email = ?'
    ).bind(user.userId, email).first();
    if (existingInvite) {
      throw new HttpError(409, 'You already invited this person');
    }
    const senderProfile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
    const inviteId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO pending_invites (id, inviter_user_id, inviter_email, inviter_name, invited_email, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(inviteId, user.userId, user.email || '', senderProfile.displayName, email, now).run();
    ctx.waitUntil(sendEmailNotification(
      env,
      email,
      `${senderProfile.displayName} invited you to ReciFriend`,
      `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
        <h2 style="margin: 0 0 16px; font-size: 20px; color: #1a1a1a;">You're invited to ReciFriend!</h2>
        <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.5; color: #333;"><strong>${senderProfile.displayName}</strong> invited you to join <a href="https://recifriend.com/friends" style="color: #6200EA; text-decoration: none;">ReciFriend</a> and share recipes together.</p>
        <a href="https://recifriend.com/friends?invite_token=${inviteId}" style="display: inline-block; background: #6200EA; color: #fff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-size: 16px; font-weight: 500;">Join ReciFriend</a>
        <p style="margin: 24px 0 0; font-size: 13px; color: #999;">Once you create an account, you'll automatically be connected with ${senderProfile.displayName}.</p>
      </div>`
    ));
    return json({ success: true, invited: true, message: 'Invite sent' }, 201);
  }

  const existingFriend = await env.DB.prepare(
    'SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?'
  ).bind(user.userId, targetUser.id).first();
  if (existingFriend) {
    throw new HttpError(409, 'You are already friends with this user');
  }

  const existingSent = await env.DB.prepare(
    'SELECT 1 FROM friend_requests_sent WHERE from_user_id = ? AND to_user_id = ?'
  ).bind(user.userId, targetUser.id).first();
  if (existingSent) {
    throw new HttpError(409, 'Friend request already sent');
  }

  const existingIncoming = await env.DB.prepare(
    'SELECT 1 FROM friend_requests WHERE to_user_id = ? AND from_user_id = ?'
  ).bind(user.userId, targetUser.id).first();
  if (existingIncoming) {
    throw new HttpError(409, 'This user has already sent you a friend request. Check your requests.');
  }

  const senderProfile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const now = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO friend_requests (to_user_id, from_user_id, from_email, from_name, to_email, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(targetUser.id, user.userId, user.email || '', senderProfile.displayName, email, 'pending', now),
    env.DB.prepare(
      'INSERT INTO friend_requests_sent (from_user_id, to_user_id) VALUES (?, ?)'
    ).bind(user.userId, targetUser.id)
  ]);

  await addNotification(env, targetUser.id, {
    type: 'friend_request',
    message: `${senderProfile.displayName} sent you a friend request`,
    data: { fromUserId: user.userId, fromEmail: user.email || '' },
    createdAt: now
  });

  const senderAvatar = renderEmailAvatar({
    displayName: senderProfile.displayName,
    avatarUrl: senderProfile.avatarUrl,
    userId: user.userId,
  });
  ctx.waitUntil(sendEmailNotification(
    env,
    email,
    `${senderProfile.displayName}'s request to add you on ReciFriend`,
    `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
      <h2 style="margin: 0 0 16px; font-size: 20px; color: #1a1a1a;">${senderProfile.displayName}'s request to add you</h2>
      <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.5; color: #333;">${senderAvatar}<strong>${senderProfile.displayName}</strong> wants to add you as a friend on <a href="https://recifriend.com/friends" style="color: #6200EA; text-decoration: none;">ReciFriend</a> and share recipes together.</p>
      <a href="https://recifriend.com/friend-requests?accept_friend=${encodeURIComponent(user.userId)}" style="display: inline-block; background: #6200EA; color: #fff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-size: 16px; font-weight: 500;">Accept</a>
      <p style="margin: 24px 0 0; font-size: 13px; color: #999;">You received this because someone sent you a friend request on ReciFriend.</p>
    </div>`
  ));

  // === [S05] Push notification to recipient ===
  ctx.waitUntil(sendPushToUser(env as any, targetUser.id, {
    title: 'ReciFriend',
    body: `${senderProfile.displayName} wants to connect on ReciFriend`,
    deepLink: 'https://recifriend.com/friend-requests',
  }).catch(() => { /* silent — push is best-effort */ }));
  // === [/S05] ===

  return json({ success: true, message: 'Friend request sent' }, 201);
}

async function handleListFriendRequests(env: Env, user: AuthenticatedUser) {
  const result = await env.DB.prepare(
    `SELECT fr.from_user_id, fr.from_email, fr.to_user_id,
            fr.to_email, fr.status, fr.created_at,
            COALESCE(NULLIF(p.display_name, ''), NULLIF(fr.from_name, '')) AS from_name,
            p.avatar_url AS avatar_url
     FROM friend_requests fr
     LEFT JOIN profiles p ON p.user_id = fr.from_user_id AND p.deleted_at IS NULL
     WHERE fr.to_user_id = ? AND fr.status = ? LIMIT 100`
  ).bind(user.userId, 'pending').all();

  const requests = (result.results || []).map((row) => ({
    fromUserId: row.from_user_id as string,
    fromEmail: row.from_email as string,
    fromName: (row.from_name as string | null) || GENERIC_DISPLAY_NAME,
    toUserId: row.to_user_id as string,
    toEmail: row.to_email as string,
    status: row.status as string,
    avatarUrl: (row.avatar_url as string | null) ?? null,
    createdAt: row.created_at as string,
  }));

  return json({ requests });
}

async function handleListSentFriendRequests(env: Env, user: AuthenticatedUser) {
  const result = await env.DB.prepare(
    `SELECT fr.to_user_id, fr.to_email, fr.created_at,
            NULLIF(p.display_name, '') AS to_name,
            p.avatar_url AS avatar_url
     FROM friend_requests_sent frs
     JOIN friend_requests fr ON fr.to_user_id = frs.to_user_id AND fr.from_user_id = frs.from_user_id
     LEFT JOIN profiles p ON p.user_id = fr.to_user_id AND p.deleted_at IS NULL
     WHERE frs.from_user_id = ? LIMIT 100`
  ).bind(user.userId).all();

  const sent = (result.results || []).map((row) => ({
    toUserId: row.to_user_id as string,
    toEmail: row.to_email as string,
    toName: (row.to_name as string | null) || GENERIC_DISPLAY_NAME,
    avatarUrl: (row.avatar_url as string | null) ?? null,
    createdAt: row.created_at as string,
  }));

  return json({ sent });
}

async function handleListSentInvites(env: Env, user: AuthenticatedUser) {
  const result = await env.DB.prepare(
    'SELECT id, invited_email, created_at FROM pending_invites WHERE inviter_user_id = ? ORDER BY created_at DESC LIMIT 100'
  ).bind(user.userId).all();

  const invites = (result.results || []).map((row) => ({
    inviteId: row.id as string,
    toEmail: row.invited_email as string,
    createdAt: row.created_at as string,
  }));

  return json({ invites });
}

async function handleGetOpenInvite(env: Env, user: AuthenticatedUser): Promise<Response> {
  const existing = await env.DB.prepare(
    'SELECT token FROM open_invites WHERE inviter_user_id = ? LIMIT 1'
  ).bind(user.userId).first();
  return json({ token: existing ? (existing.token as string) : null });
}

async function handleAcceptInvite(request: Request, env: Env, user: AuthenticatedUser, ctx: ExecutionContext) {
  const body = await readJsonBody(request);
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!token) throw new HttpError(400, 'Invite token is required');

  const invite = await env.DB.prepare(
    'SELECT * FROM pending_invites WHERE id = ?'
  ).bind(token).first();
  if (!invite) throw new HttpError(404, 'Invite not found or already used');

  // Verify the current user's email matches the invited email
  if (user.email?.toLowerCase() !== (invite.invited_email as string).toLowerCase()) {
    throw new HttpError(403, 'This invite was sent to a different email address');
  }

  const inviterUserId = invite.inviter_user_id as string;
  const now = new Date().toISOString();

  // Fetch profiles for both users to populate friend_email/friend_name
  const newUserProfile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const inviterProfile = await getOrCreateProfile(env, inviterUserId, invite.inviter_email as string);

  // Create bilateral friend connection directly (no accept step needed)
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)').bind(inviterUserId, user.userId, newUserProfile.email, newUserProfile.displayName, now),
    env.DB.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)').bind(user.userId, inviterUserId, inviterProfile.email, inviterProfile.displayName, now),
    // Durable referral attribution: the email-invite path used to leave no
    // trace once pending_invites was deleted (Founding Chef program needs it).
    env.DB.prepare('INSERT OR IGNORE INTO open_invite_used (inviter_user_id, accepter_user_id, accepted_at) VALUES (?, ?, ?)').bind(inviterUserId, user.userId, now),
    env.DB.prepare('DELETE FROM pending_invites WHERE id = ?').bind(token),
  ]);
  ctx.waitUntil(addNotification(env, inviterUserId, {
    type: 'friend_request',
    message: `${newUserProfile.displayName} accepted your invite and joined ReciFriend!`,
    data: { fromUserId: user.userId, fromEmail: user.email || '' },
    createdAt: now,
  }));

  return json({ success: true, message: 'You are now connected!', inviterName: inviterProfile.displayName });
}

async function handleCheckInvites(env: Env, user: AuthenticatedUser, ctx: ExecutionContext) {
  if (!user.email) return json({ connected: [] });

  const result = await env.DB.prepare(
    'SELECT * FROM pending_invites WHERE LOWER(invited_email) = LOWER(?)'
  ).bind(user.email).all();

  const invites = result.results || [];
  if (invites.length === 0) return json({ connected: [] });

  const now = new Date().toISOString();
  const newUserProfile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const connected: string[] = [];

  for (const invite of invites) {
    const inviterUserId = invite.inviter_user_id as string;

    // Skip if already friends
    const existing = await env.DB.prepare(
      'SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?'
    ).bind(user.userId, inviterUserId).first();
    if (existing) {
      // Clean up the stale invite
      await env.DB.prepare('DELETE FROM pending_invites WHERE id = ?').bind(invite.id).run();
      continue;
    }

    const inviterProfile = await getOrCreateProfile(env, inviterUserId, invite.inviter_email as string);

    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)').bind(inviterUserId, user.userId, newUserProfile.email, newUserProfile.displayName, now),
      env.DB.prepare('INSERT OR IGNORE INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)').bind(user.userId, inviterUserId, inviterProfile.email, inviterProfile.displayName, now),
      // Durable referral attribution: the email-invite path used to leave no
      // trace once pending_invites was deleted (Founding Chef program needs it).
      env.DB.prepare('INSERT OR IGNORE INTO open_invite_used (inviter_user_id, accepter_user_id, accepted_at) VALUES (?, ?, ?)').bind(inviterUserId, user.userId, now),
      env.DB.prepare('DELETE FROM pending_invites WHERE id = ?').bind(invite.id),
    ]);

    connected.push(inviterProfile.displayName);

    ctx.waitUntil(addNotification(env, inviterUserId, {
      type: 'friend_request',
      message: `${newUserProfile.displayName} accepted your invite and joined ReciFriend!`,
      data: { fromUserId: user.userId, fromEmail: user.email || '' },
      createdAt: now,
    }));
  }

  return json({ connected });
}

async function handleCancelInvite(env: Env, user: AuthenticatedUser, inviteId: string) {
  const invite = await env.DB.prepare(
    'SELECT * FROM pending_invites WHERE id = ? AND inviter_user_id = ?'
  ).bind(inviteId, user.userId).first();
  if (!invite) throw new HttpError(404, 'Invite not found');

  await env.DB.prepare('DELETE FROM pending_invites WHERE id = ?').bind(inviteId).run();
  return json({ success: true });
}

async function handleAcceptFriendRequest(_request: Request, env: Env, user: AuthenticatedUser, fromUserId: string, ctx: ExecutionContext) {
  const friendReq = await env.DB.prepare(
    'SELECT * FROM friend_requests WHERE to_user_id = ? AND from_user_id = ? AND status = ?'
  ).bind(user.userId, fromUserId, 'pending').first();
  if (!friendReq) {
    throw new HttpError(404, 'Friend request not found');
  }

  const now = new Date().toISOString();
  const userProfile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const fromProfile = await getOrCreateProfile(env, fromUserId, friendReq.from_email as string);

  const friendA: Friend = {
    friendId: fromUserId,
    friendEmail: fromProfile.email,
    friendName: fromProfile.displayName,
    connectedAt: now
  };

  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(user.userId, fromUserId, fromProfile.email, fromProfile.displayName, now),
    env.DB.prepare(
      'INSERT INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(fromUserId, user.userId, userProfile.email, userProfile.displayName, now),
    env.DB.prepare(
      'DELETE FROM friend_requests WHERE to_user_id = ? AND from_user_id = ?'
    ).bind(user.userId, fromUserId),
    env.DB.prepare(
      'DELETE FROM friend_requests_sent WHERE from_user_id = ? AND to_user_id = ?'
    ).bind(fromUserId, user.userId)
  ]);

  await addNotification(env, fromUserId, {
    type: 'friend_accepted',
    message: `${userProfile.displayName} accepted your friend request`,
    data: { friendId: user.userId, friendEmail: userProfile.email },
    createdAt: now
  });

  // border-radius works in Gmail / Apple Mail / iOS Mail / Outlook 365 web; classic
  // Outlook desktop (Word renderer) will fall back to a square. Image hosted on
  // Supabase public bucket so no auth needed in the email client. When the
  // accepter has no avatar, fall back to a colored initial that matches the
  // in-app avatar palette (renderEmailAvatar).
  const avatarImg = renderEmailAvatar({
    displayName: userProfile.displayName,
    avatarUrl: userProfile.avatarUrl,
    userId: user.userId,
  });
  ctx.waitUntil(sendEmailNotification(
    env,
    fromProfile.email,
    `${userProfile.displayName} accepted your friend request on ReciFriend`,
    `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
      <h2 style="margin: 0 0 16px; font-size: 20px; color: #1a1a1a;">You're now connected!</h2>
      <p style="margin: 0 0 24px; font-size: 16px; line-height: 1.5; color: #333;">${avatarImg}<strong>${userProfile.displayName}</strong> accepted your friend request. You can now share recipes with each other on ReciFriend.</p>
      <a href="https://recifriend.com/friends" style="display: inline-block; background: #6200EA; color: #fff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-size: 16px; font-weight: 500;">Open ReciFriend</a>
      <p style="margin: 24px 0 0; font-size: 13px; color: #999;">You received this because your friend request was accepted on ReciFriend.</p>
    </div>`
  ));

  return json({ success: true, friend: friendA });
}

async function handleDeclineFriendRequest(env: Env, user: AuthenticatedUser, fromUserId: string) {
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM friend_requests WHERE to_user_id = ? AND from_user_id = ?'
    ).bind(user.userId, fromUserId),
    env.DB.prepare(
      'DELETE FROM friend_requests_sent WHERE from_user_id = ? AND to_user_id = ?'
    ).bind(fromUserId, user.userId)
  ]);
  return json({ success: true });
}

async function handleCancelSentFriendRequest(env: Env, user: AuthenticatedUser, toUserId: string) {
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM friend_requests WHERE to_user_id = ? AND from_user_id = ?'
    ).bind(toUserId, user.userId),
    env.DB.prepare(
      'DELETE FROM friend_requests_sent WHERE from_user_id = ? AND to_user_id = ?'
    ).bind(user.userId, toUserId),
    // Also drop the friend_request notification we created for the recipient
    // when the request was sent — without this, the row would remain in their
    // notifications table and continue to surface in their activity feed
    // (rendered with a checkmark via the `resolved` flag computed in
    // handleListNotifications). User wants the item fully cleared on cancel.
    env.DB.prepare(
      "DELETE FROM notifications WHERE user_id = ? AND type = 'friend_request' AND json_extract(data, '$.fromUserId') = ?"
    ).bind(toUserId, user.userId)
  ]);
  return json({ success: true });
}

async function handleListFriends(env: Env, user: AuthenticatedUser) {
  // JOIN profiles so friendName always reflects the current display_name,
  // not the snapshot baked at connection time (which goes stale after renames).
  const result = await env.DB.prepare(
    `SELECT f.friend_id, f.friend_email, f.connected_at,
            COALESCE(NULLIF(p.display_name, ''), NULLIF(f.friend_name, '')) AS friend_name,
            p.avatar_url AS avatar_url,
            p.founding_chef_at AS founding_chef_at
     FROM friends f
     LEFT JOIN profiles p ON p.user_id = f.friend_id AND p.deleted_at IS NULL
     WHERE f.user_id = ? LIMIT 100`
  ).bind(user.userId).all();

  const friends = (result.results || []).map((row) => ({
    friendId: row.friend_id as string,
    friendEmail: row.friend_email as string,
    friendName: (row.friend_name as string | null) || GENERIC_DISPLAY_NAME,
    avatarUrl: (row.avatar_url as string | null) ?? null,
    connectedAt: row.connected_at as string,
    foundingChefAt: (row.founding_chef_at as string | null) ?? null,
  }));

  return json({ friends });
}

async function handleCreateOpenInvite(
  request: Request,
  env: Env,
  user: AuthenticatedUser
): Promise<Response> {
  // Return existing token if one exists (permanent until explicitly regenerated)
  const existing = await env.DB.prepare(
    'SELECT token FROM open_invites WHERE inviter_user_id = ? LIMIT 1'
  ).bind(user.userId).first();

  if (existing) {
    return json({ token: existing.token as string });
  }

  const profile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const token = crypto.randomUUID();
  const now = new Date().toISOString();

  await env.DB.prepare(
    'INSERT INTO open_invites (token, inviter_user_id, inviter_name, created_at) VALUES (?, ?, ?, ?)'
  ).bind(token, user.userId, profile.displayName || null, now).run();

  return json({ token });
}

async function handleRegenerateOpenInvite(
  request: Request,
  env: Env,
  user: AuthenticatedUser
): Promise<Response> {
  const body = await request.json() as { generateNew?: boolean };
  const generateNew = body.generateNew !== false; // default true

  // Delete existing token
  await env.DB.prepare('DELETE FROM open_invites WHERE inviter_user_id = ?').bind(user.userId).run();

  if (!generateNew) {
    return json({ token: null });
  }

  const profile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const token = crypto.randomUUID();
  const now = new Date().toISOString();

  await env.DB.prepare(
    'INSERT INTO open_invites (token, inviter_user_id, inviter_name, created_at) VALUES (?, ?, ?, ?)'
  ).bind(token, user.userId, profile.displayName || null, now).run();

  return json({ token });
}

async function handleAcceptOpenInvite(
  request: Request,
  env: Env,
  user: AuthenticatedUser
): Promise<Response> {
  const body = await request.json() as { token?: string };
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!token) throw new HttpError(400, 'Token is required');

  const invite = await env.DB.prepare(
    'SELECT * FROM open_invites WHERE token = ?'
  ).bind(token).first();

  if (!invite) throw new HttpError(404, 'Invite not found or already used');

  const inviterUserId = invite.inviter_user_id as string;

  // Prevent self-connection
  if (inviterUserId === user.userId) {
    return json({ message: 'Cannot accept your own invite' });
  }

  // Check if already friends
  const existing = await env.DB.prepare(
    'SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?'
  ).bind(user.userId, inviterUserId).first();

  if (existing) {
    return json({ message: 'Already friends' });
  }

  // Block re-accept: if accepter has previously used this inviter's link, deny
  const previouslyUsed = await env.DB.prepare(
    'SELECT 1 FROM open_invite_used WHERE inviter_user_id = ? AND accepter_user_id = ?'
  ).bind(inviterUserId, user.userId).first();

  if (previouslyUsed) {
    return json({ message: 'Already used' });
  }

  const accepterProfile = await getOrCreateProfile(env, user.userId, user.email, user.claims);
  const inviterProfile = await getOrCreateProfile(env, inviterUserId, '');
  const now = new Date().toISOString();

  const inviterName = (invite.inviter_name as string | null) || null;

  await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(inviterUserId, user.userId, accepterProfile.email, accepterProfile.displayName, now),
    env.DB.prepare(
      'INSERT OR IGNORE INTO friends (user_id, friend_id, friend_email, friend_name, connected_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(user.userId, inviterUserId, inviterProfile.email, inviterProfile.displayName, now),
  ]);

  await env.DB.prepare(
    'INSERT OR IGNORE INTO open_invite_used (inviter_user_id, accepter_user_id, accepted_at) VALUES (?, ?, ?)'
  ).bind(inviterUserId, user.userId, now).run();

  // Notify the inviter. Match the shape used by handleAcceptInvite /
  // handleCheckInvites (type 'friend_request' with no pending friend_requests
  // row → the activity feed resolves it to "You and X are now connected").
  // The previous raw INSERT used an unrecognized 'invite_accepted' type, baked
  // no message, and assigned a UUID id (addNotification ids are the numeric
  // auto-increment that the feed reader parses with Number(id)) — so the
  // inviter's activity row rendered blank. Going through addNotification keeps
  // the ego-loop consistent across all three connect paths.
  await addNotification(env, inviterUserId, {
    type: 'friend_request',
    message: `${accepterProfile.displayName} accepted your invite and joined ReciFriend!`,
    data: { fromUserId: user.userId, fromEmail: user.email || '' },
    createdAt: now,
  });

  return json({ message: 'Connected!', inviterName });
}

async function handleRemoveFriend(env: Env, user: AuthenticatedUser, friendId: string) {
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM friends WHERE user_id = ? AND friend_id = ?'
    ).bind(user.userId, friendId),
    env.DB.prepare(
      'DELETE FROM friends WHERE user_id = ? AND friend_id = ?'
    ).bind(friendId, user.userId)
  ]);
  return json({ success: true });
}

async function handleGetFriendRecipes(request: Request, env: Env, user: AuthenticatedUser, friendId: string) {
  const friendship = await env.DB.prepare(
    'SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?'
  ).bind(user.userId, friendId).first();
  if (!friendship) {
    throw new HttpError(403, 'You are not friends with this user');
  }

  const friendMeta = await getCollectionMeta(env, friendId);
  const etag = makeEtag(`friend-recipes-v2-${friendId}-${friendMeta?.version ?? 0}`);
  const notModified = checkConditional(request, etag);
  if (notModified) return notModified;

  const result = await env.DB.prepare(
    'SELECT * FROM recipes WHERE user_id = ? AND shared_with_friends = 1 AND hidden_at IS NULL ORDER BY created_at DESC'
  ).bind(friendId).all();

  const sharedRecipes = (result.results || []).map((row) => {
    const r = rowToRecipe(row as Record<string, unknown>);
    return {
      id: r.id,
      userId: r.userId,
      title: r.title,
      sourceUrl: r.sourceUrl || '',
      imageUrl: r.imageUrl || '',
      imagePath: r.imagePath || null,
      mealTypes: r.mealTypes || [],
      cuisines: r.cuisines || [],
      customTags: r.customTags || [],
      isFavorite: Boolean((row as Record<string, unknown>).is_favorite),
      creator: r.creator || null,
      ingredients: r.ingredients || [],
      steps: r.steps || [],
      durationMinutes: r.durationMinutes || null,
      notes: r.notes || '',
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    };
  });

  return json({ recipes: sharedRecipes }, 200, cacheHeaders({
    visibility: 'private', maxAge: 60, etag,
    lastModified: friendMeta?.updatedAt ? new Date(friendMeta.updatedAt) : undefined
  }));
}

async function handleGetUserSharedRecipes(request: Request, env: Env, user: AuthenticatedUser, targetId: string) {
  if (targetId === user.userId) {
    return json({ recipes: [] }, 200, withCors());
  }

  const targetMeta = await getCollectionMeta(env, targetId);
  const etag = makeEtag(`user-shared-recipes-v2-${targetId}-${targetMeta?.version ?? 0}`);
  const notModified = checkConditional(request, etag);
  if (notModified) return notModified;

  const result = await env.DB.prepare(
    'SELECT * FROM recipes WHERE user_id = ? AND shared_with_friends = 1 AND hidden_at IS NULL ORDER BY created_at DESC'
  ).bind(targetId).all();

  const sharedRecipes = (result.results || []).map((row) => {
    const r = rowToRecipe(row as Record<string, unknown>);
    return {
      id: r.id,
      userId: r.userId,
      title: r.title,
      sourceUrl: r.sourceUrl || '',
      imageUrl: r.imageUrl || '',
      imagePath: r.imagePath || null,
      mealTypes: r.mealTypes || [],
      cuisines: r.cuisines || [],
      customTags: r.customTags || [],
      isFavorite: Boolean((row as Record<string, unknown>).is_favorite),
      creator: r.creator || null,
      ingredients: r.ingredients || [],
      steps: r.steps || [],
      durationMinutes: r.durationMinutes || null,
      notes: r.notes || '',
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    };
  });

  return json({ recipes: sharedRecipes }, 200, cacheHeaders({
    visibility: 'private', maxAge: 60, etag,
    lastModified: targetMeta?.updatedAt ? new Date(targetMeta.updatedAt) : undefined
  }));
}

// Stats shown in the Friend Drawer header/tabs when the viewer opens someone's
// drawer: how many shared recipes and friends the target has, plus the target's
// friends list for the Friends tab. The full list is only returned when the
// viewer is already friends with the target (or is the target); a non-friend
// viewer (suggestion preview) only gets the friends they have in common, so a
// stranger's social graph never leaks. Keyed by user id so it works for both an
// already-connected friend and a suggestion preview. Exported for unit testing.
type FriendViewPerson = { userId: string; name: string; avatarUrl: string | null; foundingChefAt: string | null };

export async function handleFriendViewStats(
  db: D1Database,
  viewerId: string,
  targetId: string
): Promise<{
  recipeCount: number;
  friendCount: number;
  mutualCount: number;
  // Kept for already-shipped clients (iOS builds) that render this list.
  mutualFriends: FriendViewPerson[];
  friendsListScope: 'all' | 'mutual';
  friends: Array<FriendViewPerson & { isMutual: boolean }>;
  foundingChefAt: string | null;
}> {
  // Shared-recipe count matches exactly what the Recipes tab lists.
  const recipeRow = await db.prepare(
    'SELECT COUNT(*) AS cnt FROM recipes WHERE user_id = ? AND shared_with_friends = 1 AND hidden_at IS NULL'
  ).bind(targetId).first<{ cnt: number }>();

  // friends is one row per direction, so the target's outgoing edges = their
  // friend count. The same scan tells us whether the viewer is one of them.
  const friendRow = await db.prepare(
    'SELECT COUNT(*) AS cnt, MAX(CASE WHEN friend_id = ? THEN 1 ELSE 0 END) AS viewerIsFriend FROM friends WHERE user_id = ?'
  ).bind(viewerId, targetId).first<{ cnt: number; viewerIsFriend: number | null }>();

  const canSeeAll = viewerId === targetId || Boolean(friendRow?.viewerIsFriend);

  // The target's friends, each flagged with whether the viewer is also friends
  // with them (LEFT JOIN on the viewer's edges), mutuals first. The viewer's
  // own row is excluded. When the viewer can't see the full list the trailing
  // flag restricts the rows to mutuals in SQL. Nameless / deleted profiles are
  // filtered so no gibberish row renders.
  const friendRows = await db.prepare(`
    SELECT
      f_t.friend_id      AS userId,
      p.display_name     AS name,
      p.avatar_url       AS avatarUrl,
      p.founding_chef_at AS foundingChefAt,
      CASE WHEN f_v.friend_id IS NULL THEN 0 ELSE 1 END AS isMutual
    FROM friends f_t
    JOIN profiles p ON p.user_id = f_t.friend_id
    LEFT JOIN friends f_v ON f_v.user_id = ? AND f_v.friend_id = f_t.friend_id
    WHERE f_t.user_id = ?
      AND f_t.friend_id <> ?
      AND p.deleted_at IS NULL
      AND p.display_name IS NOT NULL AND TRIM(p.display_name) <> ''
      AND (? = 1 OR f_v.friend_id IS NOT NULL)
    ORDER BY isMutual DESC, p.display_name
  `).bind(viewerId, targetId, viewerId, canSeeAll ? 1 : 0)
    .all<FriendViewPerson & { isMutual: number }>();

  const friends = (friendRows.results || [])
    .filter(row => row.name && String(row.name).trim())
    // Defense in depth: a non-friend viewer never receives a non-mutual row.
    .filter(row => canSeeAll || Boolean(row.isMutual))
    .map(row => ({
      userId: row.userId,
      name: row.name,
      avatarUrl: row.avatarUrl ?? null,
      foundingChefAt: row.foundingChefAt ?? null,
      isMutual: Boolean(row.isMutual),
    }));

  const mutualFriends = friends
    .filter(f => f.isMutual)
    .map(({ isMutual, ...person }) => person);

  // Founding Chef badge on the drawer header avatar. Read from profiles here
  // (rather than trusting the caller's friend object) so the badge shows no
  // matter which surface opened the drawer.
  const badgeRow = await db.prepare(
    'SELECT founding_chef_at FROM profiles WHERE user_id = ?'
  ).bind(targetId).first<{ founding_chef_at: string | null }>();

  return {
    recipeCount: recipeRow?.cnt ?? 0,
    friendCount: friendRow?.cnt ?? 0,
    mutualCount: mutualFriends.length,
    mutualFriends,
    friendsListScope: canSeeAll ? 'all' : 'mutual',
    friends,
    foundingChefAt: badgeRow?.founding_chef_at ?? null,
  };
}

async function handleGetNotifications(env: Env, user: AuthenticatedUser) {
  const result = await env.DB.prepare(
    'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50'
  ).bind(user.userId).all();

  const items = (result.results || []).map((row) => ({
    type: row.type as string,
    message: row.message as string,
    data: JSON.parse((row.data as string) || '{}'),
    createdAt: row.created_at as string,
    read: Boolean(row.read),
  }));

  return json({
    notifications: items,
    unreadCount: items.filter((n) => !n.read).length
  });
}

async function handleMarkNotificationsRead(env: Env, user: AuthenticatedUser) {
  await env.DB.prepare(
    'UPDATE notifications SET read = 1 WHERE user_id = ?'
  ).bind(user.userId).run();
  return json({ success: true });
}

// ── End friends route handlers ───────────────────────────────────────

async function loadRecipe(env: Env, userId: string, recipeId: string): Promise<Recipe> {
  const row = await env.DB.prepare(
    'SELECT * FROM recipes WHERE user_id = ? AND id = ?'
  ).bind(userId, recipeId).first();
  if (!row) {
    throw new HttpError(404, 'Recipe not found');
  }
  return rowToRecipe(row as Record<string, unknown>);
}

async function readJsonBody(request: Request): Promise<Record<string, any>> {
  const raw = await request.text();
  if (!raw) {
    throw new HttpError(400, 'Missing JSON body');
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('Body must be an object');
    }
    return parsed as Record<string, any>;
  } catch (error) {
    throw new HttpError(400, 'Body must be valid JSON');
  }
}

export function normalizeRecipePayload(
  payload: Record<string, any>,
  userId: string,
  existing?: Recipe
): NormalizedRecipePayload {
  const now = new Date().toISOString();
  const recipe: Recipe = existing
    ? { ...existing }
    : {
        id: crypto.randomUUID(),
        userId,
        title: '',
        sourceUrl: '',
        imageUrl: '',
        imagePath: null,
        mealTypes: [],
        cuisines: [],
        customTags: [],
        ingredients: [],
        steps: [],
        durationMinutes: null,
        createdAt: now,
        updatedAt: now,
        notes: '',
        previewImage: null,
        sharedWithFriends: true,
        provenance: null
      };

  recipe.updatedAt = now;

  if ('title' in payload || !existing) {
    const title = typeof payload.title === 'string' ? payload.title.trim() : '';
    if (!title) {
      throw new HttpError(400, 'Title is required');
    }
    recipe.title = title;
  }

  if ('sourceUrl' in payload || !existing) {
    recipe.sourceUrl = typeof payload.sourceUrl === 'string' ? payload.sourceUrl.trim() : '';
  }

  if ('imageUrl' in payload || !existing) {
    const incomingImage = typeof payload.imageUrl === 'string' ? payload.imageUrl.trim() : '';
    // Drop platform logo assets (IG placeholder page) so they never get
    // re-hosted as the recipe thumbnail, whichever client sent them.
    recipe.imageUrl = isPlaceholderSocialImage(incomingImage) ? '' : incomingImage;
  }

  if ('mealTypes' in payload || !existing) {
    recipe.mealTypes = sanitizeStringArray(payload.mealTypes);
  }

  if ('cuisines' in payload || !existing) {
    recipe.cuisines = sanitizeStringArray(payload.cuisines);
  }

  if ('customTags' in payload || !existing) {
    recipe.customTags = sanitizeCustomTags(payload.customTags);
  }

  if ('ingredients' in payload || !existing) {
    recipe.ingredients = sanitizeStringArray(payload.ingredients);
  }

  if ('steps' in payload || !existing) {
    recipe.steps = sanitizeStringArray(payload.steps);
  }

  if ('durationMinutes' in payload || !existing) {
    recipe.durationMinutes = sanitizeDuration(payload.durationMinutes);
  }

  if ('notes' in payload) {
    recipe.notes = typeof payload.notes === 'string' ? payload.notes.trim() : '';
  }

  if ('sharedWithFriends' in payload) {
    recipe.sharedWithFriends = Boolean(payload.sharedWithFriends);
  }

  if ('provenance' in payload) {
    const value = payload.provenance;
    if (value === 'extracted' || value === 'inferred' || value === 'title-only' || value === null) {
      recipe.provenance = value;
    } else if (value === undefined) {
      recipe.provenance = null;
    } else {
      throw new HttpError(400, 'provenance must be "extracted", "inferred", "title-only", or null');
    }
  } else if (!existing) {
    recipe.provenance = null;
  }

  return {
    recipe,
    previewImagePayload: extractPreviewImagePayload(payload.previewImage)
  };
}

function sanitizeStringArray(value: unknown): string[] {
  if (!value) {
    return [];
  }
  const values = Array.isArray(value) ? value : [value];
  return values
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => Boolean(entry));
}

// User-authored organizational tags on a recipe. Capped at 5 per recipe,
// 30 chars per tag; deduped case-insensitively within the recipe but
// stored with the user's original casing so display is unchanged.
export function sanitizeCustomTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seenLower = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 30);
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    out.push(trimmed);
    if (out.length >= 5) break;
  }
  return out;
}

function sanitizeDuration(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
  }
  return null;
}

function extractPreviewImagePayload(input: unknown): PreviewImagePayload | null {
  if (!input || typeof input !== 'object') {
    return null;
  }
  const value = input as Record<string, any>;
  const payload: PreviewImagePayload = {};
  if (typeof value.data === 'string' && value.data.trim()) {
    payload.data = value.data.trim();
  }
  if (typeof value.dataUrl === 'string' && value.dataUrl.trim()) {
    payload.dataUrl = value.dataUrl.trim();
  }
  if (typeof value.url === 'string' && value.url.trim()) {
    payload.url = value.url.trim();
  }
  if (typeof value.contentType === 'string' && value.contentType.trim()) {
    payload.contentType = value.contentType.trim();
  }
  if (typeof value.filename === 'string' && value.filename.trim()) {
    payload.filename = value.filename.trim();
  }
  if ('remove' in value) {
    payload.remove = Boolean(value.remove);
  }

  const hasField = Object.keys(payload).length > 0;
  return hasField ? payload : null;
}

function hasPreviewUpload(payload: PreviewImagePayload): boolean {
  return Boolean(payload.data || payload.dataUrl || payload.url);
}

// When a client save sets recipe.imageUrl but doesn't send a previewImage
// payload (iOS share extension, server-side enrichment patches), we still
// want the worker to fetch the URL and re-host it on Supabase. Otherwise
// raw Instagram/TikTok CDN URLs end up in image_url; their `oh`/`oe` signed
// params expire after ~a few days and the recipe's image 403s for everyone
// who doesn't already have the bytes in their HTTP cache. Returns null when
// the URL is already on our storage, empty, or an SVG placeholder data URI
// (those are client-side fallbacks, not real images).
function deriveImplicitPreviewPayload(
  imageUrl: string | undefined | null,
  env: Env
): PreviewImagePayload | null {
  const trimmed = (imageUrl || '').trim();
  if (!trimmed) return null;
  const supabaseBase = env.SUPABASE_URL ? env.SUPABASE_URL.replace(/\/$/, '') : '';
  if (supabaseBase && trimmed.startsWith(supabaseBase)) return null;
  if (trimmed.startsWith('data:image/svg')) return null;
  if (trimmed.startsWith('data:')) return { dataUrl: trimmed };
  return { url: trimmed };
}

async function persistPreviewImage(
  payload: PreviewImagePayload | null,
  env: Env,
  userId: string,
  recipeId: string
): Promise<ImageMetadata | null> {
  if (!payload || payload.remove) {
    return null;
  }
  let arrayBuffer: ArrayBuffer | null = null;
  let contentType = payload.contentType?.trim() || 'image/jpeg';
  let source: string | null = payload.url ?? null;

  if (payload.dataUrl) {
    const { mime, buffer } = parseDataUrl(payload.dataUrl);
    arrayBuffer = buffer;
    if (mime) {
      contentType = mime;
    }
  } else if (payload.data) {
    arrayBuffer = base64ToArrayBuffer(payload.data);
  } else if (payload.url) {
    try {
      const response = await fetch(payload.url, { cf: { cacheTtl: 60 } });
      if (!response.ok) {
        console.warn('Failed to download preview image from URL:', payload.url, response.status);
        return null;
      }
      const buffer = await response.arrayBuffer();
      arrayBuffer = buffer;
      contentType = response.headers.get('content-type') || contentType;
    } catch (error) {
      console.warn('Error downloading preview image:', error);
      return null;
    }
  } else {
    return null;
  }

  if (!arrayBuffer) {
    return null;
  }

  if (arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
    throw new HttpError(413, 'Preview image is larger than 5MB limit');
  }

  const objectKey = buildSupabaseObjectKey(userId, recipeId);
  const publicUrl = await uploadToSupabaseStorage(env, objectKey, arrayBuffer, contentType);

  return {
    objectKey,
    contentType,
    size: arrayBuffer.byteLength,
    uploadedAt: new Date().toISOString(),
    source,
    publicUrl
  };
}

function parseDataUrl(dataUrl: string) {
  const match = dataUrl.match(/^data:([^;,]+)((?:;[^,]+)*?),(.*)$/s);
  if (!match) {
    throw new HttpError(400, 'Invalid data URL for preview image');
  }
  const [, mime, params = '', dataPart = ''] = match;
  const isBase64 = params.split(';').some((param) => param.trim().toLowerCase() === 'base64');
  if (isBase64) {
    return { mime: mime || 'image/jpeg', buffer: base64ToArrayBuffer(dataPart) };
  }
  const decoded = decodeURIComponent(dataPart);
  const encoded = textEncoder.encode(decoded);
  const buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
  return { mime: mime || 'image/jpeg', buffer: buffer as ArrayBuffer };
}

function base64ToArrayBuffer(value: string): ArrayBuffer {
  const sanitized = value.replace(/\\s+/g, '');
  const binary = atob(sanitized);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function base64UrlEncodeString(value: string) {
  const encoded = btoa(unescape(encodeURIComponent(value)));
  return encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function arrayBufferToBase64Url(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}


async function getCollectionMeta(env: Env, userId: string): Promise<RecipeCollectionMeta | null> {
  const row = await env.DB.prepare(
    'SELECT * FROM collection_meta WHERE user_id = ?'
  ).bind(userId).first();
  if (!row) return null;
  return {
    count: row.count as number,
    updatedAt: row.updated_at as string,
    version: row.version as number,
  };
}

async function updateCollectionMeta(
  env: Env,
  userId: string,
  update: { countDelta?: number; forceCount?: number }
): Promise<RecipeCollectionMeta> {
  const existing = await getCollectionMeta(env, userId);

  let newCount: number;
  if (typeof update.forceCount === 'number') {
    newCount = update.forceCount;
  } else {
    newCount = (existing?.count ?? 0) + (update.countDelta ?? 0);
  }

  const meta: RecipeCollectionMeta = {
    count: Math.max(0, newCount),
    updatedAt: new Date().toISOString(),
    version: (existing?.version ?? 0) + 1
  };

  await env.DB.prepare(
    'INSERT OR REPLACE INTO collection_meta (user_id, count, updated_at, version) VALUES (?, ?, ?, ?)'
  ).bind(userId, meta.count, meta.updatedAt, meta.version).run();
  return meta;
}

// ── Friends helpers ──────────────────────────────────────────────────

async function lookupUserByEmail(env: Env, email: string): Promise<{ id: string; email: string } | null> {
  try {
    // Use filter param to avoid fetching all users (substring match, then exact check)
    const url = `${env.SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}&per_page=50`;
    const response = await fetch(url, {
      headers: createSupabaseHeaders(env, { 'Content-Type': 'application/json' })
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      console.error('Supabase admin users lookup failed:', response.status, errorText);
      throw new HttpError(502, 'Unable to look up user. Please try again.');
    }
    const data = (await response.json()) as { users?: Array<{ id: string; email?: string }> };
    if (!Array.isArray(data.users)) {
      console.error('Supabase admin users response missing users array:', JSON.stringify(data).slice(0, 200));
      throw new HttpError(502, 'Unable to look up user. Please try again.');
    }
    // Exact match (filter does substring matching)
    const found = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
    return found ? { id: found.id, email: found.email || email } : null;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.error('lookupUserByEmail error:', err);
    throw new HttpError(502, 'Unable to look up user. Please try again.');
  }
}

// Shown in place of a display name when we never captured a real one. Apple
// "Hide My Email" signups arrive with a random relay address (e.g.
// 69bzcjwj7k@privaterelay.appleid.com); deriving a name from the local part
// produced spammy-looking gibberish handles on friend cards and the activity
// feed. A friendly generic reads far better than that.
export const GENERIC_DISPLAY_NAME = 'ReciFriend cook';

export function isAppleRelayEmail(email?: string | null): boolean {
  return typeof email === 'string' && email.toLowerCase().endsWith('@privaterelay.appleid.com');
}

// The user's real name from the Supabase JWT. Google/Apple OAuth put it in
// user_metadata.full_name / name; some tokens also carry a top-level name.
export function displayNameFromClaims(claims?: Record<string, unknown>): string | null {
  const meta = (claims?.user_metadata ?? {}) as Record<string, unknown>;
  for (const cand of [meta.full_name, meta.name, claims?.name]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return null;
}

// Display name to STORE at profile-creation time. Prefer the real OAuth name;
// otherwise the local part of a normal email; otherwise null (relay / nameless)
// so every read falls back to GENERIC_DISPLAY_NAME instead of a gibberish
// relay handle. Returning null (not a default string) keeps "they never set a
// name" distinguishable, so the suggestion shelf can hide them and the profile
// editor shows an empty field prompting them to set one.
export function deriveDisplayName(email?: string, claims?: Record<string, unknown>): string | null {
  const fromClaims = displayNameFromClaims(claims);
  if (fromClaims) return fromClaims;
  if (email && !isAppleRelayEmail(email)) {
    const local = email.split('@')[0];
    if (local) return local;
  }
  return null;
}

async function getOrCreateProfile(env: Env, userId: string, email?: string, claims?: Record<string, unknown>): Promise<UserProfile> {
  const row = await env.DB.prepare(
    'SELECT * FROM profiles WHERE user_id = ?'
  ).bind(userId).first();
  if (row) {
    return {
      userId: row.user_id as string,
      email: row.email as string,
      displayName: row.display_name as string,
      createdAt: row.created_at as string,
      cookingFor: (row.cooking_for as string | null | undefined) ?? null,
      cuisinePrefs: (() => { try { return row.cuisine_prefs ? JSON.parse(row.cuisine_prefs as string) : []; } catch { return []; } })(),
      dietaryPrefs: (() => { try { return row.dietary_prefs ? JSON.parse(row.dietary_prefs as string) : []; } catch { return []; } })(),
      avatarUrl: (row.avatar_url as string | null | undefined) ?? null,
    };
  }

  // Empty string for relay / nameless signups (display_name is NOT NULL in the
  // schema, so we can't store SQL NULL). Reads treat '' as "no name" via
  // NULLIF(display_name, '') / TRIM checks and fall back to GENERIC_DISPLAY_NAME
  // rather than rendering a gibberish relay handle.
  const derivedName = deriveDisplayName(email, claims) ?? '';
  const profile: UserProfile = {
    userId,
    email: email || '',
    displayName: derivedName,
    createdAt: new Date().toISOString(),
    cookingFor: null,
    cuisinePrefs: [],
    dietaryPrefs: [],
    avatarUrl: null,
  };
  await env.DB.prepare(
    'INSERT INTO profiles (user_id, email, display_name, created_at) VALUES (?, ?, ?, ?)'
  ).bind(profile.userId, profile.email, profile.displayName, profile.createdAt).run();
  // Schedule nudge email for 24h from now
  const sendAfter = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await env.DB.prepare(
    'INSERT OR IGNORE INTO nudge_emails (user_id, email, display_name, send_after, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(profile.userId, profile.email, profile.displayName, sendAfter, profile.createdAt).run();
  return profile;
}

async function addNotification(env: Env, userId: string, notification: Omit<NotificationItem, 'read'>) {
  await env.DB.prepare(
    'INSERT INTO notifications (user_id, type, message, data, created_at, read) VALUES (?, ?, ?, ?, ?, 0)'
  ).bind(
    userId, notification.type, notification.message,
    JSON.stringify(notification.data), notification.createdAt
  ).run();
  // Trim to 50 most recent
  await env.DB.prepare(
    `DELETE FROM notifications WHERE user_id = ? AND id NOT IN (
      SELECT id FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50
    )`
  ).bind(userId, userId).run();
}

export async function sendEmailNotification(env: Env, to: string, subject: string, html: string): Promise<{ ok: boolean; status?: number; body?: string }> {
  if (!env.RESEND_API_KEY) return { ok: false, body: 'RESEND_API_KEY not set' };
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'ReciFriend <hello@recifriend.com>',
        to,
        subject,
        html
      })
    });
    const body = await resp.text();
    if (!resp.ok) {
      console.error(`Resend API error ${resp.status}: ${body}`);
    }
    return { ok: resp.ok, status: resp.status, body };
  } catch (err) {
    console.error('Failed to send email notification:', err);
    return { ok: false, body: String(err) };
  }
}

export async function computeHmac(secret: string, data: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

interface RecommendedRecipe {
  id: string;
  userId: string;
  title: string;
  durationMinutes: number | null;
  mealTypes: string[];
  imageUrl: string;
  shareUrl: string;
}

export async function getRecommendedRecipes(
  db: D1Database,
  userId: string,
  limit = 3
): Promise<RecommendedRecipe[]> {
  // Try preference-matched recipes first
  const profile = await db.prepare(
    'SELECT dietary_prefs, cuisine_prefs, meal_type_prefs FROM profiles WHERE user_id = ?'
  ).bind(userId).first();

  let rawRecipes: Array<{ id: string; userId: string; title: string; durationMinutes: number | null; mealTypes: string[]; imageUrl: string }> = [];

  if (profile) {
    const allPrefs: string[] = [];
    for (const col of ['dietary_prefs', 'cuisine_prefs', 'meal_type_prefs'] as const) {
      try {
        const parsed = profile[col] ? JSON.parse(profile[col] as string) : [];
        if (Array.isArray(parsed)) allPrefs.push(...parsed);
      } catch { /* skip */ }
    }
    const validPrefs = allPrefs.filter(p => p && p !== 'None / all good');

    if (validPrefs.length > 0) {
      // Primary pool is the curator's account (Elisa's) restricted to Supabase-
      // re-hosted images so thumbnails actually load in email clients. Then we
      // pass each candidate through isCleanDiscoveryRow for the same title +
      // ingredients/steps quality bar the public discovery shelves use.
      // Overfetch (LIMIT 20) so the in-memory clean filter has slack before
      // slicing to `limit`.
      const likeClauses = validPrefs.map(() => '(r.meal_types LIKE ? OR r.ingredients LIKE ?)').join(' OR ');
      const likeBinds = validPrefs.flatMap(pref => [`%${pref}%`, `%${pref}%`]);
      const rows = await db.prepare(
        `SELECT id, user_id, title, duration_minutes, meal_types, image_url, ingredients, steps FROM recipes r
         WHERE r.user_id = ?
           AND r.shared_with_friends = 1
           AND r.hidden_at IS NULL
           AND r.image_url LIKE 'https://%supabase%'
           AND (${likeClauses})
         ORDER BY RANDOM() LIMIT 20`
      ).bind(EDITORS_PICK_USER_ID, ...likeBinds).all();

      const cleanRows = (rows.results as Array<Record<string, unknown>>)
        .filter(isCleanDiscoveryRow)
        .slice(0, limit);

      if (cleanRows.length > 0) {
        rawRecipes = cleanRows.map((r) => ({
          id: String(r.id),
          userId: String(r.user_id),
          title: String(r.title),
          durationMinutes: r.duration_minutes as number | null,
          mealTypes: (() => { try { return JSON.parse(r.meal_types as string); } catch { return []; } })(),
          imageUrl: String(r.image_url || ''),
        }));
      }
    }
  }

  // Top up from the curator's email-safe catalogue when the preference-matched
  // supply is below the limit (covers both the empty case and a partial match,
  // so the email reliably fills `limit` cards). The curator account has plenty
  // of Supabase-re-hosted recipes; the narrow trending set did not, so query the
  // curator directly without the preference filter. Emails can't resolve
  // relative image URLs (e.g. `/images/recipes/foo.jpg` works in-app but not in
  // Gmail/Apple Mail), so restrict to Supabase-re-hosted absolute URLs, apply
  // the same clean-row quality bar, and dedupe against what we already picked.
  if (rawRecipes.length < limit) {
    const have = new Set(rawRecipes.map(r => r.id));
    const rows = await db.prepare(
      `SELECT id, user_id, title, duration_minutes, meal_types, image_url, ingredients, steps FROM recipes r
       WHERE r.user_id = ?
         AND r.shared_with_friends = 1
         AND r.hidden_at IS NULL
         AND r.image_url LIKE 'https://%supabase%'
       ORDER BY RANDOM() LIMIT 30`
    ).bind(EDITORS_PICK_USER_ID).all();
    const topUp = (rows.results as Array<Record<string, unknown>>)
      .filter(isCleanDiscoveryRow)
      .filter(r => !have.has(String(r.id)))
      .slice(0, limit - rawRecipes.length)
      .map((r) => ({
        id: String(r.id),
        userId: String(r.user_id),
        title: String(r.title),
        durationMinutes: r.duration_minutes as number | null,
        mealTypes: (() => { try { return JSON.parse(r.meal_types as string); } catch { return []; } })(),
        imageUrl: String(r.image_url || ''),
      }));
    rawRecipes = [...rawRecipes, ...topUp];
  }

  // Universal-Link path form (`/recipes/{id}?user={owner}`) so iOS opens the
  // recipe detail directly in the app when installed (AASA claims /recipes/*).
  // Same canonical format as buildRecipeShareUrl on the frontend. Recipients
  // are usually new users who aren't friends with the owner yet; the
  // shared_with_friends=1 filter upstream plus the /public/recipe/{owner}/{id}
  // endpoint make the recipe viewable without auth or friendship.
  return rawRecipes.map(r => ({
    ...r,
    shareUrl: `https://recifriend.com/recipes/${encodeURIComponent(r.id)}?user=${encodeURIComponent(r.userId)}`,
  }));
}

export function dedupeFavorites(
  favorites: RecommendedRecipe[],
  shownIds: Set<string>,
  limit = 3
): RecommendedRecipe[] {
  return favorites.filter(f => !shownIds.has(f.id)).slice(0, limit);
}

// ── Nudge-email copy + data helpers ──────────────────────────────────
// The pinned v2 hero. "Coconut curry ramen" is an on-profile favorite (Thai/JP,
// 30 min, high-protein) with Supabase-hosted image + full ingredients/steps, and
// it has live re-save activity. Two recipes share the title; this is the good one.
export const NUDGE_V2_HERO_RECIPE_ID = '532aa095-b70d-4a37-ad2c-568ea3a5492c';
export const NUDGE_V1_FOUNDER_BODY =
  "I built ReciFriend to cook and share with people like you. I'd love to connect and trade recipes, come say hi.";
export const NUDGE_V2_FOUNDER_HEADING = 'Recipes from the founder';
export const NUDGE_V2_FOUNDER_BODY =
  "Hi, I'm Elisa, these are some of the recipes I actually cook at home. Save any that look good. Connect with me if you'd like to swap more.";

// Hand-curated v2 founder shelf, in display order. Pinned (not weekly-rotated)
// so editorial swaps stick, and it bypasses the discovery title filter so
// emoji-titled picks (e.g. the summer rolls) are allowed. Still required to have
// an image + structured ingredients/steps so the email and detail page render.
export const NUDGE_FOUNDER_SHELF_IDS = [
  'ee45c2d8-ff8c-4b08-a71c-b66f11b51d45', // Mango posset
  '546103fc-df65-4d50-a147-82918eadbc78', // Carne Asada Tacos
  '8a7bc0e0-750e-4800-8118-db7d2649f50e', // miso black cod
  'cdc951e7-0171-46a2-9cd0-4844f042e739', // Shakshuka with spiced lamb mince
  '7b5815a2-b632-4ba9-ad8b-1c60258f75e7', // Stacked eggplant
  'fb568445-b371-4967-8b57-da0cf009ea20', // 150 calorie Chicken Summer Rolls
];

// Hand-curated v1 "Recommended for you" grid, in display order. Pinned (replaces
// the old per-user preference matching) so the section shows a fixed set.
export const NUDGE_RECOMMENDED_IDS = [
  '31a81197-0a04-4b17-8b32-d0e3d65ad59d', // Chicken and orzo bake
  '18fab919-d24a-4a88-985a-16e4fe78c8b0', // Whipped Brie Honey Butter Toast
  '43f3e10d-bde6-4d11-a654-1f9f7f9c8aaa', // Ox Tail Soup
  '72f0feb6-864f-44d2-ab49-d1fa02e67cfa', // Fish in crazy water
  '9c1f4ca3-850e-45c8-b670-e87ebdfcc308', // Anti-Inflammatory Soup with Turmeric
  'aab3f8ef-13c9-479b-b61c-728f0a654790', // Strawberries & Cream Matcha Yogurt Parfait
];

// Email clients can't resolve root-relative paths (e.g. bundled seed images at
// `/images/recipes/x.jpg`), so make them absolute against the public site.
function absoluteImageUrl(url: string): string {
  return url && url.startsWith('/') ? `https://recifriend.com${url}` : url;
}

// Mobile media query: force the recipe grid to exactly 2 columns on phones,
// overriding the inline 33.33% (which is 3-up on desktop). Belt-and-suspenders
// with the inline fluid fallback for clients that strip <style>.
const NUDGE_GRID_STYLE =
  '<style>@media only screen and (max-width:480px){.rcard{width:50%!important;max-width:none!important;min-width:0!important;}}</style>';

function toRecommendedRecipe(r: Record<string, unknown>): RecommendedRecipe {
  const id = String(r.id);
  const userId = String(r.user_id);
  return {
    id,
    userId,
    title: String(r.title),
    durationMinutes: r.duration_minutes != null ? Number(r.duration_minutes) : null,
    mealTypes: (() => { try { return JSON.parse(String(r.meal_types || '[]')); } catch { return []; } })(),
    imageUrl: String(r.image_url || ''),
    shareUrl: `https://recifriend.com/recipes/${encodeURIComponent(id)}?user=${encodeURIComponent(userId)}`,
  };
}

// Founder identity for the profile card: name, avatar, and the public recipe
// count (what a visitor can actually browse, ~346), fetched live so it stays current.
export async function getFounderProfile(
  db: D1Database,
  userId: string = EDITORS_PICK_USER_ID
): Promise<{ name: string; avatarUrl: string; recipeCount: number }> {
  const row = await db.prepare(
    `SELECT display_name, avatar_url,
       (SELECT COUNT(*) FROM recipes r WHERE r.user_id = p.user_id
          AND r.shared_with_friends = 1 AND r.hidden_at IS NULL) AS recipe_count
     FROM profiles p WHERE p.user_id = ?`
  ).bind(userId).first<{ display_name: string; avatar_url: string | null; recipe_count: number }>();
  return {
    name: row?.display_name || 'Elisa',
    avatarUrl: row?.avatar_url || '',
    recipeCount: Number(row?.recipe_count ?? 0),
  };
}

// The pinned v2 hero recipe, mapped to the email shape. Returns null if the
// recipe is missing/unshared/lacks an email-safe image so the caller can degrade.
export async function getNudgeHero(
  db: D1Database,
  recipeId: string = NUDGE_V2_HERO_RECIPE_ID
): Promise<RecommendedRecipe | null> {
  const r = await db.prepare(
    `SELECT id, user_id, title, duration_minutes, meal_types, image_url
     FROM recipes
     WHERE id = ? AND shared_with_friends = 1 AND hidden_at IS NULL
       AND image_url LIKE 'https://%supabase%' LIMIT 1`
  ).bind(recipeId).first<Record<string, unknown>>();
  return r ? toRecommendedRecipe(r) : null;
}

// Fetch a hand-curated set of recipe IDs in order, keeping only those with an
// image + non-empty ingredients/steps so the email thumbnail and detail page
// render. Bypasses the discovery title filter (these are editorial picks).
async function getPinnedRecipes(
  db: D1Database,
  ids: string[],
  userId: string
): Promise<RecommendedRecipe[]> {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = await db.prepare(
    `SELECT id, user_id, title, duration_minutes, meal_types, image_url, ingredients, steps
     FROM recipes
     WHERE user_id = ? AND id IN (${placeholders})
       AND shared_with_friends = 1 AND hidden_at IS NULL`
  ).bind(userId, ...ids).all();
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of rows.results as Array<Record<string, unknown>>) {
    const okImage = !!String(r.image_url || '');
    let ing: unknown, steps: unknown;
    try { ing = JSON.parse(String(r.ingredients || '[]')); } catch { ing = []; }
    try { steps = JSON.parse(String(r.steps || '[]')); } catch { steps = []; }
    const okBody = Array.isArray(ing) && ing.length > 0 && Array.isArray(steps) && steps.length > 0;
    if (okImage && okBody) byId.set(String(r.id), r);
  }
  // Preserve the curated order.
  return ids.map((id) => byId.get(id)).filter(Boolean).map((r) => toRecommendedRecipe(r as Record<string, unknown>));
}

// Founder recipe shelf: the hand-curated NUDGE_FOUNDER_SHELF_IDS, in order,
// excluding the pinned hero.
export async function getFounderShelf(
  db: D1Database,
  excludeId: string,
  limit = 6,
  _now: number = Date.now(),
  userId: string = EDITORS_PICK_USER_ID
): Promise<RecommendedRecipe[]> {
  const ids = NUDGE_FOUNDER_SHELF_IDS.filter((id) => id !== excludeId).slice(0, limit);
  return getPinnedRecipes(db, ids, userId);
}

// v1 "Recommended for you" grid: the hand-curated NUDGE_RECOMMENDED_IDS, in order.
export async function getNudgeRecommended(
  db: D1Database,
  limit = 6,
  userId: string = EDITORS_PICK_USER_ID
): Promise<RecommendedRecipe[]> {
  return getPinnedRecipes(db, NUDGE_RECOMMENDED_IDS.slice(0, limit), userId);
}

// Fluid-hybrid recipe grid: 3 cards per row on a wide canvas (desktop), wrapping
// to 2 per row on phones. inline-block + width:33.33% gives the 3-up layout;
// min-width forces the wrap to 2-up once a third of the row drops below 140px;
// max-width caps each card on very wide screens. font-size:0 on the container
// kills the inter-element whitespace that inline-block otherwise introduces.
// Every card links to its in-app recipe detail (shareUrl), which is
// self-contained (stored image + ingredients + steps) so a removed original
// source post never breaks the email.
// Hard cap card titles server-side so they never exceed ~2 lines. Gmail (esp.
// the mobile app) strips `-webkit-line-clamp` AND the `height`+`overflow` box,
// so a long title would otherwise run 6+ lines and blow the card height.
// Truncation in the data is the only thing that works across all email clients.
// The CSS clamp stays as progressive enhancement for clients that honor it.
function clampGridTitle(title: string, max = 34): string {
  if (title.length <= max) return title;
  const slice = title.slice(0, max);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > max * 0.6 ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[\s,;:.\-–—]+$/, '') + '…';
}

export function buildFluidRecipeGrid(recipes: RecommendedRecipe[]): string {
  if (!recipes.length) return '';
  const cards = recipes.map(r => {
    const tag = r.mealTypes[0] || 'Recipe';
    const duration = r.durationMinutes ? `${r.durationMinutes} min` : '';
    const label = [duration, tag].filter(Boolean).join(' · ');
    const imgHtml = r.imageUrl
      ? `<img src="${absoluteImageUrl(r.imageUrl)}" alt="${r.title}" width="184" height="90" style="width:100%;height:90px;object-fit:cover;display:block;" />`
      : `<div style="width:100%;height:90px;background:#f0e6d6;text-align:center;line-height:90px;font-size:32px;">🍳</div>`;
    return `<div class="rcard" style="display:inline-block;box-sizing:border-box;width:33.33%;min-width:140px;max-width:184px;vertical-align:top;padding:0 6px 12px;font-size:14px;text-align:left;">
      <a href="${r.shareUrl}" style="text-decoration:none;color:inherit;display:block;border:1px solid #eee;border-radius:10px;overflow:hidden;">
        ${imgHtml}
        <div style="padding:10px 10px 14px;">
          <div style="font-size:12px;font-weight:700;color:#1a1a1a;text-transform:uppercase;line-height:17px;height:34px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;">${clampGridTitle(r.title)}</div>
          <div style="font-size:11px;color:#888;margin-top:8px;">${label}</div>
        </div>
      </a>
    </div>`;
  });
  return `<div style="text-align:center;font-size:0;">${cards.join('')}</div>`;
}

// Founder profile card: avatar + name + "ReciFriend Founder" + recipe count,
// then an in-card divider, a short body line, and the "Connect with Elisa" CTA
// (deep-links to ?add_friend so the tap fires a friend request).
export function buildFounderCardHtml(opts: {
  avatarUrl: string;
  name: string;
  recipeCount: number;
  body: string;
}): string {
  // Avatars are stored square (256x256), so a plain width/height crop is exact
  // without object-fit (which is reserved as the recipe-thumbnail marker).
  const avatar = opts.avatarUrl
    ? `<img src="${opts.avatarUrl}" alt="${opts.name}" width="56" height="56" style="width:56px;height:56px;border-radius:50%;display:block;" />`
    : `<div style="width:56px;height:56px;border-radius:50%;background:#ede7f6;text-align:center;line-height:56px;font-size:24px;">👩‍🍳</div>`;
  // Single bordered card holding everything: profile row, an in-card divider,
  // the body copy, and the Connect CTA.
  return `<div style="border-top:1px solid #eee;margin:0 24px;"></div>
  <table cellpadding="0" cellspacing="0" border="0" width="100%">
    <tr><td style="padding:28px 24px 28px;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid #eee;border-radius:12px;">
        <tr><td style="padding:16px 16px 0;">
          <table cellpadding="0" cellspacing="0" border="0" width="100%">
            <tr>
              <td width="56" style="vertical-align:middle;">${avatar}</td>
              <td style="padding-left:14px;vertical-align:middle;">
                <div style="font-size:16px;font-weight:700;color:#1a1a1a;">${opts.name}</div>
                <div style="font-size:13px;color:#6200EA;font-weight:600;margin-top:2px;">ReciFriend Founder</div>
                <div style="font-size:12px;color:#888;margin-top:2px;">${opts.recipeCount} recipes</div>
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:14px 16px 0;"><div style="border-top:1px solid #eee;"></div></td></tr>
        <tr><td style="padding:12px 16px 4px;color:#555;font-size:14px;line-height:1.6;">${opts.body}</td></tr>
        <tr><td style="text-align:center;padding:8px 16px 18px;">
          <a href="https://recifriend.com/friend-requests?add_friend=${EDITORS_PICK_USER_ID}" style="display:inline-block;background:#6200EA;color:#fff;text-decoration:none;padding:14px 36px;border-radius:999px;font-size:16px;font-weight:700;">Connect</a>
        </td></tr>
      </table>
    </td></tr>
  </table>`;
}

export function buildNudgeEmailHtml(
  displayName: string,
  recipes: RecommendedRecipe[],
  gifUrl: string | null,
  founderModuleHtml: string
): string {
  const recipeGridHtml = buildFluidRecipeGrid(recipes.slice(0, 6));

  const gifSection = gifUrl
    ? `<div style="padding:0 24px 8px;">
        <div style="border-radius:12px;overflow:hidden;border:1px solid #eee;">
          <img src="${gifUrl}" alt="How to save a recipe" style="width:100%;display:block;" />
        </div>
      </div>`
    : '';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${NUDGE_GRID_STYLE}</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<div style="max-width:600px;margin:0 auto;background:#fff;">

  <div style="background:#6200EA;padding:32px 24px;text-align:center;">
    <div style="font-size:28px;font-weight:700;color:#fff;">🍳 ReciFriend</div>
    <div style="color:rgba(255,255,255,0.9);margin-top:8px;font-size:15px;">Your personal recipe collection</div>
  </div>

  <div style="padding:32px 24px 4px;">
    <div style="font-size:22px;font-weight:700;color:#1a1a1a;">Hey ${displayName}! 👋</div>
    <p style="color:#555;font-size:15px;line-height:1.6;margin-top:12px;">
      Welcome to ReciFriend! You haven't saved your first recipe yet. It only takes a few seconds. Here's how:
    </p>
  </div>

  ${gifSection}

  <div style="padding:2px 24px 8px;">
    <table cellpadding="0" cellspacing="0" border="0" style="width:100%;">
      <tr>
        <td style="width:28px;vertical-align:top;padding-bottom:18px;"><div style="background:#6200EA;color:#fff;border-radius:50%;width:28px;height:28px;text-align:center;line-height:28px;font-weight:700;font-size:14px;">1</div></td>
        <td style="vertical-align:top;padding-left:12px;padding-bottom:18px;"><div style="color:#1a1a1a;font-size:14px;font-weight:600;line-height:28px;">Add your recipe</div><div style="color:#888;font-size:12px;margin-top:2px;line-height:1.45;">Save recipes directly from social media reels to ReciFriend.</div></td>
      </tr>
      <tr>
        <td style="width:28px;vertical-align:top;padding-bottom:18px;"><div style="background:#6200EA;color:#fff;border-radius:50%;width:28px;height:28px;text-align:center;line-height:28px;font-weight:700;font-size:14px;">2</div></td>
        <td style="vertical-align:top;padding-left:12px;padding-bottom:18px;"><div style="color:#1a1a1a;font-size:14px;font-weight:600;line-height:28px;">Invite friends</div><div style="color:#888;font-size:12px;margin-top:2px;line-height:1.45;">Invite friends and family to swap recipes and see what everyone's making.</div></td>
      </tr>
      <tr>
        <td style="width:28px;vertical-align:top;"><div style="background:#6200EA;color:#fff;border-radius:50%;width:28px;height:28px;text-align:center;line-height:28px;font-weight:700;font-size:14px;">3</div></td>
        <td style="vertical-align:top;padding-left:12px;"><div style="color:#1a1a1a;font-size:14px;font-weight:600;line-height:28px;">Share a recipe with friends</div><div style="color:#888;font-size:12px;margin-top:2px;line-height:1.45;">Share your favorite recipes with friends and start cooking together.</div></td>
      </tr>
    </table>
  </div>

  <div style="text-align:center;padding:20px 24px 32px;">
    <a href="https://recifriend.com/discover" style="display:inline-block;background:#6200EA;color:#fff;text-decoration:none;padding:14px 36px;border-radius:999px;font-size:16px;font-weight:700;">Save Your First Recipe</a>
  </div>

  <div style="border-top:1px solid #eee;margin:0 24px;"></div>

  <!-- recommended v3 ${new Date().toISOString()} -->
  <table cellpadding="0" cellspacing="0" border="0" width="100%">
    <tr><td style="padding:32px 24px 12px;">
      <div style="font-size:18px;font-weight:700;color:#1a1a1a;">Recommended for you</div>
    </td></tr>
    <tr><td style="padding:0 18px 8px;">
      ${recipeGridHtml}
    </td></tr>
    <tr><td style="text-align:center;padding:8px 24px 28px;">
      <a href="https://recifriend.com/discover" style="display:inline-block;background:#6200EA;color:#fff;text-decoration:none;padding:14px 36px;border-radius:999px;font-size:16px;font-weight:700;">Discover more recipes</a>
    </td></tr>
  </table>

  ${founderModuleHtml}

  <div style="background:#f9f9f9;padding:24px;text-align:center;border-top:1px solid #eee;">
    <div style="color:#999;font-size:12px;line-height:1.6;">
      You're receiving this because you signed up for ReciFriend.<br>
      <a href="https://api.recifriend.com/unsubscribe?userId=__USER_ID__&token=__TOKEN__" style="color:#999;">Unsubscribe</a>
    </div>
  </div>

</div>
</body>
</html>`;
}

export function buildNudgeEmailHtmlV2(
  displayName: string,
  hero: RecommendedRecipe | null,
  founderCardHtml: string,
  founderShelf: RecommendedRecipe[]
): string {
  // Hero card capped at 482px and centered (full-width on mobile). Image, title,
  // and the Save CTA all live inside one bordered card. Image and title link to
  // the recipe; the Save button is a sibling link (no nested anchors).
  const heroHtml = hero ? `
  <div style="padding:8px 24px 32px;text-align:center;">
    <div style="max-width:482px;margin:0 auto;text-align:left;border:1px solid #eee;border-radius:12px;overflow:hidden;">
      <a href="${hero.shareUrl}" style="text-decoration:none;color:inherit;display:block;">
        ${hero.imageUrl ? `<img src="${absoluteImageUrl(hero.imageUrl)}" alt="${hero.title}" style="width:100%;height:200px;object-fit:cover;display:block;" />` : ''}
      </a>
      <div style="padding:16px;">
        <a href="${hero.shareUrl}" style="text-decoration:none;color:inherit;display:block;">
          <div style="font-size:18px;font-weight:700;color:#1a1a1a;line-height:1.3;">${hero.title}</div>
          <div style="font-size:12px;color:#888;margin-top:6px;">${[hero.durationMinutes ? `${hero.durationMinutes} min` : '', hero.mealTypes[0] || 'Recipe'].filter(Boolean).join(' · ')}</div>
        </a>
        <div style="text-align:center;padding-top:16px;">
          <a href="${hero.shareUrl}" style="display:inline-block;background:#6200EA;color:#fff;text-decoration:none;padding:14px 36px;border-radius:999px;font-size:16px;font-weight:700;">Save this recipe</a>
        </div>
      </div>
    </div>
  </div>` : '';

  // Founder recipe shelf sits below the founder card, under its own section
  // heading. Same fluid 3-up / 2-up grid the v1 Recommended section uses.
  const shelfGrid = buildFluidRecipeGrid(founderShelf);
  const shelfHtml = shelfGrid ? `
  <table cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td style="padding:24px 24px 4px;">
    <div style="font-size:18px;font-weight:700;color:#1a1a1a;">${NUDGE_V2_FOUNDER_HEADING}</div>
  </td></tr></table>
  <div style="padding:8px 18px 20px;">${shelfGrid}</div>` : '';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${NUDGE_GRID_STYLE}</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<div style="display:none;max-height:0;overflow:hidden;">A 30-minute dinner worth saving, plus a few favorites from the founder.</div>
<div style="max-width:600px;margin:0 auto;background:#fff;">
  <div style="background:#6200EA;padding:32px 24px;text-align:center;">
    <div style="font-size:28px;font-weight:700;color:#fff;">🍳 ReciFriend</div>
    <div style="color:rgba(255,255,255,0.9);margin-top:8px;font-size:15px;">Your personal recipe collection</div>
  </div>
  <div style="padding:28px 24px 4px;">
    <div style="font-size:22px;font-weight:700;color:#1a1a1a;">Hey ${displayName}, one good recipe to get you started.</div>
  </div>
  ${heroHtml}
  ${founderCardHtml}
  ${shelfHtml}
  <div style="text-align:center;padding:4px 24px 28px;">
    <a href="https://recifriend.com/discover" style="display:inline-block;background:transparent;color:#6200EA;border:1px solid #6200EA;text-decoration:none;padding:12px 30px;border-radius:999px;font-size:15px;font-weight:700;">Browse more recipes</a>
  </div>
  <div style="background:#f9f9f9;padding:24px;text-align:center;border-top:1px solid #eee;">
    <div style="color:#999;font-size:12px;line-height:1.6;">You're receiving this because you signed up for ReciFriend.<br>
      <a href="https://api.recifriend.com/unsubscribe?userId=__USER_ID__&token=__TOKEN__" style="color:#999;">Unsubscribe</a>
    </div>
  </div>
</div>
</body>
</html>`;
}

// ── End friends helpers ──────────────────────────────────────────────

function buildImagePath(recipeId: string) {
  return `/images/${encodeURIComponent(recipeId)}`;
}

function buildSupabaseObjectKey(userId: string, recipeId: string) {
  const safeUserId = sanitizePathSegment(userId);
  const safeRecipeId = sanitizePathSegment(recipeId);
  return `preview/${safeUserId}/${safeRecipeId}/${crypto.randomUUID()}`;
}

function sanitizePathSegment(value: string) {
  if (!value) {
    return 'unknown';
  }
  return value.replace(/[^a-zA-Z0-9_.-]/g, '-');
}

function buildSupabaseObjectUrl(env: Env, objectKey: string) {
  if (!env.SUPABASE_URL) {
    throw new HttpError(500, 'SUPABASE_URL is not configured');
  }
  if (!env.SUPABASE_STORAGE_BUCKET) {
    throw new HttpError(500, 'SUPABASE_STORAGE_BUCKET is not configured');
  }
  const base = env.SUPABASE_URL.replace(/\/$/, '');
  const bucket = encodeURIComponent(env.SUPABASE_STORAGE_BUCKET);
  const encodedKey = objectKey
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${base}/storage/v1/object/${bucket}/${encodedKey}`;
}

function buildSupabasePublicUrl(env: Env, objectKey: string) {
  const base = env.SUPABASE_URL.replace(/\/$/, '');
  const bucket = encodeURIComponent(env.SUPABASE_STORAGE_BUCKET);
  const encodedKey = objectKey
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${base}/storage/v1/object/public/${bucket}/${encodedKey}`;
}

function createSupabaseHeaders(env: Env, overrides: Record<string, string> = {}) {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new HttpError(500, 'SUPABASE_SERVICE_ROLE_KEY is not configured');
  }
  const baseHeaders: Record<string, string> = {
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    apikey: env.SUPABASE_SERVICE_ROLE_KEY
  };
  return { ...baseHeaders, ...overrides };
}

async function uploadToSupabaseStorage(
  env: Env,
  objectKey: string,
  buffer: ArrayBuffer,
  contentType: string
) {
  const url = buildSupabaseObjectUrl(env, objectKey);
  const response = await fetch(url, {
    method: 'POST',
    headers: createSupabaseHeaders(env, {
      'Content-Type': contentType,
      'X-Upsert': 'true'
    }),
    body: buffer
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new HttpError(500, `Failed to upload preview image: ${errorText || response.statusText}`);
  }
  return buildSupabasePublicUrl(env, objectKey);
}

async function deleteSupabaseObject(env: Env, objectKey: string) {
  const url = buildSupabaseObjectUrl(env, objectKey);
  const response = await fetch(url, {
    method: 'DELETE',
    headers: createSupabaseHeaders(env)
  });
  if (!response.ok && response.status !== 404) {
    const errorText = await response.text();
    throw new HttpError(500, `Failed to delete preview image: ${errorText || response.statusText}`);
  }
}

async function fetchSupabaseObject(env: Env, objectKey: string) {
  const url = buildSupabaseObjectUrl(env, objectKey);
  const response = await fetch(url, {
    headers: createSupabaseHeaders(env)
  });
  if (response.status === 404) {
    throw new HttpError(404, 'Preview image not found');
  }
  if (!response.ok) {
    const errorText = await response.text();
    throw new HttpError(500, `Failed to download preview image: ${errorText || response.statusText}`);
  }
  return response;
}

async function fetchRecipeHtml(
  sourceUrl: string,
  opts: { jinaApiKey?: string } = {}
): Promise<string | null> {
  // Even with a Safari UA, Instagram's edge alternates between serving the
  // full HTML (with og:description / og:image / og:title) and a stripped
  // login-wall HTML with all og: tags missing. The stripped variant is what
  // produces the "title shows as www.instagram.com" symptom on first
  // attempt — the iOS extension's hostname fallback fires when the worker
  // can't extract anything. One retry on a stripped response is enough to
  // get the full HTML in nearly every case (re-tested empirically). Total
  // budget stays well under the iOS extension's 4s deadline (each fetch is
  // ~200–800ms typically).
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.5',
  };

  const isLikelyStripped = (html: string): boolean => {
    // For Instagram in particular, the stripped login wall response has no
    // og: tags. If we got HTML but it lacks any og:title / og:description /
    // og:image, treat it as a miss worth retrying.
    if (!/instagram\.com/i.test(sourceUrl)) return false;
    if (!/<meta\s+property=["']og:(title|description|image)["']/i.test(html)) return true;
    // Placeholder variant: og: tags present but they're IG's own (og:title
    // "Instagram", og:image = the logo asset). Retry like the stripped wall.
    const ogImage = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i)?.[1];
    const ogTitle = html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']*)["']/i)?.[1];
    return isPlaceholderSocialImage(ogImage) || isGenericInstagramTitle(ogTitle);
  };

  // Intentionally no cf:cacheTtl — Cloudflare's edge cache was poisoning
  // subsequent parse calls when Instagram's first response was the stripped
  // login wall. /recipes/parse is called once per share session (low
  // frequency), so always fetching fresh is fine.
  // 5 attempts — bumped from 2 because IG/TT/YT now serve 403/stripped to
  // worker IPs ~80% of the time. Each !ok response is fast (~200ms), and a
  // successful 200 with ~1MB body is ~800ms, so the worst case stays around
  // 1.6s — comfortably inside the iOS share extension's 4s parse budget.
  const MAX_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const isLast = attempt === MAX_ATTEMPTS - 1;
    try {
      const response = await fetch(sourceUrl, {
        headers,
        redirect: 'follow',
      });
      if (!response.ok) {
        if (isLast) break;
        continue;
      }
      const html = await response.text();
      if (isLikelyStripped(html) && !isLast) continue;
      return html;
    } catch (error) {
      console.warn('Failed to fetch recipe HTML', { attempt, error: String(error) });
      if (isLast) break;
    }
  }

  // Every direct attempt failed. Some recipe blogs (AllRecipes / Dotdash
  // Meredith) serve a 403 bot-challenge page to any non-browser TLS
  // fingerprint, so no UA spoofing recovers them — but Jina's reader fetchers
  // get through. X-Return-Format: html asks Jina for the ORIGINAL HTML rather
  // than its markdown digest, so the existing extractor still finds the
  // JSON-LD recipe node AND the og:image (markdown mode drops both, which is
  // why blog thumbnails were missing even after text enrichment worked).
  //
  // Social hosts are excluded: their failures are login walls, and Jina would
  // return the same wall while burning tokens.
  return await fetchRecipeHtmlViaJina(sourceUrl, opts.jinaApiKey);
}

// Jina-proxied HTML fetch. Returns null when unconfigured, host-excluded, or
// the proxy itself fails — callers treat null as "no HTML", unchanged.
async function fetchRecipeHtmlViaJina(sourceUrl: string, jinaApiKey?: string): Promise<string | null> {
  if (!jinaApiKey) return null;
  if (isSocialOrVideoUrl(sourceUrl)) return null;
  try {
    const response = await fetch(`https://r.jina.ai/${sourceUrl}`, {
      headers: {
        'User-Agent': 'RecipeWorker/1.0',
        Authorization: `Bearer ${jinaApiKey}`,
        'X-Return-Format': 'html',
      },
    });
    if (!response.ok) {
      console.warn('[jina-html] proxy fetch failed', { url: sourceUrl, status: response.status });
      return null;
    }
    return await response.text();
  } catch (error) {
    console.warn('[jina-html] proxy fetch threw', { url: sourceUrl, error: String(error) });
    return null;
  }
}

// Caption/video-based hosts, which have no usable JSON-LD recipe node and
// whose fetch failures are login walls rather than bot challenges.
function isSocialOrVideoUrl(sourceUrl: string): boolean {
  let host: string;
  try {
    host = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    host.includes('instagram.com') ||
    host.includes('tiktok.com') ||
    host.includes('youtube.com') ||
    host === 'youtu.be' || host.endsWith('.youtu.be') ||
    host.includes('facebook.com') ||
    host === 'fb.watch' || host.endsWith('.fb.watch')
  );
}

function extractInstagramRecipeTitle(ogTitle: string): string {
  // Instagram og:title format: "Author on Instagram: "Caption text...""
  // Extract just the recipe name from the beginning of the caption

  // Decode HTML entities first
  ogTitle = decodeHtmlEntities(ogTitle);

  // Remove the "Author on Instagram: " prefix
  const colonMatch = ogTitle.match(/on Instagram:\s*[""]?(.+)/i);
  let caption = colonMatch ? colonMatch[1] : ogTitle;

  // Remove surrounding quotes if present
  caption = caption.replace(/^[""]|[""]$/g, '').trim();

  // Extract the recipe title - typically the first part before emoji or long description
  // Look for common patterns:
  // 1. Text before first emoji
  // 2. Text before "It's", "This", etc.
  // 3. First sentence or phrase

  // First, try to get text before first emoji (common in food posts)
  const emojiMatch = caption.match(/^([^🍏🍎🍐🍊🍋🍌🍉🍇🍓🫐🍈🍒🍑🥭🍍🥥🥝🍅🍆🥑🥦🥬🥒🌶️🫑🌽🥕🫒🧄🧅🥔🍠🥐🥯🍞🥖🥨🧀🥚🍳🧈🥞🧇🥓🥩🍗🍖🦴🌭🍔🍟🍕🫓🥪🥙🧆🌮🌯🫔🥗🥘🫕🥫🍝🍜🍲🍛🍣🍱🥟🦪🍤🍙🍚🍘🍥🥠🥮🍢🍡🍧🍨🍦🥧🧁🍰🎂🍮🍭🍬🍫🍿🍩🍪🌰🥜🍯🥛🍼🫖☕🍵🧃🥤🧋🍶🍺🍻🥂🍷🥃🍸🍹🧉🍾🧊🥄🍴🍽️🥣🥡🥢🧂⭐✨💯🔥❤️😍🤤👨‍🍳👩‍🍳📝✅]+)/u);

  if (emojiMatch && emojiMatch[1].trim().length > 3) {
    return emojiMatch[1].trim();
  }

  // Try to get text before common sentence starters
  const sentenceMatch = caption.match(/^(.+?)(?:It['']s|This is|Here['']s|I['']m|We['']re|You['']ll|Comment|Save|Share|Tag|#)/i);
  if (sentenceMatch && sentenceMatch[1].trim().length > 3) {
    return sentenceMatch[1].trim();
  }

  // Fall back to first line or first ~50 chars
  const firstLine = caption.split(/[.\n!?]/)[0]?.trim();
  if (firstLine && firstLine.length > 3 && firstLine.length <= 100) {
    return firstLine;
  }

  // Last resort: truncate to reasonable length
  if (caption.length > 60) {
    const truncated = caption.slice(0, 60).trim();
    const lastSpace = truncated.lastIndexOf(' ');
    return lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated;
  }

  return caption;
}

function extractTikTokRecipeTitle(ogTitle: string): string {
  // TikTok og:title is typically the video caption directly
  let caption = decodeHtmlEntities(ogTitle).trim();

  // Remove common TikTok suffixes like "| TikTok"
  caption = caption.replace(/\s*\|\s*TikTok\s*$/i, '').trim();

  // Reuse the same emoji/sentence extraction logic as Instagram
  const emojiMatch = caption.match(/^([^🍏🍎🍐🍊🍋🍌🍉🍇🍓🫐🍈🍒🍑🥭🍍🥥🥝🍅🍆🥑🥦🥬🥒🌶️🫑🌽🥕🫒🧄🧅🥔🍠🥐🥯🍞🥖🥨🧀🥚🍳🧈🥞🧇🥓🥩🍗🍖🦴🌭🍔🍟🍕🫓🥪🥙🧆🌮🌯🫔🥗🥘🫕🥫🍝🍜🍲🍛🍣🍱🥟🦪🍤🍙🍚🍘🍥🥠🥮🍢🍡🍧🍨🍦🥧🧁🍰🎂🍮🍭🍬🍫🍿🍩🍪🌰🥜🍯🥛🍼🫖☕🍵🧃🥤🧋🍶🍺🍻🥂🍷🥃🍸🍹🧉🍾🧊🥄🍴🍽️🥣🥡🥢🧂⭐✨💯🔥❤️😍🤤👨‍🍳👩‍🍳📝✅]+)/u);
  if (emojiMatch && emojiMatch[1].trim().length > 3) {
    return emojiMatch[1].trim();
  }

  const sentenceMatch = caption.match(/^(.+?)(?:It['']s|This is|Here['']s|I['']m|We['']re|You['']ll|Comment|Save|Share|Tag|#)/i);
  if (sentenceMatch && sentenceMatch[1].trim().length > 3) {
    return sentenceMatch[1].trim();
  }

  const firstLine = caption.split(/[.\n!?]/)[0]?.trim();
  if (firstLine && firstLine.length > 3 && firstLine.length <= 100) {
    return firstLine;
  }

  if (caption.length > 60) {
    const truncated = caption.slice(0, 60).trim();
    const lastSpace = truncated.lastIndexOf(' ');
    return lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated;
  }

  return caption;
}

// Facebook og:description leads with engagement stats, e.g.
// "562K views · 5K reactions · <caption>" or
// "1.2M views, 45K likes, 320 comments, 89 shares <caption>".
// Strip a leading run of "<number><K/M/B?> <views|reactions|likes|comments|shares>"
// segments (separated by ·, commas, or whitespace) to leave the bare caption.
// NOTE: kept in sync with the Swift copy in DeviceMetadataFetcher.swift —
// update both when the on-device capture phase refines the real FB format.
function stripFacebookEngagementPrefix(ogDescription: string): string {
  return ogDescription
    .trim()
    .replace(/^(?:[\d.,]+\s*[KMB]?\s+(?:views?|reactions?|likes?|comments?|shares?)\s*[·•|,]?\s*)+/i, '')
    .trim();
}

// Cleans a Facebook `og:title` down to just the post caption. FB reels/videos
// put the ENTIRE recipe in `og:title` (while `og:description` is capped at
// ~200 chars), wrapped as:
//   "[<N> views · <M> reactions | ]<caption incl hashtags> | <Page> | Facebook"
// Strips the leading engagement prefix and the trailing " | <Page> | Facebook"
// chrome. May return '' when the title was pure chrome (e.g. a group post's
// "Group | Dish | Facebook" cleans down to the short group name and loses the
// longest-candidate comparison). NOTE: kept in sync with the Swift copy
// (cleanFacebookOgTitle) in DeviceMetadataFetcher.swift.
function cleanFacebookOgTitle(s: string): string {
  let t = stripFacebookEngagementPrefix(s);
  t = t.replace(/\s*\|\s*[^|]+\s*\|\s*Facebook\s*$/i, '');
  t = t.replace(/\s*\|\s*Facebook\s*$/i, '');
  return t.trim();
}

// True when a Facebook title/description is generic FB chrome rather than a
// real caption — the logged-out Watch hub blurb, a login interstitial, or a
// bare placeholder. Builds on isGenericFacebookTitle (brokenDigest.ts) and
// mirrors the Swift looksLikeFacebookGeneric in DeviceMetadataFetcher.swift.
function looksLikeFacebookGenericText(s: string): boolean {
  const t = s.trim().toLowerCase();
  if (!t) return true;
  if (isGenericFacebookTitle(t)) return true;
  return [
    'video is the place to enjoy',
    'log in to facebook',
    'log into facebook',
    'you must log in',
  ].some(needle => t.includes(needle));
}

// Canonicalizes any Facebook VIDEO URL form to `https://www.facebook.com/reel/<id>/`.
// The shared forms (`/watch/?v=<id>`, `/<page>/videos/<slug>/<id>/`) serve a
// stripped no-og-tags stub far more often than the `/reel/<id>/` form, which
// (with an iPhone UA) serves the full og:title/og:description/og:image.
// Returns null when no numeric video id is extractable (fb.watch short links
// need a fetch first — the retry loop upgrades those via the stub's og:url).
function normalizeFacebookVideoUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().includes('facebook.com')) return null;
    const v = u.searchParams.get('v');
    if (v && /^\d{5,}$/.test(v)) return `https://www.facebook.com/reel/${v}/`;
    let m = u.pathname.match(/\/reel\/(\d{5,})/);
    if (m) return `https://www.facebook.com/reel/${m[1]}/`;
    m = u.pathname.match(/\/videos\/(?:[^/]*\/)?(\d{5,})\/?$/);
    if (m) return `https://www.facebook.com/reel/${m[1]}/`;
    return null;
  } catch {
    return null;
  }
}

// Recovers a caption from a Facebook `og:url` path slug. FB auto-generates video
// URLs as `.../videos/<slug>/<numeric-id>/`, where `<slug>` is the post caption
// lowercased with punctuation dropped and spaces → hyphens (fractions survive
// percent-encoded, e.g. `%C2%BD` → ½). Some reels/videos expose NO og:title and
// NO og:description to our datacenter fetch — this slug is then the only caption
// signal. De-slugifies the longest hyphenated, non-numeric path segment back into
// readable text; returns null when there's no descriptive slug (the bare
// `watch/?v=<id>` hub) or the result is too short to be a real caption.
// NOTE: kept in sync with the Swift copy (captionFromFacebookOgUrl) in
// DeviceMetadataFetcher.swift — update both when the FB URL format shifts.
function captionFromFacebookOgUrl(ogUrl: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(ogUrl);
  } catch {
    decoded = ogUrl;
  }
  const path = decoded.split(/[?#]/)[0];
  const slug = path
    .split('/')
    .filter(seg => seg.includes('-') && /[a-zA-Z]/.test(seg) && !seg.includes('.'))
    .sort((a, b) => b.length - a.length)[0];
  if (!slug) return null;
  const text = slug.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < 12) return null;
  return text;
}

// True when a Facebook caption ends in the ellipsis FB appends when capping
// og:description at ~200 chars — the marker that the full caption was cut.
// Shared by the enrichment chain (device-caption partial detection) and
// captionExtract (stale truncated cache detection).
function looksTruncatedFacebookCaption(s: string): boolean {
  return /(?:\.\.\.|…)\s*["'”’]?\s*$/.test(s);
}

// True for Facebook POST permalinks (timeline/page posts, group posts,
// story.php/permalink.php forms) — as opposed to reels/videos. Posts never
// carry the recipe in og tags: og:title is just the page name and every
// anonymous description surface is capped ~200 chars. Their full caption
// lives only in the embedded feed JSON, served to crawler UAs.
function isFacebookPostUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().includes('facebook.com')) return false;
    if (/\/(?:story|permalink)\.php$/i.test(u.pathname)) return true;
    return /\/posts\/|\/permalink\//i.test(u.pathname);
  } catch {
    return false;
  }
}

// Canonicalizes Facebook POST permalink variants to the `/posts/` form that
// Facebook answers with the full page. The equivalent story.php /
// permalink.php / group-permalink forms serve a stripped stub to datacenter
// IPs even with the Googlebot UA (verified 2026-07-28: story.php failed from
// the worker while the same post's /posts/ form succeeded); the canonical
// forms are:
//   story.php?story_fbid=<pfbid>&id=<page> → /<page>/posts/<pfbid>/
//   /groups/<gid>/permalink/<pid>/         → /groups/<gid>/posts/<pid>/
// Also swaps m.facebook.com → www.facebook.com. Returns null when the URL is
// not a recognizable post permalink needing normalization.
function normalizeFacebookPostUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.toLowerCase().includes('facebook.com')) return null;
    if (/\/(?:story|permalink)\.php$/i.test(u.pathname)) {
      const storyFbid = u.searchParams.get('story_fbid');
      const pageId = u.searchParams.get('id');
      if (storyFbid && pageId && /^\d+$/.test(pageId)) {
        return `https://www.facebook.com/${pageId}/posts/${storyFbid}/`;
      }
      return null;
    }
    const groupMatch = u.pathname.match(/\/groups\/([^/]+)\/(?:permalink|posts)\/(\d+)/i);
    if (groupMatch) {
      return `https://www.facebook.com/groups/${groupMatch[1]}/posts/${groupMatch[2]}/`;
    }
    const postsMatch = u.pathname.match(/^\/([^/]+)\/posts\/([^/?#]+)/i);
    if (postsMatch) {
      return `https://www.facebook.com/${postsMatch[1]}/posts/${postsMatch[2]}/`;
    }
    return null;
  } catch {
    return null;
  }
}

// Recovers the full post caption from the feed JSON Facebook embeds in the
// post page HTML: `"message":{"text":"<caption>"}` (present several times —
// page name, SEO block, feed story). Only the Googlebot UA fetch returns the
// full page containing this JSON; browser UAs from datacenter IPs get a ~10KB
// stub. Decodes the JSON string escapes (\n, \", \uXXXX) and returns the
// longest candidate, which is the real caption when several texts appear.
function extractFacebookPostMessage(html: string): string | null {
  let best = '';
  const re = /"message":\{"text":"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    let text: string;
    try {
      text = JSON.parse(`"${m[1]}"`);
    } catch {
      continue;
    }
    text = text.trim();
    if (text.length > best.length) best = text;
  }
  return best || null;
}

function extractRecipeDetailsFromHtml(html: string, sourceUrl: string): ParsedRecipeDetails | null {
  if (!html) {
    return null;
  }
  const recipeNode = extractRecipeNodeFromJsonLd(html);
  let fallbackTitle =
    extractMetaContent(html, 'property', 'og:title') ||
    extractMetaContent(html, 'name', 'twitter:title') ||
    extractTitleFromHtml(html);

  // Instagram does NOT serve og:title in its public HTML — only og:description
  // (with the full caption). When the title falls through to the page <title>
  // it lands on the literal string "Instagram", which the iOS share extension
  // then replaces with sourceURL.host ("www.instagram.com") because it looks
  // like junk. To get a real dish-name title, peek at og:description, strip
  // the "X likes, Y comments - author on date: " metadata prefix, and feed
  // the bare caption to extractInstagramRecipeTitle (which knows how to pull
  // a dish name from the caption's first line / pre-emoji segment).
  const isInstagram = /instagram\.com/i.test(sourceUrl);
  const isTikTok = /tiktok\.com/i.test(sourceUrl);
  const isFacebook = /facebook\.com|fb\.watch/i.test(sourceUrl);
  if (isInstagram && (!fallbackTitle || /^instagram$/i.test(fallbackTitle))) {
    const ogDesc = extractMetaContent(html, 'property', 'og:description')
      || extractMetaContent(html, 'name', 'twitter:description');
    if (ogDesc) {
      const prefixStripped = ogDesc
        .replace(/^[\d,]+\s+likes?,\s+[\d,]+\s+comments?\s+-\s+[^:]+:\s*[“"]?/i, '')
        .replace(/[”"]\s*\.?\s*$/, '')
        .trim();
      if (prefixStripped) fallbackTitle = prefixStripped;
    }
  }
  // "Redirecting..." is the <title> of the m.facebook.com JS interstitial that
  // datacenter IPs get for share/p/ links; it is never a recipe title.
  if (isFacebook && /^redirecting\.{0,3}$/i.test(fallbackTitle)) fallbackTitle = '';
  if (isFacebook && (!fallbackTitle || /^facebook$/i.test(fallbackTitle))) {
    const ogDesc = extractMetaContent(html, 'property', 'og:description')
      || extractMetaContent(html, 'name', 'twitter:description');
    if (ogDesc) {
      const stripped = stripFacebookEngagementPrefix(ogDesc);
      if (stripped) fallbackTitle = stripped;
    } else {
      // No og:title / og:description (FB video page) — derive the title from the
      // og:url slug caption, same signal the caption path recovers for Gemini.
      const ogUrl = extractMetaContent(html, 'property', 'og:url');
      const slugCaption = ogUrl ? captionFromFacebookOgUrl(ogUrl) : null;
      if (slugCaption) fallbackTitle = slugCaption;
    }
  }
  if (isInstagram && fallbackTitle) {
    fallbackTitle = extractInstagramRecipeTitle(fallbackTitle);
  } else if (isTikTok && fallbackTitle) {
    fallbackTitle = extractTikTokRecipeTitle(fallbackTitle);
  } else if (isFacebook && fallbackTitle) {
    // FB often puts the engagement stats in og:TITLE itself, e.g.
    // "649K views · 6.1K reactions | Triple Chocolate Banana Bread" — strip
    // that prefix before the dish-name extractor so the title isn't junk.
    fallbackTitle = extractTikTokRecipeTitle(stripFacebookEngagementPrefix(fallbackTitle));
  }

  const fallbackImage = extractOgImageUrlFromHtml(html, sourceUrl);

  if (!recipeNode) {
    if (!fallbackTitle && !fallbackImage) {
      return null;
    }
    return {
      title: fallbackTitle,
      ingredients: [],
      steps: [],
      mealTypes: inferMealTypesFromTitle(fallbackTitle || ''),
      cuisines: [],
      durationMinutes: null,
      imageUrl: fallbackImage
    };
  }

  // JSON-LD string fields carry raw HTML entities on some blogs (AllRecipes
  // ships "Alysia&#39;s Basic Meat Lasagna" in recipeNode.name), and unlike the
  // og:/meta path — extractMetaContent decodes on the way out — nothing
  // decoded these, so the entity reached the saved recipe. Decode here at the
  // point HTML-sourced text enters, rather than inside sanitizeStringArray /
  // normalizeInstructionList, which are shared with the Gemini paths whose
  // output is already plain text.
  const titleCandidate = decodeHtmlEntities(
    (recipeNode.name || recipeNode.headline || fallbackTitle || '').toString().trim()
  );
  const ingredients = sanitizeStringArray(recipeNode.recipeIngredient || recipeNode.ingredients)
    .map(decodeHtmlEntities);
  const steps = normalizeInstructionList(
    recipeNode.recipeInstructions || recipeNode.instructions || recipeNode.recipeDirections
  ).map(decodeHtmlEntities);
  const mealTypes = extractMealTypesFromNode(recipeNode);
  const durationMinutes =
    parseDurationValue(recipeNode.totalTime) ??
    parseDurationValue(recipeNode.cookTime) ??
    parseDurationValue(recipeNode.prepTime) ??
    null;
  const imageCandidate = extractImageFromRecipeNode(recipeNode) || fallbackImage;

  return {
    title: titleCandidate || fallbackTitle,
    ingredients,
    steps,
    mealTypes,
    cuisines: [],
    durationMinutes,
    imageUrl: resolveExternalUrl(imageCandidate, sourceUrl)
  };
}

function extractRecipeNodeFromJsonLd(html: string): Record<string, any> | null {
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRegex.exec(html))) {
    const rawContent = match[1]?.trim();
    if (!rawContent) {
      continue;
    }
    const cleaned = rawContent.replace(/<!--([\s\S]*?)-->/g, '').trim();
    if (!cleaned) {
      continue;
    }
    try {
      const parsed = JSON.parse(cleaned);
      const recipeNode = findRecipeNode(parsed);
      if (recipeNode) {
        return recipeNode;
      }
    } catch (error) {
      // Ignore malformed JSON-LD blocks.
    }
  }
  return null;
}

function findRecipeNode(candidate: any): Record<string, any> | null {
  if (!candidate) {
    return null;
  }
  if (Array.isArray(candidate)) {
    for (const entry of candidate) {
      const found = findRecipeNode(entry);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (typeof candidate === 'object') {
    const typeValue = candidate['@type'] || candidate.type;
    const types = Array.isArray(typeValue) ? typeValue : typeValue ? [typeValue] : [];
    if (types.some((type) => typeof type === 'string' && type.toLowerCase().includes('recipe'))) {
      return candidate as Record<string, any>;
    }
    if (candidate['@graph']) {
      return findRecipeNode(candidate['@graph']);
    }
    if (candidate.mainEntity) {
      const nested = findRecipeNode(candidate.mainEntity);
      if (nested) {
        return nested;
      }
    }
    if (candidate.itemListElement) {
      return findRecipeNode(candidate.itemListElement);
    }
  }
  return null;
}

function normalizeInstructionList(value: unknown): string[] {
  const steps: string[] = [];
  const pushStep = (text: unknown) => {
    if (!text) {
      return;
    }
    const cleaned = String(text).trim();
    if (cleaned) {
      steps.push(cleaned);
    }
  };

  const handleNode = (node: unknown): void => {
    if (!node) {
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(handleNode);
      return;
    }
    if (typeof node === 'string') {
      node
        .split(/\r?\n+/)
        .map((segment) => segment.trim())
        .filter(Boolean)
        .forEach(pushStep);
      return;
    }
    if (typeof node === 'object') {
      const record = node as Record<string, any>;
      if (Array.isArray(record.itemListElement)) {
        handleNode(record.itemListElement);
        return;
      }
      pushStep(record.text || record.description || record.name);
    }
  };

  handleNode(value);
  return steps;
}

function extractImageFromRecipeNode(node: Record<string, any>): string {
  const image = node.image;
  if (!image) {
    return '';
  }
  if (typeof image === 'string') {
    return image.trim();
  }
  if (Array.isArray(image) && image.length > 0) {
    const first = image[0];
    if (typeof first === 'string') {
      return first.trim();
    }
    if (first && typeof first === 'object' && typeof first.url === 'string') {
      return first.url.trim();
    }
  }
  if (typeof image === 'object' && typeof image.url === 'string') {
    return image.url.trim();
  }
  return '';
}

function inferMealTypesFromTitle(title: string): string[] {
  if (!title) {
    return [];
  }
  const normalized = new Set<string>();
  const lower = title.toLowerCase();

  // Check for breakfast items
  if (/\b(pancake|waffle|omelette|omelet|eggs?|french toast|breakfast|morning|overnight oat|granola|muffin|croissant)\b/i.test(lower)) {
    normalized.add('breakfast');
  }

  // Check for dessert items
  if (/\b(cake|cookie|brownie|pie|tart|pudding|mousse|cheesecake|ice cream|dessert|sweet|chocolate|caramel|pastry|crumb|cinnamon roll)\b/i.test(lower)) {
    normalized.add('dessert');
  }

  // Check for appetizers/snacks
  if (/\b(appetizer|dip|snack|slider|finger food|bruschetta|crostini|tapas)\b/i.test(lower)) {
    normalized.add('appetizer');
  }

  // Check for soup (typically lunch/dinner)
  if (/\b(soup|stew|chowder|broth|bisque)\b/i.test(lower)) {
    normalized.add('dinner');
  }

  // Check for main dishes (dinner)
  if (/\b(chicken|beef|pork|salmon|fish|steak|roast|braised|baked|grilled|curry|pasta|noodle|rice bowl|stir.?fry)\b/i.test(lower)) {
    if (!normalized.has('breakfast') && !normalized.has('dessert')) {
      normalized.add('dinner');
    }
  }

  // Check for salads (typically lunch)
  if (/\b(salad)\b/i.test(lower)) {
    normalized.add('lunch');
  }

  return Array.from(normalized);
}

function extractMealTypesFromNode(node: Record<string, any>): string[] {
  const values = new Set<string>();
  const collect = (input: unknown) => {
    if (!input) {
      return;
    }
    if (Array.isArray(input)) {
      input.forEach(collect);
      return;
    }
    if (typeof input === 'string') {
      input
        .split(/[,\/]/)
        .map((segment) => segment.trim())
        .filter(Boolean)
        .forEach((segment) => values.add(segment));
    }
  };

  collect(node.recipeCategory);
  collect(node.keywords);

  const normalized = new Set<string>();
  for (const value of values) {
    const mapped = mapMealTypeKeyword(value);
    if (mapped) {
      normalized.add(mapped);
    }
  }
  return Array.from(normalized);
}

function mapMealTypeKeyword(value: string): string | null {
  const normalized = value.toLowerCase();
  const simple = normalized.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (simple.includes('dessert') || simple.includes('sweet')) {
    return ensureMealType('dessert');
  }
  if (simple.includes('breakfast')) {
    return ensureMealType('breakfast');
  }
  if (simple.includes('lunch')) {
    return ensureMealType('lunch');
  }
  if (
    simple.includes('dinner') ||
    simple.includes('supper') ||
    simple.includes('main course') ||
    simple.includes('main dish') ||
    simple.includes('entree')
  ) {
    return ensureMealType('dinner');
  }
  if (
    simple.includes('appetizer') ||
    simple.includes('starter') ||
    simple.includes('side dish') ||
    simple.includes('side')
  ) {
    return ensureMealType('appetizer');
  }
  if (simple.includes('snack') || simple.includes('treat')) {
    return ensureMealType('snack');
  }
  return null;
}

function ensureMealType(type: string): string | null {
  return KNOWN_MEAL_TYPES.includes(type) ? type : null;
}

function parseDurationValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const isoMinutes = parseIsoDuration(trimmed);
    if (isoMinutes !== null) {
      return isoMinutes;
    }
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.round(numeric);
    }
    let minutes = 0;
    const hoursMatch = trimmed.match(/(\d+(?:\.\d+)?)\s*(?:hours|hour|hrs|hr|h)\b/i);
    if (hoursMatch) {
      minutes += Math.round(Number(hoursMatch[1]) * 60);
    }
    const minsMatch = trimmed.match(/(\d+(?:\.\d+)?)\s*(?:minutes|minute|mins|min|m)\b/i);
    if (minsMatch) {
      minutes += Math.round(Number(minsMatch[1]));
    }
    return minutes > 0 ? minutes : null;
  }
  return null;
}

function parseIsoDuration(value: string): number | null {
  const match = value.match(
    /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i
  );
  if (!match) {
    return null;
  }
  const weeks = match[1] ? Number(match[1]) : 0;
  const days = match[2] ? Number(match[2]) : 0;
  const hours = match[3] ? Number(match[3]) : 0;
  const minutes = match[4] ? Number(match[4]) : 0;
  const seconds = match[5] ? Number(match[5]) : 0;
  const totalMinutes = weeks * 7 * 24 * 60 + days * 24 * 60 + hours * 60 + minutes + Math.round(seconds / 60);
  return totalMinutes > 0 ? totalMinutes : null;
}

function extractOgImageUrlFromHtml(html: string, baseUrl: string): string {
  const ogImage =
    extractMetaContent(html, 'property', 'og:image') ||
    extractMetaContent(html, 'name', 'twitter:image');
  if (!ogImage) {
    return '';
  }
  return resolveExternalUrl(ogImage, baseUrl);
}

function extractTitleFromHtml(html: string): string {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    return decodeHtmlEntities(titleMatch[1]).trim();
  }
  return '';
}

function extractMetaContent(html: string, attribute: 'name' | 'property', value: string): string {
  const patterns = [
    new RegExp(`<meta[^>]*${attribute}=["']${value}["'][^>]*content=["']([^"']+)["'][^>]*>`, 'i'),
    new RegExp(`<meta[^>]*content=["']([^"']+)["'][^>]*${attribute}=["']${value}["'][^>]*>`, 'i')
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) {
      return decodeHtmlEntities(match[1]).trim();
    }
  }
  return '';
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    // Handle numeric entities (decimal and hex)
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function resolveExternalUrl(value: string, baseUrl: string): string {
  if (!value) {
    return '';
  }
  try {
    const resolved = new URL(value, baseUrl);
    return resolved.toString();
  } catch (error) {
    return value;
  }
}

// Hosts the app accepts as recipe sources. Limited to the short-video
// platforms the product is positioned around so a bad actor can't trick a
// friend into tapping "View source" on a phishing/malware page saved as a
// recipe. Matches exact host or any subdomain (e.g. `www.tiktok.com`,
// `m.youtube.com`). Suffix match is rooted with a leading dot to avoid the
// classic `tiktok.com.evil.com` bypass.
const ALLOWED_SOURCE_HOSTS = [
  'tiktok.com',
  'instagram.com',
  // Facebook reels: parse/enrich are login-walled from the worker's datacenter
  // IPs, but the iOS Share Extension fetches FB og data on-device (residential
  // IP) for a clean title + thumbnail. Allowlisted so /recipes/create + /enrich
  // accept FB links. The isFacebookLinkShim guard below still blocks the
  // facebook.com/l.php?u= open redirector.
  'facebook.com',
  'fb.watch',
  'youtube.com',
  'youtu.be',
  // Pinterest removed: pins link out to a long tail of arbitrary recipe blogs
  // we don't allowlist, so import was shallow/broken. Rejected until the
  // SSRF-safe pin-resolution follow-up lands. See project_pinterest_import_gap.
  'allrecipes.com',
  // cooking.nytimes.com only — keeps the rule tight to NYT Cooking and
  // doesn't admit arbitrary nytimes.com paths. The leading-dot suffix match
  // still works (matches e.g. cooking.nytimes.com exactly, but not nytimes.com).
  'cooking.nytimes.com',
  'freshoffthegrid.com',
  // docs.google.com only — a link-shared Google Doc serves og:title/og:image/
  // og:description that the existing parser + Gemini enrichment read directly.
  // Scoped to the docs subdomain on purpose: bare `google.com` would admit the
  // `google.com/url?q=` open redirect and reopen the phishing hole this list closes.
  'docs.google.com',
] as const;

function isAllowedSourceHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ALLOWED_SOURCE_HOSTS.some(d => host === d || host.endsWith('.' + d));
}

// Facebook's external-link shim (facebook.com/l.php?u=<arbitrary URL>, and any
// facebook URL carrying a `u=` redirect target) is an open redirector. Even
// though facebook.com is allowlisted for reels, allowing the shim would let a
// crafted link bounce "View source" to an attacker page — the exact phishing
// hole the allowlist closes (mirrors the docs.google.com / google.com note).
// Real reels/videos/share links (/reel/, /watch, /share/...) carry no `u=`
// param and a non-/l.php path, so they pass.
function isFacebookLinkShim(parsedUrl: URL): boolean {
  const host = parsedUrl.hostname.toLowerCase();
  if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return false;
  if (parsedUrl.pathname.toLowerCase() === '/l.php') return true;
  return parsedUrl.searchParams.has('u');
}

// fetch with MANUAL redirect-following, hard-capped at `maxHops`. Facebook
// serves datacenter IPs an endlessly-NESTING login redirect for fb.watch links
// (login/?next=login/?next=...), so redirect:'follow' burns ~20 subrequests per
// fetch (Cloudflare counts every hop) and one enrich request blows the whole
// 50-subrequest budget — every later fetch dies with "Too many subrequests".
// Returns the final response (non-redirect, or the last 3xx when capped).
async function fetchFollowCapped(input: string, init: RequestInit = {}, maxHops = 3): Promise<Response> {
  let current = input;
  for (let hop = 0; ; hop++) {
    const response = await fetch(current, { ...init, redirect: 'manual' });
    const location = response.status >= 300 && response.status < 400
      ? response.headers.get('location')
      : null;
    if (!location || hop >= maxHops - 1) return response;
    const next = new URL(location, current).toString();
    // Never follow INTO a login wall — it only nests deeper. Hand the 3xx back
    // so callers can see the login Location and stop retrying.
    if (next === current || isFacebookLoginWallUrl(next)) return response;
    current = next;
  }
}

// True for Facebook's login-wall URLs (www.facebook.com/login.php?next=...,
// www.fb.watch/login/?next=...) — the dead-end FB redirects datacenter IPs to.
function isFacebookLoginWallUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const isFb = host.includes('facebook.com') || host === 'fb.watch' || host.endsWith('.fb.watch');
    return isFb && u.pathname.toLowerCase().startsWith('/login');
  } catch {
    return false;
  }
}

function isMobileFacebookUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname.toLowerCase() === 'm.facebook.com';
  } catch {
    return false;
  }
}

// Resolve iOS Share Extension short URLs (vm.tiktok.com, tiktok.com/t/..., etc.)
// to their canonical form and strip tracking params. r.jina.ai and oEmbed both
// return better results when given the fully-expanded URL.
async function resolveSourceUrl(sourceUrl: string): Promise<string> {
  try {
    const parsed = new URL(sourceUrl);

    // Strip known tracking params for stable cache keys and cleaner scrapes.
    const trackingParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'igsh', 'ig_rid', 'fbclid'];
    const clean = new URL(parsed.toString());
    trackingParams.forEach((p) => clean.searchParams.delete(p));

    // Short-URL hosts that 301/302-redirect to the canonical page.
    const needsResolve =
      parsed.hostname === 'vm.tiktok.com' ||
      parsed.hostname === 'vt.tiktok.com' ||
      (parsed.hostname.endsWith('tiktok.com') && parsed.pathname.startsWith('/t/')) ||
      parsed.hostname === 'youtu.be' ||
      parsed.hostname === 'fb.watch' ||
      parsed.hostname.endsWith('.fb.watch') ||
      (parsed.hostname.endsWith('facebook.com') && parsed.pathname.startsWith('/share/'));

    if (!needsResolve) return clean.toString();

    // Follow redirects MANUALLY, hard-capped at 3 hops. redirect:'follow'
    // counts every hop against the invocation's 50-subrequest budget, and FB
    // serves datacenter IPs a login-redirect loop for fb.watch links — one
    // resolve then burns the whole budget and every later fetch in the enrich
    // request dies with "Too many subrequests". FB also gets the iPhone Safari
    // UA (same split as fetchOembedCaption): the bot UA is what draws the
    // login-wall redirect in the first place.
    const isFacebookShort =
      parsed.hostname === 'fb.watch' ||
      parsed.hostname.endsWith('.fb.watch') ||
      parsed.hostname.endsWith('facebook.com');
    const userAgent = isFacebookShort
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
      : 'Mozilla/5.0 (compatible; RecipeBot/1.0)';

    const MAX_HOPS = 3;
    const original = clean.toString();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    // One capped redirect chain. Returns null when it dead-ends on a FB login
    // wall so the login URL never becomes the cache key / strategy target.
    const follow = async (ua: string): Promise<string | null> => {
      let current = original;
      for (let hop = 0; hop < MAX_HOPS; hop++) {
        const response = await fetch(current, {
          method: 'HEAD',
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'User-Agent': ua },
        });
        const location = response.status >= 300 && response.status < 400
          ? response.headers.get('location')
          : null;
        console.log('[resolve]', { hop, url: current.slice(0, 120), status: response.status, location: location ? location.slice(0, 120) : null });
        if (!location) break;
        const next = new URL(location, current).toString();
        if (next === current) break;
        current = next;
        // A login-wall hop never leads anywhere useful — FB nests
        // login/?next=login/?next=... forever.
        if (isFacebookLoginWallUrl(current)) return null;
        // A post permalink IS the answer: don't HEAD it. story.php login-walls
        // datacenter IPs on its own, so probing would throw away a good URL.
        // The caption path canonicalizes it to the /posts/ form FB serves.
        if (isFacebookPostUrl(current)) return current;
      }
      return isFacebookLoginWallUrl(current) ? null : current;
    };

    try {
      const resolved = await follow(userAgent);
      // facebook.com/share/p/ (post) links: with the iPhone UA, FB bounces
      // datacenter IPs to m.facebook.com, which serves a JS "Redirecting..."
      // interstitial (no og tags) or the login wall. The Googlebot UA the
      // page-post caption path already relies on gets a direct 302 to the
      // canonical story.php URL instead, so retry the chain once with it.
      const landedOnMobile = resolved !== null && isMobileFacebookUrl(resolved);
      if (isFacebookShort && (resolved === null || landedOnMobile)) {
        const retried = await follow(FACEBOOK_GOOGLEBOT_UA);
        if (retried !== null && !isMobileFacebookUrl(retried)) return retried;
      }
      return resolved === null || landedOnMobile ? original : resolved;
    } finally {
      clearTimeout(timeoutId);
    }
  } catch {
    return sourceUrl;
  }
}

type FetchOembedCaptionDeps = {
  fetchImpl?: typeof fetch;
  // Invoked when the caption was recovered from the FB og:url slug fallback (a
  // lossy, truncated signal) rather than a real og:description. Lets captionExtract
  // route it through the lenient extractor instead of the strict one.
  onSlugFallback?: () => void;
};

// Returns the oEmbed "title" field (which is usually the post caption on social
// platforms), formatted as "Recipe by <author>: <caption>". Returns null for
// hosts without an oEmbed endpoint we know about, or when the fetch fails.
// Pulls the caption from a public Instagram / TikTok / YouTube URL by
// fetching the page directly and reading <meta property="og:description">.
//
// History: this function used to call each platform's oEmbed endpoint, but
// Instagram's public oEmbed has been deprecated since Oct 2020 (returns the
// login HTML instead of JSON), TikTok's oEmbed truncates the caption, and
// YouTube's oEmbed never includes the description. The og:description meta
// tag on the public HTML carries the full caption for all three platforms,
// so we read it directly with a browser User-Agent. This is what ReciMe and
// other apps do. ~95% accuracy on captions with explicit Ingredients/Method
// sections; replaces a path that was silently failing for Instagram.
async function fetchOembedCaption(
  sourceUrl: string,
  deps: FetchOembedCaptionDeps = {}
): Promise<string | null> {
  // Default goes through fetchFollowCapped: FB login-redirect loops otherwise
  // eat the invocation's subrequest budget (see that helper's comment).
  const { fetchImpl = fetchFollowCapped } = deps;
  let parsed: URL;
  let isInstagram = false;
  let isTikTok = false;
  let isYouTube = false;
  let isFacebook = false;
  try {
    parsed = new URL(sourceUrl);
    isInstagram = parsed.hostname.includes('instagram.com');
    isTikTok = parsed.hostname.includes('tiktok.com');
    isYouTube = parsed.hostname.includes('youtube.com') || parsed.hostname.includes('youtu.be');
    isFacebook = parsed.hostname.includes('facebook.com') || parsed.hostname === 'fb.watch' || parsed.hostname.endsWith('.fb.watch');
    if (!isInstagram && !isTikTok && !isYouTube && !isFacebook) return null;
  } catch {
    return null;
  }

  // Facebook: the shared /watch/?v= and /videos/ forms serve a stripped stub
  // far more often than /reel/<id>/, which (with the iPhone UA below) serves
  // the full og tags — normalize up front when the video id is in the URL.
  // fb.watch short links carry no id; the retry loop upgrades those from the
  // stub's og:url after the first attempt.
  let targetUrl = sourceUrl;
  if (isFacebook) {
    targetUrl = normalizeFacebookVideoUrl(sourceUrl)
      ?? normalizeFacebookPostUrl(sourceUrl)
      ?? sourceUrl;
  }
  // FB POST permalinks (not reels/videos): no anonymous surface carries the
  // full caption — og:title is the bare page name and og:/twitter:description
  // cap at ~200 chars. A Googlebot UA is the one fetch FB answers with the
  // full page, which embeds the complete caption as `"message":{"text":...}`
  // JSON; extractFacebookPostMessage pulls it out below.
  const isFacebookPost = isFacebook && isFacebookPostUrl(targetUrl);
  // FB og:url slug caption seen on a stub attempt — kept as the LAST resort,
  // returned only when no retry recovers a real og:description/og:title.
  let pendingSlugCaption: string | null = null;

  // 5 attempts — same rationale as fetchRecipeHtml. IG/TT/YT serve 403 or a
  // stripped login-wall HTML to worker IPs most of the time; retries roll
  // the dice multiple times to land on the ~20% (IG) / ~50% (TikTok oEmbed)
  // window where the full HTML comes through.
  const MAX_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const isLast = attempt === MAX_ATTEMPTS - 1;
    try {
      const response = await fetchImpl(targetUrl, {
        // A real Safari/Chrome User-Agent is mandatory — Instagram and TikTok
        // serve a stripped-down empty-meta page to bot-shaped UAs, and the
        // RecipeBot/1.0 UA we used previously tripped that filter. Facebook is
        // the inverse: DESKTOP UAs draw the walled/stripped variant far more
        // often, while an iPhone Safari UA gets the real og tags — same
        // per-platform split as DeviceMetadataFetcher.swift (keep in sync).
        headers: {
          'User-Agent': isFacebookPost
            ? FACEBOOK_GOOGLEBOT_UA
            : isFacebook
            ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
            : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.5',
        },
      });
      if (!response.ok) {
        // A redirect into the FB login wall is deterministic for this
        // invocation's IP — further attempts are wasted subrequests.
        const redirectTarget = response.status >= 300 && response.status < 400
          ? response.headers.get('location')
          : null;
        if (redirectTarget && isFacebookLoginWallUrl(new URL(redirectTarget, targetUrl).toString())) break;
        if (isLast) break;
        continue;
      }
      const html = await response.text();

      // TikTok pages no longer carry og:description; the full caption is in
      // the embedded item JSON of the page we already have (no extra fetch).
      if (isTikTok) {
        const ttItem = extractTikTokItemFromHtml(html);
        if (ttItem?.caption) {
          return `Recipe by TikTok creator:\n\n${ttItem.caption}`;
        }
      }

      const ogMatch = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']*)["']/i);
      const twMatch = html.match(/<meta\s+name=["']twitter:description["']\s+content=["']([^"']*)["']/i);
      const raw = (ogMatch?.[1] ?? twMatch?.[1] ?? '').trim();

      if (isFacebook) {
        // FB caps og:description at ~200 chars but reels/videos carry the FULL
        // recipe (ingredients AND steps) in og:title, wrapped in engagement +
        // page chrome. Clean both and keep the longest real candidate — a group
        // post's og:title cleans down to the short group name and loses, so the
        // description path is preserved there. Generic hub/login text never wins.
        const rawTitle = (extractMetaContent(html, 'property', 'og:title')
          || extractMetaContent(html, 'name', 'twitter:title') || '').trim();
        let best = '';
        const descCandidate = raw ? stripFacebookEngagementPrefix(decodeHtmlEntities(raw)) : '';
        const titleCandidate = rawTitle ? cleanFacebookOgTitle(decodeHtmlEntities(rawTitle)) : '';
        // Post pages fetched with the Googlebot UA embed the FULL caption as
        // feed JSON — the gold candidate, always longer than the capped og
        // descriptions when present.
        const messageCandidate = extractFacebookPostMessage(html) ?? '';
        for (const cand of [descCandidate, titleCandidate, messageCandidate]) {
          if (cand && !looksLikeFacebookGenericText(cand) && cand.length > best.length) best = cand;
        }
        if (best) {
          return `Recipe by Facebook creator:\n\n${best}`;
        }
        // Stub (no usable og:description/og:title). Remember the og:url slug as
        // a last resort, and upgrade the remaining attempts to the /reel/<id>/
        // form when the stub's og:url reveals the video id.
        const ogUrl = extractMetaContent(html, 'property', 'og:url');
        if (ogUrl) {
          if (!pendingSlugCaption) {
            pendingSlugCaption = captionFromFacebookOgUrl(ogUrl);
          }
          const reelForm = normalizeFacebookVideoUrl(ogUrl);
          if (reelForm && reelForm !== targetUrl) targetUrl = reelForm;
        }
        if (isLast) break;
        continue;
      }

      if (!raw) {
        if (isLast) return null;
        continue;
      }

      let caption = decodeHtmlEntities(raw);

      // Instagram wraps the caption in a metadata prefix like:
      //   1,075 likes, 23 comments - alicelovesbreakfast on May 6, 2026: "<caption>"
      // Strip the prefix + the trailing closing quote so Gemini sees just the
      // creator's text.
      if (isInstagram) {
        const prefixMatch = caption.match(/^[\d,]+\s+likes?,\s+[\d,]+\s+comments?\s+-\s+[^:]+:\s*[“"]?/i);
        if (prefixMatch) {
          caption = caption.slice(prefixMatch[0].length).replace(/[”"]\s*\.?\s*$/, '').trim();
        }
      }
      if (!caption) {
        if (isLast) return null;
        continue;
      }

      const author = isInstagram ? 'Instagram creator' : isTikTok ? 'TikTok creator' : 'YouTube creator';
      return `Recipe by ${author}:\n\n${caption}`;
    } catch (err) {
      console.log('[enrich]', { strategy: 'social-caption', url: sourceUrl, outcome: 'error', error: String(err) });
      if (isLast) break;
    }
  }

  // Every attempt served a stub/error. For FB, fall back to the og:url slug
  // caption (lossy, truncated) so Gemini still has something — signalled via
  // onSlugFallback so captionExtract runs the lenient extractor on it.
  if (isFacebook && pendingSlugCaption) {
    deps.onSlugFallback?.();
    return `Recipe by Facebook creator:\n\n${pendingSlugCaption}`;
  }
  return null;
}

// Enrichment result shape shared by all strategy functions. When a strategy
// cannot extract, it returns this object with empty arrays — the orchestrator
// treats empty ingredients+steps as the fall-through signal.
type EnrichmentResult = {
  title: string;
  imageUrl: string;
  mealTypes: string[];
  cuisines: string[];
  ingredients: string[];
  steps: string[];
  durationMinutes: number | null;
  notes: string;
  provenance: 'extracted' | 'inferred' | 'title-only' | null;
  // Gemini's verdict on whether the source content is about food/cooking at
  // all. false = confidently non-food (workout reels, hiking trails) and gets
  // persisted as is_food = 0 so the public discover shelf can drop the row.
  // null/undefined = no verdict (chain never saw content) — never overwrites
  // a stored value.
  isFood?: boolean | null;
};

const EMPTY_ENRICHMENT: EnrichmentResult = {
  title: '',
  imageUrl: '',
  mealTypes: [],
  cuisines: [],
  ingredients: [],
  steps: [],
  durationMinutes: null,
  notes: '',
  provenance: null,
  isFood: null,
};

function buildExtractOnlyPrompt(captionText: string): string {
  return `You are extracting a recipe from a social-media post or rendered web page. Extract ONLY what is explicitly present. DO NOT invent ingredients, quantities, or steps. DO NOT guess from the title or general culinary knowledge.

Rules:
- An ingredient list is any sequence of items, each with a quantity (e.g., "2 cups flour", "1 tbsp olive oil", "1 can sardines"), introduced by a header such as "Ingredients:", "Ingredients", "You'll need:", "What you need:", "For the <component>", "For the sauce", "Zutaten", "Ingredientes", or similar heading in any language. Also recognize implicit lists: a contiguous block of bulleted or hyphenated items each beginning with a quantity counts as an ingredient list. Extract each ingredient verbatim.
- A step/instruction list is any sequence of cooking or preparation actions, introduced by a header like "Instructions:", "Steps:", "Method:", "Directions:", "Preparation:", "Zubereitung", "Preparación", or similar heading in any language. Also recognize implicit step lists: numbered items (1., 2., 3.) or emoji-numbered items (1️⃣, 2️⃣, 3️⃣) that describe cooking actions. Extract each step verbatim, preserving the creator's voice.
- A recipe may have multiple ingredient sub-lists (e.g., "For the dough", "For the topping"). Merge them into a single ingredients array in the order they appear.
- Minor normalization is OK: "tbs" -> "tbsp", "1c" -> "1 cup". Preserve the language of the original text — do NOT translate.
- If the text does NOT contain at least one quantified ingredient item AND at least one step/action, return empty arrays. Do not extract partial recipes (e.g., ingredients without steps = empty).
- Short marketing blurbs, hashtag dumps, navigation/chrome text, and error pages (like "HTTP ERROR 429") are NOT recipes — return empty arrays.

Return JSON matching this schema:
{ "ingredients": [], "steps": [], "mealTypes": [], "cuisines": [], "durationMinutes": null, "notes": "", "title": "", "isFood": true }

For cuisines, pick at most 2 entries from this enum based ONLY on what's explicit (dish name, hashtags, creator's words): ["african","american","british","chinese","filipino","french","indian","indonesian","italian","japanese","korean","mediterranean","mexican","middle-eastern","nordic","thai","vietnamese"]. Use the lowercase hyphenated form. If nothing in the text indicates a cuisine, return [].

For isFood: set false ONLY when the content is clearly not about food, cooking, or drink (e.g., workout routines, hiking trails, travel vlogs, fashion). Food-adjacent, ambiguous, or unreadable content (error pages, empty chrome text) stays true.

Text:
${captionText}`;
}

// Lenient variant for the caption-PROVIDED path only (admin re-enrich paste, iOS
// on-device caption import). A person deliberately handed us this caption, so we
// salvage as much as is literally written: ingredient NAMES without quantities
// count, and an ingredient list with no written steps is a valid partial recipe
// (the method is usually shown in the video, not typed). The strict
// buildExtractOnlyPrompt still guards the SCRAPED auto-import paths
// (captionExtract / textInference) against fabricating junk. Invention is still
// forbidden here — we only relax what counts as "present", never make data up.
function buildLenientCaptionExtractPrompt(captionText: string): string {
  return `You are extracting a recipe from a social-media caption that a person has deliberately provided. Extract ONLY what is explicitly written. DO NOT invent ingredients, quantities, or steps. DO NOT guess amounts or fill in a method from general culinary knowledge.

Rules:
- An ingredient list is any sequence of food/drink items, introduced by a header such as "Ingredients:", "You'll need:", "For the <component>", or similar in any language, OR an implicit list: a contiguous block of bulleted, checkbox (▢, ☐, ✅, •, -), or hyphenated items naming ingredients. Items do NOT need a quantity — extract bare ingredient names verbatim too. If an amount is written, keep it; if not, extract the name alone and do NOT add an amount.
- A step/instruction list is any sequence of cooking or preparation actions, introduced by a header like "Instructions:", "Steps:", "Method:", "Directions:", "Preparation:", or similar in any language, or implicit numbered (1., 2.) or emoji-numbered (1️⃣, 2️⃣) items. Extract each step verbatim, preserving the creator's voice. If the caption has NO steps, return an empty steps array — do NOT invent steps.
- An ingredient list with NO steps IS a valid partial recipe here: extract the ingredients and leave steps empty. This is intentional — do not reject a caption just because the method is missing.
- A recipe may have multiple ingredient sub-lists (e.g., "For the dough", "For the topping"). Merge them into a single ingredients array in the order they appear.
- Minor normalization is OK: "tbs" -> "tbsp", "1c" -> "1 cup". Preserve the language of the original text — do NOT translate.
- Pure hashtag dumps, marketing blurbs with no ingredient list, navigation/chrome text, and error pages (like "HTTP ERROR 429") are NOT recipes — return empty arrays.

Return JSON matching this schema:
{ "ingredients": [], "steps": [], "mealTypes": [], "cuisines": [], "durationMinutes": null, "notes": "", "title": "", "isFood": true }

For cuisines, pick at most 2 entries from this enum based ONLY on what's explicit (dish name, hashtags, creator's words): ["african","american","british","chinese","filipino","french","indian","indonesian","italian","japanese","korean","mediterranean","mexican","middle-eastern","nordic","thai","vietnamese"]. Use the lowercase hyphenated form. If nothing in the text indicates a cuisine, return [].

For isFood: set false ONLY when the content is clearly not about food, cooking, or drink (e.g., workout routines, hiking trails, travel vlogs, fashion). Food-adjacent, ambiguous, or unreadable content (error pages, empty chrome text) stays true.

Text:
${captionText}`;
}

function parsedToEnrichmentResult(parsed: any): EnrichmentResult {
  return {
    title: typeof parsed?.title === 'string' ? parsed.title.trim() : '',
    imageUrl: typeof parsed?.imageUrl === 'string' ? parsed.imageUrl.trim() : '',
    mealTypes: Array.isArray(parsed?.mealTypes) ? sanitizeStringArray(parsed.mealTypes) : [],
    cuisines: Array.isArray(parsed?.cuisines) ? sanitizeStringArray(parsed.cuisines) : [],
    ingredients: Array.isArray(parsed?.ingredients) ? sanitizeStringArray(parsed.ingredients) : [],
    steps: Array.isArray(parsed?.steps) ? sanitizeStringArray(parsed.steps) : [],
    durationMinutes:
      typeof parsed?.durationMinutes === 'number' && Number.isFinite(parsed.durationMinutes)
        ? Math.max(0, Math.round(parsed.durationMinutes))
        : null,
    notes: typeof parsed?.notes === 'string' ? parsed.notes.trim() : '',
    provenance: null,
    isFood: typeof parsed?.isFood === 'boolean' ? parsed.isFood : null,
  };
}

type StructuredHtmlDeps = {
  fetchRecipeHtml?: typeof fetchRecipeHtml;
};

// Reads structured recipe data (JSON-LD schema.org/Recipe, falling back to
// microdata/og inside extractRecipeDetailsFromHtml) straight from a recipe
// blog's HTML. This is the SAME extractor the /recipes/parse fast path uses,
// so enrich becomes as reliable as parse for blogs (AllRecipes, Fresh Off The
// Grid, NYT Cooking, Google Docs).
//
// Host-gated: Instagram / TikTok / YouTube / Facebook are caption- or
// video-based and have no usable JSON-LD recipe node, so we return empty
// immediately WITHOUT fetching -- leaving their latency and winning strategy
// byte-for-byte unchanged. The chain falls through to captionExtract /
// youtubeVideo / textInference for those hosts exactly as before.
async function structuredHtml(
  env: Env,
  sourceUrl: string,
  _title: string,
  deps: StructuredHtmlDeps = {}
): Promise<EnrichmentResult> {
  const startedAt = Date.now();
  const fetcher = deps.fetchRecipeHtml ?? fetchRecipeHtml;

  try {
    new URL(sourceUrl);
  } catch {
    return EMPTY_ENRICHMENT;
  }

  if (isSocialOrVideoUrl(sourceUrl)) return EMPTY_ENRICHMENT;

  let html: string | null = null;
  try {
    html = await fetcher(sourceUrl, { jinaApiKey: env?.JINA_API_KEY });
  } catch (err) {
    console.log('[enrich]', { strategy: 'structured-html', url: sourceUrl, outcome: 'error', duration_ms: Date.now() - startedAt, error: String(err) });
    return EMPTY_ENRICHMENT;
  }
  if (!html) {
    console.log('[enrich]', { strategy: 'structured-html', url: sourceUrl, outcome: 'empty', reason: 'no-html', duration_ms: Date.now() - startedAt });
    return EMPTY_ENRICHMENT;
  }

  const parsed = extractRecipeDetailsFromHtml(html, sourceUrl);
  if (!parsed) {
    console.log('[enrich]', { strategy: 'structured-html', url: sourceUrl, outcome: 'empty', reason: 'no-parse', duration_ms: Date.now() - startedAt });
    return EMPTY_ENRICHMENT;
  }

  const isEmpty = parsed.ingredients.length === 0 && parsed.steps.length === 0;
  if (isEmpty) {
    console.log('[enrich]', { strategy: 'structured-html', url: sourceUrl, outcome: 'empty', reason: 'no-content', duration_ms: Date.now() - startedAt });
    return EMPTY_ENRICHMENT;
  }

  console.log('[enrich]', { strategy: 'structured-html', url: sourceUrl, outcome: 'extracted', duration_ms: Date.now() - startedAt });
  const base = parsedToEnrichmentResult(parsed);
  return { ...base, provenance: 'extracted' };
}

// Shared core: a caption string -> Gemini extract -> EnrichmentResult.
async function geminiExtractFromCaption(
  env: Env,
  caption: string,
  deps: { fetchImpl?: typeof fetch; getAccessToken?: (env: Env) => Promise<string>; getServiceAccount?: (env: Env) => Promise<GeminiServiceAccount>; lenient?: boolean } = {}
): Promise<EnrichmentResult> {
  // lenient = the caption was hand-provided (admin paste / on-device import), so
  // accept quantity-less ingredients and ingredient-only (step-less) captions.
  const prompt = deps.lenient ? buildLenientCaptionExtractPrompt(caption) : buildExtractOnlyPrompt(caption);
  const parsed = await callGeminiExtract(env, prompt, {
    fetchImpl: deps.fetchImpl,
    getAccessToken: deps.getAccessToken,
    getServiceAccount: deps.getServiceAccount,
  });
  const base = parsed ? parsedToEnrichmentResult(parsed) : EMPTY_ENRICHMENT;
  const isEmpty = base.ingredients.length === 0 && base.steps.length === 0;
  return { ...base, provenance: isEmpty ? null : 'extracted' };
}

type CaptionExtractDeps = {
  fetchOembedCaption?: typeof fetchOembedCaption;
  fetchImpl?: typeof fetch;
  getAccessToken?: (env: Env) => Promise<string>;
  getServiceAccount?: (env: Env) => Promise<GeminiServiceAccount>;
};

async function captionExtract(
  env: Env,
  sourceUrl: string,
  _title: string,
  deps: CaptionExtractDeps = {}
): Promise<EnrichmentResult> {
  const startedAt = Date.now();
  const captionFetcher = deps.fetchOembedCaption ?? fetchOembedCaption;
  let caption: string | null = null;
  let captionFromCache = false;
  // Set when the caption came from the FB og:url slug fallback — a lossy signal
  // that the strict extractor rejects, so we extract it leniently (mirrors the
  // iOS captionProvided path) and don't cache it.
  let usedSlugFallback = false;

  // Caption cache: the IG fetch is the rate-limited bottleneck and captions are
  // immutable per post, so cache the fetched caption per-URL. Repeat import /
  // edit auto-fill / re-enrich of the same reel then skip the IG hit. Gemini
  // extraction still runs every time (we cache the IG layer, not the extraction
  // result), so re-enrich and edit auto-fill keep re-running fresh.
  const captionCacheKey = `caption:${sourceUrl}`;
  try {
    const cached = await env.AI_PICKS_CACHE?.get(captionCacheKey);
    if (typeof cached === 'string' && cached) {
      caption = cached;
      captionFromCache = true;
    }
  } catch {
    // Best-effort cache read; fall through to a live fetch.
  }

  // A cached TRUNCATED FB caption (trailing "…" — the ~200-char og:description
  // cap, typically written by the device's captionProvided path) must not lock
  // out the live fetch for its 7-day TTL: the Googlebot post recovery can often
  // do better now. Refetch, keep the cached copy only as a fallback, and let
  // the longer recovery overwrite the stale entry below.
  let staleTruncatedCache: string | null = null;
  const isFacebookSource = /facebook\.com|fb\.watch/i.test(sourceUrl);
  if (caption !== null && isFacebookSource && looksTruncatedFacebookCaption(caption)) {
    staleTruncatedCache = caption;
    caption = null;
    captionFromCache = false;
  }

  if (caption === null) {
    try {
      caption = await captionFetcher(sourceUrl, {
        fetchImpl: deps.fetchImpl,
        onSlugFallback: () => { usedSlugFallback = true; },
      });
    } catch (err) {
      console.log('[enrich]', { strategy: 'caption-extract', url: sourceUrl, outcome: 'error', duration_ms: Date.now() - startedAt, error: String(err) });
      caption = null;
    }
    // Refetch lost the dice roll or came back shorter than the stale cache —
    // the truncated caption is still the best signal we have.
    if (staleTruncatedCache && (!caption || caption.length <= staleTruncatedCache.length)) {
      caption = staleTruncatedCache;
      captionFromCache = true;
      usedSlugFallback = false;
    }
  }

  if (!caption || caption.length < 50) {
    console.log('[enrich]', { strategy: 'caption-extract', url: sourceUrl, captionLength: caption?.length ?? 0, outcome: 'empty', duration_ms: Date.now() - startedAt });
    return EMPTY_ENRICHMENT;
  }

  // Cache a usable, freshly-fetched caption (>=50 chars, immutable per post).
  // Skip cache hits (no pointless re-write) and short/empty captions, so a
  // transient IG-stripped response never gets locked in for the full TTL. Also
  // skip the FB slug fallback: caching its string would lose the lossy-signal
  // provenance, so a later re-enrich would read it back as a normal caption and
  // (wrongly) run the strict extractor.
  if (!captionFromCache && !usedSlugFallback) {
    try {
      await env.AI_PICKS_CACHE?.put(captionCacheKey, caption, { expirationTtl: 7 * 24 * 60 * 60 });
    } catch {
      // Best-effort cache write.
    }
  }

  try {
    const result = await geminiExtractFromCaption(env, caption, {
      fetchImpl: deps.fetchImpl,
      getAccessToken: deps.getAccessToken,
      getServiceAccount: deps.getServiceAccount,
      lenient: usedSlugFallback,
    });
    const isEmpty = result.ingredients.length === 0 && result.steps.length === 0;
    console.log('[enrich]', { strategy: 'caption-extract', url: sourceUrl, captionLength: caption.length, outcome: isEmpty ? 'empty' : 'extracted', duration_ms: Date.now() - startedAt });
    return result;
  } catch (err) {
    console.log('[enrich]', { strategy: 'caption-extract', url: sourceUrl, captionLength: caption.length, outcome: 'error', duration_ms: Date.now() - startedAt, error: String(err) });
    return EMPTY_ENRICHMENT;
  }
}

// Transcribe-only vision prompt: extract recipe text PRINTED in the image
// (many FB recipe posts embed the full recipe as text in the picture, and the
// og:image is served anonymously even when the caption is login-walled).
// Same no-invention contract as the caption extractors.
function buildImageTranscribePrompt(): string {
  return `You are reading a photo attached to a social-media recipe post. TRANSCRIBE ONLY the recipe text that is visibly printed in the image itself.

Rules:
- Extract ingredients and steps ONLY from text you can actually read in the image.
- If the image is just a photo of food with no readable recipe text, return empty arrays. DO NOT invent ingredients or steps, and DO NOT infer them from how the dish looks.
- Minor normalization of units and spelling is allowed; keep quantities exactly as printed.
- For isFood: set false ONLY when the image is clearly not about food, cooking, or drink (e.g., a workout plan, hiking trail map, travel photo). A photo of food with no recipe text is still isFood true.

Return JSON matching this schema:
{ "ingredients": [], "steps": [], "mealTypes": [], "durationMinutes": null, "notes": "", "title": "", "isFood": true }`;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000; // avoid call-stack limits on String.fromCharCode
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

type ImageVisionDeps = {
  fetchImpl?: typeof fetch;
  getAccessToken?: (env: Env) => Promise<string>;
  getServiceAccount?: (env: Env) => Promise<GeminiServiceAccount>;
};

// Tier-2 Facebook fallback: FB hard-caps every anonymous text surface for
// POSTS (group/story/photo) at ~200 chars, but og:image is always served —
// and recipe posts frequently print the ENTIRE recipe inside the image.
// Fetch the page's og:image and have Gemini transcribe only the visible text.
// Runs only when the caption strategies recovered nothing (see the FB branch
// of runEnrichmentChain).
async function facebookImageVision(
  env: Env,
  sourceUrl: string,
  _title: string,
  deps: ImageVisionDeps = {}
): Promise<EnrichmentResult> {
  const startedAt = Date.now();
  // Capped default for the same subrequest-budget reason as fetchOembedCaption.
  const fetchImpl = deps.fetchImpl ?? fetchFollowCapped;

  let host: string;
  try {
    host = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    return EMPTY_ENRICHMENT;
  }
  const isFacebook = host.includes('facebook.com') || host === 'fb.watch' || host.endsWith('.fb.watch');
  if (!isFacebook) return EMPTY_ENRICHMENT;

  try {
    // Page fetch: same target normalization + iPhone UA as fetchOembedCaption.
    // Post permalinks normalize to the /posts/ form — the m.facebook story.php
    // stub carries no og:image while the canonical form's stub does.
    const targetUrl = normalizeFacebookVideoUrl(sourceUrl)
      ?? normalizeFacebookPostUrl(sourceUrl)
      ?? sourceUrl;
    const pageResponse = await fetchImpl(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
      },
    });
    if (!pageResponse.ok) return EMPTY_ENRICHMENT;
    const html = await pageResponse.text();

    // fbcdn URLs come entity-encoded (&amp; in signed query params) — decode or
    // the CDN rejects the signature.
    const rawImageUrl = extractOgImageUrlFromHtml(html, targetUrl);
    if (!rawImageUrl) {
      console.log('[enrich]', { strategy: 'image-vision', url: sourceUrl, outcome: 'empty', reason: 'no-og-image', duration_ms: Date.now() - startedAt });
      return EMPTY_ENRICHMENT;
    }
    const imageUrl = decodeHtmlEntities(rawImageUrl);

    const imageResponse = await fetchImpl(imageUrl, {
      headers: { 'Accept': 'image/*' },
    });
    if (!imageResponse.ok) return EMPTY_ENRICHMENT;
    const contentType = (imageResponse.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/')) {
      console.log('[enrich]', { strategy: 'image-vision', url: sourceUrl, outcome: 'empty', reason: 'not-an-image', contentType, duration_ms: Date.now() - startedAt });
      return EMPTY_ENRICHMENT;
    }
    const buf = await imageResponse.arrayBuffer();
    const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
    if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) {
      console.log('[enrich]', { strategy: 'image-vision', url: sourceUrl, outcome: 'empty', reason: 'image-size', bytes: buf.byteLength, duration_ms: Date.now() - startedAt });
      return EMPTY_ENRICHMENT;
    }

    const parsed = await callGeminiExtract(env, buildImageTranscribePrompt(), {
      fetchImpl: deps.fetchImpl,
      getAccessToken: deps.getAccessToken,
      getServiceAccount: deps.getServiceAccount,
      imageInline: { mimeType: contentType.split(';')[0], data: arrayBufferToBase64(buf) },
    });
    const base = parsed ? parsedToEnrichmentResult(parsed) : EMPTY_ENRICHMENT;
    const isEmpty = base.ingredients.length === 0 && base.steps.length === 0;
    console.log('[enrich]', { strategy: 'image-vision', url: sourceUrl, imageBytes: buf.byteLength, outcome: isEmpty ? 'empty' : 'extracted', duration_ms: Date.now() - startedAt });
    return { ...base, provenance: isEmpty ? null : 'extracted' };
  } catch (err) {
    console.log('[enrich]', { strategy: 'image-vision', url: sourceUrl, outcome: 'error', duration_ms: Date.now() - startedAt, error: String(err) });
    return EMPTY_ENRICHMENT;
  }
}

const YOUTUBE_HOSTS = new Set(['www.youtube.com', 'youtube.com', 'youtu.be', 'm.youtube.com']);

function buildVideoExtractOnlyPrompt(): string {
  return `You are watching a cooking video. Extract the ingredients the chef shows or says, and the steps they follow.

Rules:
- Extract only what is demonstrated or spoken in the video.
- Preserve the chef's voice and phrasing for step descriptions.
- Minor normalization of units and spelling is allowed.
- If the video has no explicit ingredient list or steps (e.g., it is not a cooking video, or no recipe is demonstrated), return empty arrays. DO NOT invent ingredients.
- For isFood: set false ONLY when the video is clearly not about food, cooking, or drink (e.g., workouts, hiking, travel, fashion). Food-adjacent or ambiguous content stays true.

Return JSON matching this schema:
{ "ingredients": [], "steps": [], "mealTypes": [], "durationMinutes": null, "notes": "", "title": "", "isFood": true }`;
}

type YoutubeVideoDeps = {
  fetchImpl?: typeof fetch;
  getAccessToken?: (env: Env) => Promise<string>;
  getServiceAccount?: (env: Env) => Promise<GeminiServiceAccount>;
  timeoutMs?: number;
};

async function youtubeVideo(
  env: Env,
  sourceUrl: string,
  _title: string,
  deps: YoutubeVideoDeps = {}
): Promise<EnrichmentResult> {
  const startedAt = Date.now();
  const timeoutMs = deps.timeoutMs ?? 30_000;
  let host: string;
  try {
    host = new URL(sourceUrl).hostname;
  } catch {
    return EMPTY_ENRICHMENT;
  }
  if (!YOUTUBE_HOSTS.has(host)) {
    return EMPTY_ENRICHMENT;
  }

  // Race the Gemini call against a timeout so a stalled video call doesn't
  // block the orchestrator from falling through to text-inference.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });

  try {
    const raced = await Promise.race([
      callGemini(env, buildVideoExtractOnlyPrompt(), {
        fetchImpl: deps.fetchImpl,
        getAccessToken: deps.getAccessToken,
        getServiceAccount: deps.getServiceAccount,
        videoUrl: sourceUrl,
      }),
      timeoutPromise,
    ]);

    if (raced === 'timeout') {
      console.log('[enrich]', { strategy: 'youtube-video', url: sourceUrl, outcome: 'timeout', duration_ms: Date.now() - startedAt });
      return EMPTY_ENRICHMENT;
    }

    const parsed = parseGeminiRecipeJson(raced);
    const base = parsed ? parsedToEnrichmentResult(parsed) : EMPTY_ENRICHMENT;
    const isEmpty = base.ingredients.length === 0 && base.steps.length === 0;
    const result: EnrichmentResult = { ...base, provenance: isEmpty ? null : 'extracted' };
    console.log('[enrich]', { strategy: 'youtube-video', url: sourceUrl, outcome: isEmpty ? 'empty' : 'extracted', duration_ms: Date.now() - startedAt });
    return result;
  } catch (err) {
    console.log('[enrich]', { strategy: 'youtube-video', url: sourceUrl, outcome: 'error', duration_ms: Date.now() - startedAt, error: String(err) });
    return EMPTY_ENRICHMENT;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type TextInferenceDeps = {
  fetchRawRecipeText?: typeof fetchRawRecipeText;
  fetchImpl?: typeof fetch;
  getAccessToken?: (env: Env) => Promise<string>;
  getServiceAccount?: (env: Env) => Promise<GeminiServiceAccount>;
};

// Minimum rawText length that's considered substantive enough to run Gemini on.
// Typical r.jina.ai rate-limit error pages are ~300 bytes; real recipe pages
// are well above 500. Below this threshold we'd either waste a Gemini call on
// an error page or let pass-2 hallucinate from sparse text.
const MIN_RAW_TEXT_LENGTH = 500;

async function textInference(
  env: Env,
  sourceUrl: string,
  title: string,
  deps: TextInferenceDeps = {}
): Promise<EnrichmentResult> {
  const startedAt = Date.now();
  const fetcher = deps.fetchRawRecipeText ?? fetchRawRecipeText;
  let rawText: string | null = null;
  try {
    rawText = await fetcher(sourceUrl, { jinaApiKey: env.JINA_API_KEY });
  } catch (err) {
    console.log('[enrich]', { strategy: 'text-inference', url: sourceUrl, outcome: 'error', duration_ms: Date.now() - startedAt, error: String(err) });
    return EMPTY_ENRICHMENT;
  }

  // Hallucination gate: textInference makes any Gemini call only when the
  // source text is substantive. Title-only fallback has been removed — if
  // rawText is null we treat it as "nothing to work with" and return empty.
  if (!rawText) {
    console.log('[enrich]', { strategy: 'text-inference', url: sourceUrl, rawTextLength: 0, outcome: 'empty', reason: 'no-raw-text', duration_ms: Date.now() - startedAt });
    return EMPTY_ENRICHMENT;
  }
  if (rawText.length < MIN_RAW_TEXT_LENGTH) {
    console.log('[enrich]', { strategy: 'text-inference', url: sourceUrl, rawTextLength: rawText.length, outcome: 'empty', reason: 'too-short', duration_ms: Date.now() - startedAt });
    return EMPTY_ENRICHMENT;
  }
  // Only reachable for rawText >= MIN_RAW_TEXT_LENGTH. The length gate above
  // already handles the short error-page case (e.g. a ~300-byte Jina 429 body).
  // This branch catches long, well-formed error pages (e.g. a 600+ byte blog
  // 502 page) whose structure would otherwise pass the length gate.
  if (/HTTP ERROR \d{3}|Too Many Requests|Target URL returned error/i.test(rawText)) {
    console.log('[enrich]', { strategy: 'text-inference', url: sourceUrl, rawTextLength: rawText.length, outcome: 'empty', reason: 'fetch-error', duration_ms: Date.now() - startedAt });
    return EMPTY_ENRICHMENT;
  }

  try {
    // Strict extract-only — verbatim extraction if the text contains a
    // recipe. The prior pass-2 inference-mode call (buildGeminiPrompt) was
    // removed: when the source text doesn't contain a structured recipe,
    // returning honest-empty + a clean title is safer than fabricating
    // ingredients (allergy / dietary-restriction stakes). Title-only
    // promotion happens in the orchestrator.
    const extractParsed = await callGeminiExtract(env, buildExtractOnlyPrompt(rawText), {
      fetchImpl: deps.fetchImpl,
      getAccessToken: deps.getAccessToken,
      getServiceAccount: deps.getServiceAccount,
    });
    const extractBase = extractParsed ? parsedToEnrichmentResult(extractParsed) : EMPTY_ENRICHMENT;
    const extractIsEmpty = extractBase.ingredients.length === 0 && extractBase.steps.length === 0;
    console.log('[enrich]', { strategy: 'text-inference', url: sourceUrl, rawTextLength: rawText.length, pass: 'extract', outcome: extractIsEmpty ? 'empty' : 'extracted', duration_ms: Date.now() - startedAt });
    return extractIsEmpty
      ? extractBase
      : { ...extractBase, provenance: 'extracted' };
  } catch (err) {
    console.log('[enrich]', { strategy: 'text-inference', url: sourceUrl, rawTextLength: rawText.length, outcome: 'error', duration_ms: Date.now() - startedAt, error: String(err) });
    return EMPTY_ENRICHMENT;
  }
}

type ChainStrategies = {
  structuredHtml: (env: Env, url: string, title: string) => Promise<EnrichmentResult>;
  captionExtract: (env: Env, url: string, title: string) => Promise<EnrichmentResult>;
  youtubeVideo: (env: Env, url: string, title: string) => Promise<EnrichmentResult>;
  textInference: (env: Env, url: string, title: string) => Promise<EnrichmentResult>;
  captionProvided?: (env: Env, caption: string, title: string) => Promise<EnrichmentResult>;
  // FB-only Tier 2: transcribe recipe text printed in the post's og:image.
  imageVision?: (env: Env, url: string, title: string) => Promise<EnrichmentResult>;
};

async function runEnrichmentChain(
  env: Env,
  resolvedUrl: string,
  title: string,
  strategies: ChainStrategies,
  providedCaption?: string
): Promise<{ result: EnrichmentResult; winningStrategy: 'structured-html' | 'caption-extract' | 'youtube-video' | 'text-inference' | 'caption-provided' | 'image-vision' | null }> {
  const hasIngredientsOrSteps = (r: EnrichmentResult) => r.ingredients.length > 0 || r.steps.length > 0;

  // A caller-supplied caption (the iOS Share Extension's on-device residential
  // fetch, or an admin paste via the re-enrich endpoint) is the highest-signal
  // input we have, so try it FIRST for ANY source. Instagram and Facebook both
  // frequently serve a stripped, caption-less page to the worker's datacenter
  // IPs (login wall / rate limit), so when the caller hands us the real caption
  // we extract from it directly instead of re-fetching a page with nothing on it.
  const isFacebookUrl = /facebook\.com|fb\.watch/i.test(resolvedUrl);
  // A partial FB result carried into the FB sub-chain below instead of ending
  // the chain: FB truncates og:description at ~200 chars (trailing "…"), so a
  // device-supplied caption often extracts a few LEADING ingredients — real,
  // but incomplete. captionExtract (full og:title recovery) and imageVision
  // must still get a turn, and the richest result wins.
  let fbPartial: { result: EnrichmentResult; winner: 'caption-provided' | 'caption-extract' } | null = null;
  const contentScore = (r: EnrichmentResult) => r.ingredients.length + r.steps.length;

  const cap = (providedCaption ?? '').trim();
  if (cap && strategies.captionProvided) {
    // Persist the caption per-URL (same cache the IG/TikTok captionExtract
    // strategy uses) so a later background heal (enrichAfterSave) or re-enrich
    // can recover it. For login-walled sources this caller-supplied caption is
    // the only copy. Best-effort; cached BEFORE extraction so a Gemini
    // timeout/failure still leaves the caption recoverable.
    if (cap.length >= 50) {
      try {
        await env.AI_PICKS_CACHE?.put(`caption:${resolvedUrl}`, cap, { expirationTtl: 7 * 24 * 60 * 60 });
      } catch { /* best-effort cache write */ }
    }
    // Errors fall through to the rest of the chain like every other strategy
    // (the others catch internally); an uncaught throw here would turn a Gemini
    // outage into a 500 on re-enrich instead of a title-only degrade.
    let r: EnrichmentResult;
    try {
      r = await strategies.captionProvided(env, cap, title);
    } catch (err) {
      console.log('[enrich]', { strategy: 'caption-provided', url: resolvedUrl, captionLength: cap.length, outcome: 'error', error: String(err) });
      r = EMPTY_ENRICHMENT;
    }
    if (hasIngredientsOrSteps(r)) {
      const truncatedFbCaption = isFacebookUrl && looksTruncatedFacebookCaption(cap);
      if (!truncatedFbCaption) {
        return { result: r, winningStrategy: 'caption-provided' };
      }
      fbPartial = { result: r, winner: 'caption-provided' };
    }
  }

  // Facebook sub-chain. captionExtract now recovers the full reel recipe
  // server-side (og:title read + /reel/<id>/ normalization + og:url-slug
  // lenient fallback), so it MUST run — the old unconditional title-only
  // short-circuit predates that fix. When the caption path still comes back
  // empty (posts: FB hard-caps every anonymous text surface at ~200 chars),
  // Tier 2 transcribes recipe text printed in the post's og:image, which IS
  // served anonymously. textInference stays skipped for FB: it would only see
  // the truncated og:description preview and fabricate content from it.
  if (isFacebookUrl) {
    // Best candidate so far: a truncated device-caption partial (carried from
    // above), upgraded by captionExtract's server-side recovery (og:title full
    // recipe / og:url slug) when that is strictly richer.
    let best = fbPartial;
    const fbCaptionResult = await strategies.captionExtract(env, resolvedUrl, title);
    if (hasIngredientsOrSteps(fbCaptionResult)
        && (!best || contentScore(fbCaptionResult) > contentScore(best.result))) {
      best = { result: fbCaptionResult, winner: 'caption-extract' };
    }
    // Tier 2: recipe text printed in the post image. Runs when nothing was
    // recovered OR the candidate looks incomplete (no steps — truncated
    // captions cut before the method). A complete caption recovery (steps
    // present) skips the extra Gemini vision call.
    if (strategies.imageVision && (!best || best.result.steps.length === 0)) {
      const visionResult = await strategies.imageVision(env, resolvedUrl, title);
      if (hasIngredientsOrSteps(visionResult)
          && (!best || contentScore(visionResult) > contentScore(best.result))) {
        best = { result: visionResult, winner: 'image-vision' };
      }
    }
    if (best) {
      return { result: best.result, winningStrategy: best.winner };
    }
    // textInference stays skipped for FB: it would only see the truncated
    // og:description preview and fabricate content from it.
    const fbTitle = fbCaptionResult.title || title;
    return {
      result: { ...EMPTY_ENRICHMENT, title: fbTitle, provenance: fbTitle ? 'title-only' : null },
      winningStrategy: null,
    };
  }

  // Track the best dish title we get from any strategy, in case all of them
  // come back without ingredients/steps. If the caption is unstructured (no
  // explicit Ingredients / Method headers) Gemini can still pull a dish name
  // out of the prose — keeping that title with provenance:'title-only' is
  // strictly safer than the prior behavior of falling through to inference
  // mode and fabricating ingredients.
  let firstNonEmptyTitle = '';

  const structuredResult = await strategies.structuredHtml(env, resolvedUrl, title);
  if (hasIngredientsOrSteps(structuredResult)) return { result: structuredResult, winningStrategy: 'structured-html' };
  if (!firstNonEmptyTitle && structuredResult.title) firstNonEmptyTitle = structuredResult.title;

  const captionResult = await strategies.captionExtract(env, resolvedUrl, title);
  if (hasIngredientsOrSteps(captionResult)) return { result: captionResult, winningStrategy: 'caption-extract' };
  if (!firstNonEmptyTitle && captionResult.title) firstNonEmptyTitle = captionResult.title;

  const videoResult = await strategies.youtubeVideo(env, resolvedUrl, title);
  if (hasIngredientsOrSteps(videoResult)) return { result: videoResult, winningStrategy: 'youtube-video' };
  if (!firstNonEmptyTitle && videoResult.title) firstNonEmptyTitle = videoResult.title;

  const textResult = await strategies.textInference(env, resolvedUrl, title);
  if (hasIngredientsOrSteps(textResult)) return { result: textResult, winningStrategy: 'text-inference' };
  if (!firstNonEmptyTitle && textResult.title) firstNonEmptyTitle = textResult.title;

  if (firstNonEmptyTitle) {
    return {
      result: { ...EMPTY_ENRICHMENT, title: firstNonEmptyTitle, provenance: 'title-only' },
      winningStrategy: null,
    };
  }
  return { result: EMPTY_ENRICHMENT, winningStrategy: null };
}

// Last-resort food check for the case the enrichment chain can't help with:
// every strategy came back empty (Instagram's login wall is the common cause),
// so Gemini never saw content and returned no isFood verdict. The title is the
// one signal we always have — it comes from og:title at save time, and for
// non-recipe saves it is usually plainly non-food ("Not legal advice, and just
// for fun...").
//
// Fails OPEN in every uncertain case (null = "no verdict" = still shown): no
// Gemini configured, a placeholder title carrying no signal, a malformed
// response, or an outage. Hiding a real recipe is far worse than showing a
// stray non-recipe, so only an explicit false from Gemini suppresses a row.
async function judgeTitleIsFood(
  env: Env,
  title: string,
  deps: CallGeminiDeps = {}
): Promise<boolean | null> {
  if (!env.GEMINI_API_KEY && !env.GEMINI_SERVICE_ACCOUNT_B64) return null;

  const t = String(title ?? '').trim();
  // Placeholder titles ("Instagram", "Facebook Reel", a bare host) describe the
  // platform, not the content — judging them would be judging noise. Note this
  // deliberately does NOT use looksLikeBrokenTitle, which also flags any title
  // over 80 chars: long caption-style titles are the highest-signal ones here.
  if (!t) return null;
  if (isGenericFacebookTitle(t)) return null;
  if (/^(www\.)?(instagram|tiktok|youtube|facebook)(\.com)?$/i.test(t)) return null;
  if (/^https?:\/\//i.test(t)) return null;

  const prompt = `Does this saved link's title describe food, cooking, a recipe, or a drink?

Title: ${t}

Answer with JSON only: { "isFood": true } or { "isFood": false }.
Set false ONLY when the title clearly describes something other than food or cooking (a workout, a hiking trail, legal or financial talk, fashion, travel, family/relationship commentary). If the title is ambiguous, generic, truncated, or you are unsure, answer true.`;

  try {
    const raw = await callGemini(env, prompt, deps);
    const parsed = JSON.parse(raw);
    return typeof parsed?.isFood === 'boolean' ? parsed.isFood : null;
  } catch (err) {
    console.log('[isFood-title] judge failed', { title: t.slice(0, 60), error: String(err) });
    return null;
  }
}

export async function enrichAfterSave(
  env: Env,
  userId: string,
  recipeId: string,
  sourceUrl: string,
  title: string,
  deps: {
    runEnrichmentChain?: typeof runEnrichmentChain;
    judgeTitleIsFood?: typeof judgeTitleIsFood;
  } = {}
): Promise<void> {
  if (!sourceUrl || (!env.GEMINI_API_KEY && !env.GEMINI_SERVICE_ACCOUNT_B64)) return;

  const resolvedUrl = await resolveSourceUrl(sourceUrl);
  const startedAt = Date.now();

  // Facebook is login-walled from the worker, so the refetch strategies below
  // can't recover its content. Fall back to the caption cached during the
  // (possibly-timed-out) synchronous /recipes/enrich so a bare FB import heals
  // itself. Best-effort; ignored for non-FB URLs (only the FB branch of the
  // chain consumes providedCaption).
  let cachedCaption: string | undefined;
  try {
    const c = await env.AI_PICKS_CACHE?.get(`caption:${resolvedUrl}`);
    if (typeof c === 'string' && c) cachedCaption = c;
  } catch { /* best-effort cache read */ }

  const runChain = deps.runEnrichmentChain ?? runEnrichmentChain;
  const { result, winningStrategy } = await runChain(env, resolvedUrl, title, {
    structuredHtml,
    captionExtract,
    youtubeVideo,
    textInference,
    captionProvided: (e, cap) => geminiExtractFromCaption(e, cap, { lenient: true }),
    imageVision: facebookImageVision,
  }, cachedCaption);
  ensureEstimatedDuration(result);

  console.log('[enrichAfterSave]', {
    recipeId,
    url: resolvedUrl,
    winningStrategy: winningStrategy ?? 'none',
    provenance: result.provenance ?? null,
    duration_ms: Date.now() - startedAt,
    ingredients_count: result.ingredients.length,
    steps_count: result.steps.length,
  });

  // Three terminal states:
  //   - ingredients + steps populated → full update (provenance: 'extracted')
  //   - empty arrays but the chain produced a usable title (orchestrator
  //     marked it 'title-only') → bookkeeping-only update, sets provenance
  //     so the UI hides Auto-fill and shows the manual-entry hint.
  //   - chain returned fully empty (no title from any strategy, no
  //     content) → ALSO bookkeeping-only with provenance 'title-only'.
  //     The recipe still has its og:title from the original save; the
  //     flag tells the UI "we tried to enrich, came up empty, don't
  //     bother re-running." Without this, every empty IG-stripped reel
  //     would keep provenance:null and the UI would surface Auto-fill +
  //     the misleading "rate-limited, try again" snackbar indefinitely.
  const hasContent = result.ingredients.length > 0 || result.steps.length > 0;
  const now = new Date().toISOString();
  // COALESCE keeps the stored verdict when the chain produced none (null) —
  // e.g. a caption-less reel where Gemini never saw content.
  let resolvedIsFood = result.isFood ?? null;

  // Title fallback. When every strategy came back empty, Gemini was never
  // handed any content and so returned no verdict — the case that let a
  // non-recipe Instagram reel onto the discover shelf (is_food null = shown).
  // The title is all we have left, so judge that. Only runs on the empty
  // path, so it costs nothing on successful imports.
  if (!hasContent && resolvedIsFood == null) {
    const judge = deps.judgeTitleIsFood ?? judgeTitleIsFood;
    resolvedIsFood = await judge(env, title);
  }

  const isFoodBind = resolvedIsFood == null ? null : (resolvedIsFood ? 1 : 0);

  if (!hasContent) {
    // Bookkeeping-only update: stamp provenance to 'title-only' and let
    // the UI key off it. We don't touch ingredients / steps / meal_types
    // / cuisines / duration_minutes / notes — preserving any user-set
    // values from the initial save.
    await env.DB.prepare(
      `UPDATE recipes SET provenance = ?, is_food = COALESCE(?, is_food), updated_at = ? WHERE id = ?`
    ).bind('title-only', isFoodBind, now, recipeId).run();
    // Bump collection version so syncRecipesFromApi's lightweight check
    // refetches and the UI picks up the title-only flag (otherwise the
    // frontend stays on the pre-enrich snapshot indefinitely).
    await updateCollectionMeta(env, userId, { countDelta: 0 });
    return;
  }

  // Full extraction result. image_url is intentionally NOT updated here —
  // /recipes/parse sets it during the initial save and Gemini's inferred
  // image is often worse than the og:image. title is normally preserved (the
  // user may have edited it before save), but a BROKEN title (generic FB
  // placeholder or a raw caption dumped into the field) is replaced with the
  // extracted dish name now that we have one.
  const healedTitle = looksLikeBrokenTitle(title) && result.title ? result.title : title;
  await env.DB.prepare(
    `UPDATE recipes
     SET title = ?, ingredients = ?, steps = ?, meal_types = ?, cuisines = ?, duration_minutes = ?, notes = ?, provenance = ?, is_food = COALESCE(?, is_food), updated_at = ?
     WHERE id = ?`
  ).bind(
    healedTitle,
    JSON.stringify(result.ingredients),
    JSON.stringify(result.steps),
    JSON.stringify(result.mealTypes),
    JSON.stringify(result.cuisines || []),
    result.durationMinutes,
    result.notes || '',
    result.provenance ?? null,
    isFoodBind,
    now,
    recipeId
  ).run();
  // Bump collection version so the frontend's lightweight version check
  // refetches /recipes and picks up the new ingredients/steps/provenance.
  // Without this bump, syncRecipesFromApi only refetches when count or
  // version changes — neither of which fires for a row UPDATE — so a
  // user who opened the app between the empty save and enrichAfterSave
  // completing keeps seeing the empty pre-enrich snapshot.
  await updateCollectionMeta(env, userId, { countDelta: 0 });
}

async function fetchRawRecipeText(
  sourceUrl: string | undefined,
  opts: { jinaApiKey?: string } = {}
) {
  if (!sourceUrl) {
    return null;
  }

  // Google Docs: the r.jina.ai path below returns the editor chrome ("Tab",
  // "Request edit access", avatar) with a 200 — not the doc body — so it would
  // win the response.ok check and starve Gemini of real text. A link-shared
  // doc's plain-text export endpoint returns the full recipe (title,
  // ingredients, instructions) instead. Scoped to docs.google.com and run
  // before the generic path, so every other host falls straight through to the
  // existing r.jina.ai + oEmbed flow unchanged.
  try {
    const docUrl = new URL(sourceUrl);
    if (docUrl.hostname === 'docs.google.com' || docUrl.hostname.endsWith('.docs.google.com')) {
      const match = docUrl.pathname.match(/\/document\/d\/([^/]+)/);
      if (match) {
        const exportUrl = `https://docs.google.com/document/d/${match[1]}/export?format=txt`;
        const exportResponse = await fetch(exportUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)' },
        });
        // Only trust a plain-text body. A private/unshared doc redirects to a
        // Google sign-in HTML page (also 200) that must never reach Gemini.
        const contentType = exportResponse.headers.get('content-type') || '';
        if (exportResponse.ok && contentType.includes('text/plain')) {
          const text = (await exportResponse.text()).trim();
          if (text) return text;
        }
      }
    }
  } catch {
    // Fall through to the generic r.jina.ai path below.
  }

  const proxied = `https://r.jina.ai/${sourceUrl}`;
  const jinaHeaders: Record<string, string> = { 'User-Agent': 'RecipeWorker/1.0' };
  if (opts.jinaApiKey) jinaHeaders.Authorization = `Bearer ${opts.jinaApiKey}`;
  const response = await fetch(proxied, { headers: jinaHeaders });
  if (response.ok) {
    return response.text();
  }

  // Fallback for social platforms: use oEmbed caption which often contains the full recipe
  try {
    const parsedUrl = new URL(sourceUrl);

    if (parsedUrl.hostname.includes('tiktok.com')) {
      const ttItem = await fetchTikTokItem(sourceUrl);
      if (ttItem?.caption) return `Recipe by ${ttItem.author || 'TikTok creator'}:\n\n${ttItem.caption}`;
      const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(sourceUrl)}`;
      const oembedResponse = await fetch(oembedUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)', 'Accept': 'application/json' }
      });
      if (oembedResponse.ok) {
        const payload = await oembedResponse.json() as { title?: string; author_name?: string };
        const caption = (payload.title || '').trim();
        if (caption) return `Recipe by ${payload.author_name || 'TikTok creator'}:\n\n${caption}`;
      }
    }

    if (parsedUrl.hostname.includes('instagram.com')) {
      const normalized = sourceUrl.split('?')[0].replace(/\/?$/, '/');
      const oembedUrl = `https://www.instagram.com/oembed/?omitscript=true&url=${encodeURIComponent(normalized)}`;
      const oembedResponse = await fetch(oembedUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)', 'Accept': 'application/json' }
      });
      if (oembedResponse.ok) {
        const payload = await oembedResponse.json() as { title?: string; author_name?: string };
        const caption = (payload.title || '').trim();
        if (caption) return `Recipe by ${payload.author_name || 'Instagram creator'}:\n\n${caption}`;
      }
    }

    if (parsedUrl.hostname.includes('youtube.com') || parsedUrl.hostname.includes('youtu.be')) {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(sourceUrl)}&format=json`;
      const oembedResponse = await fetch(oembedUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)', 'Accept': 'application/json' }
      });
      if (oembedResponse.ok) {
        const payload = await oembedResponse.json() as { title?: string; author_name?: string };
        const title = (payload.title || '').trim();
        if (title) return `Recipe video by ${payload.author_name || 'YouTube creator'}: ${title}`;
      }
    }
  } catch {
    // Fall through to null
  }

  return null;
}

async function fetchOgImage(sourceUrl: string | undefined): Promise<string | null> {
  if (!sourceUrl) {
    return null;
  }

  // Try Instagram oEmbed API for Instagram URLs
  try {
    const parsedUrl = new URL(sourceUrl);
    if (parsedUrl.hostname.includes('instagram.com')) {
      const normalized = sourceUrl.split('?')[0].replace(/\/?$/, '/');
      const oembedUrl = `https://www.instagram.com/oembed/?omitscript=true&url=${encodeURIComponent(normalized)}`;

      const oembedResponse = await fetch(oembedUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)',
          'Accept': 'application/json'
        }
      });

      if (oembedResponse.ok) {
        const payload = await oembedResponse.json() as { thumbnail_url?: string };
        const thumbnail = (payload.thumbnail_url || '').trim();
        if (thumbnail) {
          // Download and convert to base64
          try {
            const imgResponse = await fetch(thumbnail, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)',
                'Referer': 'https://www.instagram.com/'
              }
            });
            if (imgResponse.ok) {
              const contentType = imgResponse.headers.get('content-type') || 'image/jpeg';
              const buffer = await imgResponse.arrayBuffer();
              const base64 = btoa(String.fromCharCode(...new Uint8Array(buffer)));
              return `data:${contentType};base64,${base64}`;
            }
          } catch (imgError) {
            console.warn('Failed to download Instagram thumbnail, returning URL:', imgError);
          }
          // Return the raw oEmbed thumbnail URL rather than falling through
          // to the HTML og:image path. Instagram returns a login wall to
          // worker IPs, so the HTML path adds 5–15s of latency for ~zero
          // benefit, blowing past the iOS share extension's enrich timeout
          // and causing the create call to land with enriched=nil
          // (recipe saves but has no ingredients/steps). The save-time
          // re-host in handleCreateRecipe / handleUpdateRecipe will pull
          // this URL onto Supabase before it lands in image_url.
          return thumbnail;
        }
      }
    }
  } catch (urlError) {
    // Not a valid URL or Instagram fetch failed, continue with regular og:image fetch
  }

  // TikTok cover: from the video page's embedded item JSON, with oEmbed as a
  // backup (oEmbed stopped returning thumbnail_url in late 2026).
  try {
    const parsedUrl = new URL(sourceUrl);
    if (parsedUrl.hostname.includes('tiktok.com')) {
      let thumbnail = (await fetchTikTokItem(sourceUrl))?.coverUrl || '';

      if (!thumbnail) {
        const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(sourceUrl)}`;
        const oembedResponse = await fetch(oembedUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)',
            'Accept': 'application/json'
          }
        });
        if (oembedResponse.ok) {
          const payload = await oembedResponse.json() as { thumbnail_url?: string };
          thumbnail = (payload.thumbnail_url || '').trim();
        }
      }

      if (thumbnail) {
        try {
          const imgResponse = await fetch(thumbnail, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)',
              'Referer': 'https://www.tiktok.com/'
            }
          });
          if (imgResponse.ok) {
            const contentType = imgResponse.headers.get('content-type') || 'image/jpeg';
            const buffer = await imgResponse.arrayBuffer();
            const bytes = new Uint8Array(buffer);
            // Chunked conversion: the old per-byte string concat cost tens of
            // ms of CPU on a 100-200KB cover (free plan budget is 10ms).
            let binary = '';
            const CHUNK = 0x8000;
            for (let i = 0; i < bytes.length; i += CHUNK) {
              binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
            }
            const base64 = btoa(binary);
            return `data:${contentType};base64,${base64}`;
          }
        } catch (imgError) {
          console.warn('Failed to download TikTok thumbnail, returning URL:', imgError);
        }
        // Same rationale as the Instagram branch above: return the raw
        // thumbnail URL to keep enrichment fast; save-time re-host
        // handles upgrading it to Supabase.
        return thumbnail;
      }
    }
  } catch (urlError) {
    // Not a valid URL or TikTok fetch failed, continue with regular og:image fetch
  }

  try {
    // Capped manual redirects — same subrequest-budget guard as fetchOembedCaption.
    const response = await fetchFollowCapped(sourceUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)',
        'Accept': 'text/html'
      }
    });
    if (!response.ok) {
      return null;
    }
    const html = await response.text();

    // Extract og:image from HTML
    let imageUrl: string | null = null;
    const ogImageMatch = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
                         html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
    if (ogImageMatch && ogImageMatch[1]) {
      imageUrl = ogImageMatch[1];
    }

    // Fallback to twitter:image
    if (!imageUrl) {
      const twitterImageMatch = html.match(/<meta[^>]*name=["']twitter:image["'][^>]*content=["']([^"']+)["']/i) ||
                                html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']twitter:image["']/i);
      if (twitterImageMatch && twitterImageMatch[1]) {
        imageUrl = twitterImageMatch[1];
      }
    }

    if (!imageUrl || isPlaceholderSocialImage(imageUrl)) {
      return null;
    }

    // Decode HTML entities in URL
    imageUrl = imageUrl.replace(/&amp;/g, '&');

    // Download the image and convert to base64 to avoid token expiration issues
    try {
      const imgResponse = await fetch(imageUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; RecipeBot/1.0)'
        }
      });
      if (imgResponse.ok) {
        const contentType = imgResponse.headers.get('content-type') || 'image/jpeg';
        const buffer = await imgResponse.arrayBuffer();
        const base64 = btoa(String.fromCharCode(...new Uint8Array(buffer)));
        return `data:${contentType};base64,${base64}`;
      }
    } catch (imgError) {
      console.warn('Failed to download og:image, returning URL:', imgError);
    }

    // Fallback to returning the URL if download fails
    return imageUrl;
  } catch (error) {
    console.warn('Failed to fetch og:image:', error);
    return null;
  }
}

function truncateForPrompt(value: string, limit = MAX_EXISTING_CONTEXT_CHARS) {
  if (value.length <= limit) {
    return value;
  }
  return `${value.slice(0, limit)}...`;
}

function buildGeminiPrompt(recipe: Recipe, rawText: string) {
  const truncated = rawText.slice(0, 8000);
  const existingInfo = [
    recipe.title ? `Title: ${recipe.title}` : '',
    recipe.sourceUrl ? `Source URL: ${recipe.sourceUrl}` : '',
    recipe.imageUrl ? `Image URL: ${recipe.imageUrl}` : '',
    recipe.mealTypes.length ? `Meal types: ${recipe.mealTypes.join(', ')}` : '',
    recipe.cuisines.length ? `Cuisines: ${recipe.cuisines.join(', ')}` : '',
    recipe.ingredients.length ? `Existing ingredients: ${recipe.ingredients.join('; ')}` : '',
    recipe.steps.length ? `Existing steps: ${recipe.steps.join(' | ')}` : '',
    typeof recipe.durationMinutes === 'number' && Number.isFinite(recipe.durationMinutes)
      ? `Duration minutes: ${recipe.durationMinutes}`
      : '',
    recipe.notes ? `Notes/comments:\n${truncateForPrompt(recipe.notes)}` : ''
  ]
    .filter(Boolean)
    .join('\n');
  return `You are a culinary expert and recipe parser. Convert the recipe description into structured JSON strictly following this schema:
{
  "title": "string",
  "sourceUrl": "string",
  "imageUrl": "string",
  "mealTypes": ["breakfast","lunch","dinner","dessert","appetizer","snack"],
  "cuisines": ["african","american","british","chinese","filipino","french","indian","indonesian","italian","japanese","korean","mediterranean","mexican","middle-eastern","nordic","thai","vietnamese"],
  "ingredients": ["string"],
  "steps": ["string"],
  "durationMinutes": number | null,
  "notes": "string"
}

Rules:
- Use the recipe title and any available context to identify the dish.
- For ingredients: If the text contains explicit ingredients, use them. Otherwise, use your culinary knowledge to provide the typical/standard ingredients for this dish based on its name and any hints in the text (like comments mentioning "balsamic cream").
- ingredients should be unique lines with quantity + item (e.g., "4 slices prosciutto", "2 tbsp balsamic glaze").
- For steps: If explicit instructions exist, use them. Otherwise, provide typical preparation steps for this dish based on your knowledge.
- steps must be an ordered list of clear instructions. Do NOT include step numbers or prefixes like "1.", "Step 1:", etc. — just the instruction text itself.
- mealTypes should be appropriate for this type of dish.
- cuisines: pick 1-2 entries from the enum above that best describe the dish's culinary tradition. Use lowercase, hyphenated form (e.g. "middle-eastern"). If the dish is a fusion (e.g. "Korean tacos"), include both. If genuinely uncertain, return [].
- durationMinutes should be estimated if not explicitly mentioned.
- notes should include any tips, serving suggestions, or context from the text.
- Return ONLY JSON, no explanation.

Existing context provided by the user (title, comments, scraped text, etc.):
${existingInfo || 'None'}

Recipe text from the provided URL (truncated to 8k chars):
${truncated}`;
}

// Calls the Gemini extract prompt and parses its JSON, retrying once when the
// model returns malformed JSON (parseGeminiRecipeJson -> null). JSON mode makes
// malformations rare, but the residual `]`->`"` slip is intermittent, so a
// single retry recovers nearly all of them. Returns the parsed object, or null
// if every attempt failed to parse. Shared by captionExtract + textInference, so
// import, edit auto-fill, and re-enrich all benefit identically.
export async function callGeminiExtract(
  env: Env,
  prompt: string,
  deps: CallGeminiDeps = {},
  maxAttempts = 2
): Promise<any | null> {
  let parsed: any = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const completion = await callGemini(env, prompt, deps);
    parsed = parseGeminiRecipeJson(completion);
    if (parsed) return parsed;
  }
  return parsed;
}

async function callGemini(env: Env, prompt: string, deps: CallGeminiDeps = {}) {
  const {
    fetchImpl = fetch,
    getAccessToken = getGeminiAccessToken,
    getServiceAccount = getGeminiServiceAccount,
    videoUrl,
    imageInline
  } = deps;
  // Google rejects service-account OAuth tokens on the Gemini Developer API
  // (403 PERMISSION_DENIED "restricted with service accounts", 2026-08), so an
  // API key is the primary auth; the SA token path remains only as a fallback
  // for environments where GEMINI_API_KEY is not yet set.
  let authHeaders: Record<string, string>;
  if (env.GEMINI_API_KEY) {
    authHeaders = { 'x-goog-api-key': env.GEMINI_API_KEY };
  } else {
    const token = await getAccessToken(env);
    const serviceAccount = await getServiceAccount(env);
    authHeaders = {
      Authorization: `Bearer ${token}`,
      ...(serviceAccount.project_id ? { 'X-Goog-User-Project': serviceAccount.project_id } : {})
    };
  }
  const response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: videoUrl
              ? [
                  { fileData: { fileUri: videoUrl, mimeType: 'video/*' } },
                  { text: prompt }
                ]
              : imageInline
                ? [
                    { inlineData: { mimeType: imageInline.mimeType, data: imageInline.data } },
                    { text: prompt }
                  ]
                : [{ text: prompt }]
          }
        ],
        generationConfig: {
          maxOutputTokens: 4096,
          // JSON mode: constrains the model to emit syntactically valid JSON.
          // Fixes the malformed-JSON failures (stray `]`->`"`, hallucinated
          // tokens) that made parseGeminiRecipeJson return null and silently
          // drop ingredients/steps. All three callGemini callers are recipe
          // extraction calls that already expect JSON, so this is uniform.
          responseMimeType: 'application/json',
          // Gemini 3.x replaces the 2.5-era thinkingBudget with named levels;
          // 'minimal' is the floor (thinking can't be fully disabled).
          thinkingConfig: {
            thinkingLevel: 'minimal'
          }
        }
      })
    }
  );
  if (!response.ok) {
    const errorText = await response.text();
    await alertGeminiAccountFailure(env, response.status, errorText);
    throw new Error(`Gemini request failed: ${errorText || response.statusText}`);
  }
  const payload = await response.json();
  const text = extractGeminiText(payload);
  if (!text) {
    throw new Error('Gemini returned no text response');
  }
  return text;
}

// Account-level Gemini failures (depleted prepay credits, revoked/disabled key,
// quota exhausted) make every import silently save title-only, because the
// enrichment chain swallows the error. The 2026-11 outage ran ~5 days unnoticed.
// Email the first ADMIN_EMAILS address, at most once per status per UTC day
// (KV-deduped). Best-effort: must never throw or mask the original error.
const GEMINI_ALERT_STATUSES = new Set([401, 402, 403, 429]);

async function alertGeminiAccountFailure(env: Env, status: number, errorText: string): Promise<void> {
  if (!GEMINI_ALERT_STATUSES.has(status)) return;
  try {
    const to = (env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim()).find(Boolean);
    if (!to || !env.RESEND_API_KEY) return;
    const dedupKey = `alert:gemini:${status}:${new Date().toISOString().slice(0, 10)}`;
    if (await env.AI_PICKS_CACHE?.get(dedupKey)) return;
    await env.AI_PICKS_CACHE?.put(dedupKey, '1', { expirationTtl: 2 * 24 * 60 * 60 });
    const safe = errorText.slice(0, 1500).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await sendEmailNotification(
      env,
      to,
      `[ReciFriend alert] Gemini returning HTTP ${status}: imports saving without ingredients`,
      `<p>Gemini (${GEMINI_MODEL}) returned <b>HTTP ${status}</b>. Recipe imports are saving title-only until this is fixed.</p>` +
        `<p>402 usually means prepay credits are depleted: top up in AI Studio (project "Default Gemini Project").</p>` +
        `<pre style="white-space:pre-wrap">${safe}</pre>` +
        `<p>You'll get at most one of these per status per day.</p>`
    );
  } catch (err) {
    console.error('[gemini-alert] failed to send', err);
  }
}

function extractGeminiText(payload: any): string | null {
  const candidates = payload?.candidates;
  if (!Array.isArray(candidates)) {
    return null;
  }
  for (const candidate of candidates) {
    const parts = candidate?.content?.parts;
    if (Array.isArray(parts)) {
      const textPart = parts.find((part) => typeof part.text === 'string' && part.text.trim());
      if (textPart) {
        return textPart.text.trim();
      }
    }
  }
  return null;
}

function parseGeminiRecipeJson(text: string): any | null {
  let trimmed = text.trim();

  // Strip markdown code fences if present
  const codeBlockMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (codeBlockMatch) {
    trimmed = codeBlockMatch[1].trim();
  }

  const jsonStart = trimmed.indexOf('{');
  const jsonEnd = trimmed.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd === -1) {
    return null;
  }
  const candidate = trimmed.slice(jsonStart, jsonEnd + 1);
  try {
    return JSON.parse(candidate);
  } catch (_error) {
    return null;
  }
}

async function getGeminiAccessToken(env: Env) {
  if (geminiAccessTokenCache && geminiAccessTokenCache.expiresAt - 60 > Date.now() / 1000) {
    return geminiAccessTokenCache.token;
  }
  const serviceAccount = await getGeminiServiceAccount(env);
  const signingKey = await getGeminiSigningKey(env);
  const tokenUri = serviceAccount.token_uri || 'https://oauth2.googleapis.com/token';
  const now = Math.floor(Date.now() / 1000);
  const assertionPayload = {
    iss: serviceAccount.client_email,
    sub: serviceAccount.client_email,
    scope: GEMINI_SCOPE,
    aud: tokenUri,
    iat: now,
    exp: now + 3600
  };
  const header = {
    alg: 'RS256',
    typ: 'JWT'
  };
  const encodedHeader = base64UrlEncodeString(JSON.stringify(header));
  const encodedPayload = base64UrlEncodeString(JSON.stringify(assertionPayload));
  const unsigned = `${encodedHeader}.${encodedPayload}`;
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    signingKey,
    textEncoder.encode(unsigned)
  );
  const assertion = `${unsigned}.${arrayBufferToBase64Url(signature)}`;
  const params = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion
  });
  const response = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params
  });
  const data = (await response.json()) as { access_token?: string; expires_in?: number; error?: unknown };
  if (!response.ok) {
    throw new Error(`Unable to obtain Gemini access token: ${JSON.stringify(data)}`);
  }
  if (!data.access_token) {
    throw new Error('Gemini token response missing access_token');
  }
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;
  geminiAccessTokenCache = {
    token: data.access_token,
    expiresAt: Math.floor(Date.now() / 1000) + expiresIn
  };
  return data.access_token;
}

async function getGeminiServiceAccount(env: Env) {
  if (geminiServiceAccountCache) {
    return geminiServiceAccountCache;
  }
  const b64 = env.GEMINI_SERVICE_ACCOUNT_B64;
  if (!b64) {
    throw new Error('GEMINI_SERVICE_ACCOUNT_B64 is not configured');
  }
  const decoded = atob(b64);
  const json = JSON.parse(decoded);
  geminiServiceAccountCache = {
    client_email: json.client_email,
    private_key: json.private_key,
    token_uri: json.token_uri || 'https://oauth2.googleapis.com/token',
    project_id: json.project_id
  };
  return geminiServiceAccountCache;
}

async function getGeminiSigningKey(env: Env) {
  if (geminiSigningKey) {
    return geminiSigningKey;
  }
  const serviceAccount = await getGeminiServiceAccount(env);
  const keyData = pemToArrayBuffer(serviceAccount.private_key);
  geminiSigningKey = await crypto.subtle.importKey(
    'pkcs8',
    keyData,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return geminiSigningKey;
}

function pemToArrayBuffer(pem: string) {
  const cleaned = pem.replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\\s+/g, '');
  return base64ToArrayBuffer(cleaned);
}


export {
  callGemini,
  getGeminiAccessToken,
  getGeminiServiceAccount,
  fetchRawRecipeText,
  buildGeminiPrompt,
  parseGeminiRecipeJson,
  fetchOembedCaption,
  fetchRecipeHtml,
  judgeTitleIsFood,
  geminiExtractFromCaption,
  captionExtract,
  facebookImageVision,
  youtubeVideo,
  textInference,
  structuredHtml,
  runEnrichmentChain,
  handleCreateRecipe,
  handleUpdateRecipe,
  handleEnrichRecipe,
  isAllowedSourceHost,
  isFacebookLinkShim,
  stripFacebookEngagementPrefix,
  extractFacebookPostMessage,
  resolveSourceUrl,
  extractRecipeDetailsFromHtml,
  extractInstagramRecipeTitle,
  extractTikTokRecipeTitle,
};
