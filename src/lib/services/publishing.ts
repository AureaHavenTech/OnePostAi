// /lib/services/publishing.ts — Multi-Platform Publishing Pipeline
//
// Publishes content to the supported social platforms. TikTok and
// Instagram are real implementations (calling their actual public
// APIs with the user's OAuth access token). The remaining platforms
// have no real API implementation yet and return an explicit
// NOT_IMPLEMENTED failure — they never report success for a post
// that was not made.
//
// Coordination: reads OAuth tokens from the social_connections table
// via getDecryptedAccessToken() from /lib/services/social-connections.
// The publishing route handlers authenticate with the same JWT cookie
// via requireAuthedUserIdAsync.

import { execSync } from "child_process";
import { getDecryptedAccessToken, isValidPlatformId, PLATFORMS, type PlatformId } from "@/lib/services/social-connections";

// ─── team-db helpers (single-quoted shell arg, $ ! safe) ─────────
function teamDbQuery<T = any>(sql: string): T[] {
  try {
    const escaped = sql.replace(/'/g, "'\\''");
    const out = execSync(`team-db '${escaped}'`, { encoding: "utf8" });
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.error("[publish] teamDbQuery failed:", String(e).slice(0, 200));
    return [];
  }
}

function teamDbExec(sql: string): boolean {
  try {
    const escaped = sql.replace(/'/g, "'\\''");
    execSync(`team-db '${escaped}'`, { encoding: "utf8" });
    return true;
  } catch (e) {
    console.error("[publish] teamDbExec failed:", String(e).slice(0, 200));
    return false;
  }
}

function esc(v: any): string {
  return String(v ?? "").replace(/'/g, "''");
}

function uid(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

// ─── Public types ───────────────────────────────────────────────
export interface PostContent {
  caption: string;
  mediaUrls?: string[];
  hashtags?: string[];
  scheduledAt?: string;
}

export interface PublishRequest {
  platform: PlatformId;
  content: PostContent;
  platformConfig?: {
    // Optional per-platform overrides. The default pulls the access
    // token from the user's social_connections row.
    accessToken?: string;
    /** Some platforms (Facebook Pages, Instagram Business) need an
     *  account id in addition to the access token. */
    accountId?: string;
    /** Override the default video URL when the platform requires a
     *  specific format. */
    mediaUrl?: string;
  };
}

export interface PublishResult {
  success: boolean;
  platform: PlatformId;
  platformPostId?: string;
  postUrl?: string;
  publishedAt: string;
  error?: string;
  code?: string;
  /** Which path produced this result. Only "real" is emitted now that
   *  the mock fallbacks are gone. */
  mode?: "real" | "mock";
}

export interface BatchResult {
  results: PublishResult[];
  total: number;
  succeeded: number;
  failed: number;
}

export interface PublishedPostRecord {
  id: string;
  userId: string;
  platform: PlatformId;
  platformPostId?: string | null;
  postUrl?: string | null;
  caption: string;
  mediaUrls: string[];
  hashtags: string[];
  publishedAt: string;
  status: "published" | "failed" | "pending" | "scheduled";
  error?: string | null;
  engagementData?: any;
  scheduledFromId?: string | null;
  createdAt: string;
}

// ─── Schema bootstrap ───────────────────────────────────────────
let _schemaReady = false;
export function ensureSchema(): void {
  if (_schemaReady) return;
  teamDbExec(
    `CREATE TABLE IF NOT EXISTS published_posts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      platform_post_id TEXT,
      post_url TEXT,
      caption TEXT,
      media_urls TEXT DEFAULT '[]',
      hashtags TEXT DEFAULT '[]',
      published_at TEXT DEFAULT (datetime('now')),
      status TEXT DEFAULT 'published',
      error TEXT,
      engagement_data TEXT,
      scheduled_from_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`
  );
  teamDbExec(`CREATE INDEX IF NOT EXISTS idx_published_posts_user ON published_posts(user_id)`);
  teamDbExec(
    `CREATE INDEX IF NOT EXISTS idx_published_posts_platform ON published_posts(platform, published_at)`
  );
  _schemaReady = true;
}

// ─── HTTP helpers ───────────────────────────────────────────────
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 2_000;
const POLL_ATTEMPTS = 10;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** fetch() with a hard timeout, so a hung platform API cannot hold the
 *  request open forever. */
async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Pull the most useful human-readable message out of an error body. */
async function readErrorMessage(res: Response): Promise<string> {
  const fallback = res.statusText || `HTTP ${res.status}`;
  try {
    const text = await res.text();
    if (!text) return fallback;
    try {
      const body: any = JSON.parse(text);
      const msg =
        body?.error?.message ||
        body?.error_description ||
        body?.message ||
        body?.error?.error_user_msg ||
        body?.error?.code;
      if (msg) return typeof msg === "string" ? msg : JSON.stringify(msg);
    } catch {
      // not JSON — fall through to the raw body
    }
    return text.slice(0, 300) || fallback;
  } catch {
    return fallback;
  }
}

// ─── Per-platform publishers ────────────────────────────────────

/**
 * TikTok Content Posting API — direct post via PULL_FROM_URL, then
 * poll the publish status endpoint until the post is live so we can
 * report the real share URL.
 *
 *   init:   POST https://open.tiktokapis.com/v2/post/publish/video/init/
 *   status: POST https://open.tiktokapis.com/v2/post/publish/status/fetch/
 */
async function publishTikTok(
  userId: string,
  req: PublishRequest
): Promise<PublishResult> {
  const accessToken =
    req.platformConfig?.accessToken || getDecryptedAccessToken(userId, "tiktok");
  const mediaUrl = req.content.mediaUrls?.[0] || req.platformConfig?.mediaUrl;
  const publishedAt = nowIso();
  if (!accessToken) {
    return {
      success: false, platform: "tiktok", publishedAt,
      error: "TikTok access token not found. Connect TikTok first.",
      code: "NO_TOKEN", mode: "real",
    };
  }
  if (!mediaUrl) {
    return {
      success: false, platform: "tiktok", publishedAt,
      error: "TikTok requires a video URL.", code: "NO_MEDIA", mode: "real",
    };
  }

  // ── Step 1: init the post ──────────────────────────────────────
  let publishId: string | undefined;
  try {
    const res = await apiFetch("https://open.tiktokapis.com/v2/post/publish/video/init/", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({
        post_info: {
          title: (req.content.caption || "").slice(0, 150),
          privacy_level: "PUBLIC_TO_EVERYONE",
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
          video_cover_timestamp_ms: 1000,
        },
        source_info: {
          source: "PULL_FROM_URL",
          video_url: mediaUrl,
        },
      }),
    });

    if (!res.ok) {
      return {
        success: false, platform: "tiktok", publishedAt, mode: "real",
        code: "TIKTOK_INIT_FAILED",
        error: `TikTok rejected the upload (HTTP ${res.status}): ${await readErrorMessage(res)}`,
      };
    }

    const body: any = await res.json().catch(() => ({}));
    // TikTok returns HTTP 200 with an error envelope on failure.
    const apiError = body?.error;
    if (apiError && apiError.code && apiError.code !== "ok") {
      return {
        success: false, platform: "tiktok", publishedAt, mode: "real",
        code: "TIKTOK_INIT_FAILED",
        error: `TikTok rejected the upload (${apiError.code}): ${apiError.message || "no message"}`,
      };
    }
    publishId = body?.data?.publish_id;
    if (!publishId) {
      return {
        success: false, platform: "tiktok", publishedAt, mode: "real",
        code: "TIKTOK_NO_PUBLISH_ID",
        error: "TikTok did not return a publish_id; the post was not created.",
      };
    }
  } catch (e: any) {
    return {
      success: false, platform: "tiktok", publishedAt, mode: "real",
      code: "TIKTOK_NETWORK_ERROR",
      error: `Could not reach TikTok: ${e?.message || String(e)}`,
    };
  }

  // ── Step 2: poll until the post is live, so we can report the
  //    real share_url instead of inventing one. ────────────────────
  let lastStatus = "UNKNOWN";
  try {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
      const res = await apiFetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({ publish_id: publishId }),
      });

      if (!res.ok) {
        return {
          success: false, platform: "tiktok", publishedAt, mode: "real",
          platformPostId: publishId,
          code: "TIKTOK_STATUS_FAILED",
          error: `TikTok status check failed (HTTP ${res.status}): ${await readErrorMessage(res)}`,
        };
      }

      const body: any = await res.json().catch(() => ({}));
      const apiError = body?.error;
      if (apiError && apiError.code && apiError.code !== "ok") {
        return {
          success: false, platform: "tiktok", publishedAt, mode: "real",
          platformPostId: publishId,
          code: "TIKTOK_STATUS_FAILED",
          error: `TikTok status check failed (${apiError.code}): ${apiError.message || "no message"}`,
        };
      }

      const data = body?.data || {};
      lastStatus = data.status || "UNKNOWN";

      if (lastStatus === "FAILED") {
        return {
          success: false, platform: "tiktok", publishedAt, mode: "real",
          platformPostId: publishId,
          code: "TIKTOK_PUBLISH_FAILED",
          error: `TikTok failed to publish the video: ${data.fail_reason || "no reason given"}`,
        };
      }

      if (lastStatus === "PUBLISH_COMPLETE") {
        const postId =
          data.publicaly_available_post_id?.[0] ??
          data.publicly_available_post_id?.[0] ??
          publishId;
        return {
          success: true, platform: "tiktok", publishedAt, mode: "real",
          platformPostId: String(postId),
          // Only the URL TikTok reports — never a synthesized one.
          postUrl: data.post_info?.share_url || undefined,
        };
      }

      if (attempt < POLL_ATTEMPTS - 1) await sleep(POLL_INTERVAL_MS);
    }
  } catch (e: any) {
    return {
      success: false, platform: "tiktok", publishedAt, mode: "real",
      platformPostId: publishId,
      code: "TIKTOK_NETWORK_ERROR",
      error: `Could not poll TikTok publish status: ${e?.message || String(e)}`,
    };
  }

  // Still uploading/processing after the poll budget. Do not claim
  // success — hand back the publish_id so it can be checked again.
  return {
    success: false, platform: "tiktok", publishedAt, mode: "real",
    platformPostId: publishId,
    code: "TIKTOK_STATUS_PENDING",
    error:
      `TikTok is still processing this video (last status: ${lastStatus}). ` +
      `No share URL yet — check publish_id ${publishId} again shortly.`,
  };
}

/**
 * Instagram Graph API — two-step content publishing.
 *
 *  1. POST /{ig-user-id}/media        → create the media container
 *  2. poll /{container-id}?fields=status_code until FINISHED
 *  3. POST /{ig-user-id}/media_publish → publish the container
 *  4. GET /{media-id}?fields=permalink → the real post URL
 */
async function publishInstagram(
  userId: string,
  req: PublishRequest
): Promise<PublishResult> {
  const accessToken =
    req.platformConfig?.accessToken || getDecryptedAccessToken(userId, "instagram");
  const igUserId = req.platformConfig?.accountId;
  const mediaUrl = req.content.mediaUrls?.[0] || req.platformConfig?.mediaUrl;
  const publishedAt = nowIso();
  if (!accessToken) {
    return {
      success: false, platform: "instagram", publishedAt,
      error: "Instagram access token not found. Connect Instagram first.",
      code: "NO_TOKEN", mode: "real",
    };
  }
  if (!igUserId) {
    return {
      success: false, platform: "instagram", publishedAt,
      error: "Instagram requires an Instagram Business account id (accountId).",
      code: "NO_ACCOUNT_ID", mode: "real",
    };
  }
  if (!mediaUrl) {
    return {
      success: false, platform: "instagram", publishedAt,
      error: "Instagram requires a media URL.", code: "NO_MEDIA", mode: "real",
    };
  }

  const graph = "https://graph.facebook.com/v18.0";
  const isVideo = /\.(mp4|mov|webm|m4v)/i.test(mediaUrl) ||
    (req.content.mediaUrls?.[0] || "").includes(".mp4");

  // ── Step 1: create the media container ─────────────────────────
  let creationId: string | undefined;
  try {
    const params = new URLSearchParams();
    params.set("access_token", accessToken);
    params.set("caption", req.content.caption || "");
    if (isVideo) {
      params.set("media_type", "REELS");
      params.set("video_url", mediaUrl);
      params.set("share_to_feed", "true");
    } else {
      params.set("image_url", mediaUrl);
    }

    const res = await apiFetch(`${graph}/${encodeURIComponent(igUserId)}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });

    if (!res.ok) {
      return {
        success: false, platform: "instagram", publishedAt, mode: "real",
        code: "INSTAGRAM_CONTAINER_FAILED",
        error: `Instagram rejected the media container (HTTP ${res.status}): ${await readErrorMessage(res)}`,
      };
    }
    const body: any = await res.json().catch(() => ({}));
    creationId = body?.id;
    if (!creationId) {
      return {
        success: false, platform: "instagram", publishedAt, mode: "real",
        code: "INSTAGRAM_NO_CONTAINER_ID",
        error: "Instagram did not return a container id; nothing was published.",
      };
    }
  } catch (e: any) {
    return {
      success: false, platform: "instagram", publishedAt, mode: "real",
      code: "INSTAGRAM_NETWORK_ERROR",
      error: `Could not reach Instagram: ${e?.message || String(e)}`,
    };
  }

  // ── Step 2: wait for the container to finish processing ────────
  let lastStatusCode = "UNKNOWN";
  try {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
      const res = await apiFetch(
        `${graph}/${encodeURIComponent(creationId)}?fields=status_code,status&access_token=${encodeURIComponent(accessToken)}`,
        { method: "GET" }
      );
      if (!res.ok) {
        return {
          success: false, platform: "instagram", publishedAt, mode: "real",
          platformPostId: creationId,
          code: "INSTAGRAM_STATUS_FAILED",
          error: `Instagram container status check failed (HTTP ${res.status}): ${await readErrorMessage(res)}`,
        };
      }
      const body: any = await res.json().catch(() => ({}));
      lastStatusCode = body?.status_code || "UNKNOWN";

      if (lastStatusCode === "ERROR" || lastStatusCode === "EXPIRED") {
        return {
          success: false, platform: "instagram", publishedAt, mode: "real",
          platformPostId: creationId,
          code: "INSTAGRAM_CONTAINER_FAILED",
          error: `Instagram could not process the media (${lastStatusCode})${body?.status ? `: ${body.status}` : ""}.`,
        };
      }
      if (lastStatusCode === "FINISHED") break;
      if (attempt < POLL_ATTEMPTS - 1) await sleep(POLL_INTERVAL_MS);
    }
  } catch (e: any) {
    return {
      success: false, platform: "instagram", publishedAt, mode: "real",
      platformPostId: creationId,
      code: "INSTAGRAM_NETWORK_ERROR",
      error: `Could not poll the Instagram container: ${e?.message || String(e)}`,
    };
  }

  // ── Step 3: publish the container (media_publish) ──────────────
  let mediaId: string | undefined;
  try {
    const params = new URLSearchParams();
    params.set("creation_id", creationId);
    params.set("access_token", accessToken);

    const res = await apiFetch(`${graph}/${encodeURIComponent(igUserId)}/media_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });

    if (!res.ok) {
      return {
        success: false, platform: "instagram", publishedAt, mode: "real",
        platformPostId: creationId,
        code: "INSTAGRAM_PUBLISH_FAILED",
        error:
          `Instagram created the container but media_publish failed (HTTP ${res.status}, ` +
          `container ${creationId}, last status ${lastStatusCode}): ${await readErrorMessage(res)}`,
      };
    }
    const body: any = await res.json().catch(() => ({}));
    mediaId = body?.id;
    if (!mediaId) {
      return {
        success: false, platform: "instagram", publishedAt, mode: "real",
        platformPostId: creationId,
        code: "INSTAGRAM_NO_MEDIA_ID",
        error: "Instagram media_publish returned no media id; the post is unconfirmed.",
      };
    }
  } catch (e: any) {
    return {
      success: false, platform: "instagram", publishedAt, mode: "real",
      platformPostId: creationId,
      code: "INSTAGRAM_NETWORK_ERROR",
      error: `Could not publish the Instagram container ${creationId}: ${e?.message || String(e)}`,
    };
  }

  // ── Step 4: look up the real permalink (best effort) ───────────
  let postUrl: string | undefined;
  try {
    const res = await apiFetch(
      `${graph}/${encodeURIComponent(mediaId)}?fields=permalink&access_token=${encodeURIComponent(accessToken)}`,
      { method: "GET" }
    );
    if (res.ok) {
      const body: any = await res.json().catch(() => ({}));
      postUrl = body?.permalink || undefined;
    }
  } catch {
    // Published successfully; a missing permalink is not a failure.
  }

  return {
    success: true, platform: "instagram", publishedAt, mode: "real",
    platformPostId: mediaId,
    postUrl,
  };
}

/**
 * Platforms with no real publishing implementation yet. They return an
 * explicit failure — never a fabricated success — so callers and users
 * are not told a post was made when none was.
 */
function notImplemented(platform: PlatformId, publishedAt: string): PublishResult {
  return {
    success: false, platform, publishedAt, mode: "real",
    code: "NOT_IMPLEMENTED",
    error: `Publishing to ${platform} is not implemented yet — no post was made.`,
  };
}

async function publishFacebook(userId: string, req: PublishRequest): Promise<PublishResult> {
  return notImplemented("facebook", nowIso());
}

async function publishYouTube(userId: string, req: PublishRequest): Promise<PublishResult> {
  return notImplemented("youtube", nowIso());
}

async function publishLinkedIn(userId: string, req: PublishRequest): Promise<PublishResult> {
  return notImplemented("linkedin", nowIso());
}

async function publishSnapchat(userId: string, req: PublishRequest): Promise<PublishResult> {
  return notImplemented("snapchat", nowIso());
}

async function publishPinterest(userId: string, req: PublishRequest): Promise<PublishResult> {
  return notImplemented("pinterest", nowIso());
}

async function publishTwitter(userId: string, req: PublishRequest): Promise<PublishResult> {
  return notImplemented("twitter", nowIso());
}

// ─── Per-platform dispatcher ───────────────────────────────────
export async function publishToPlatform(
  userId: string,
  req: PublishRequest
): Promise<PublishResult> {
  if (!isValidPlatformId(req.platform)) {
    return {
      success: false, platform: req.platform, publishedAt: nowIso(),
      error: `Unknown platform: ${req.platform}.`, code: "INVALID_PLATFORM",
    };
  }
  const safeReq: PublishRequest = {
    ...req,
    content: {
      caption: (req.content?.caption || "").slice(0, PLATFORMS.find(p => p.id === req.platform)?.charLimit || 5000),
      mediaUrls: Array.isArray(req.content?.mediaUrls) ? req.content.mediaUrls : [],
      hashtags: Array.isArray(req.content?.hashtags) ? req.content.hashtags : [],
    },
  };
  switch (req.platform) {
    case "tiktok": return publishTikTok(userId, safeReq);
    case "instagram": return publishInstagram(userId, safeReq);
    case "facebook": return publishFacebook(userId, safeReq);
    case "youtube": return publishYouTube(userId, safeReq);
    case "linkedin": return publishLinkedIn(userId, safeReq);
    case "snapchat": return publishSnapchat(userId, safeReq);
    case "pinterest": return publishPinterest(userId, safeReq);
    case "twitter": return publishTwitter(userId, safeReq);
    default: return { success: false, platform: req.platform, publishedAt: nowIso(), error: "Unhandled platform" };
  }
}

// ─── DB persistence ────────────────────────────────────────────
export function recordPublishedPost(
  userId: string,
  res: PublishResult,
  content: PostContent
): PublishedPostRecord | null {
  if (!res.success) return null;
  ensureSchema();
  const id = uid("pub");
  const mediaUrlsJson = JSON.stringify(content.mediaUrls || []);
  const hashtagsJson = JSON.stringify(content.hashtags || []);
  teamDbExec(
    `INSERT INTO published_posts
       (id, user_id, platform, platform_post_id, post_url, caption, media_urls,
        hashtags, published_at, status, scheduled_from_id, created_at)
     VALUES
       ('${esc(id)}', '${esc(userId)}', '${esc(res.platform)}',
        ${res.platformPostId ? `'${esc(res.platformPostId)}'` : "NULL"},
        ${res.postUrl ? `'${esc(res.postUrl)}'` : "NULL"},
        '${esc(content.caption || "")}',
        '${esc(mediaUrlsJson)}', '${esc(hashtagsJson)}',
        '${esc(res.publishedAt)}',
        'published', NULL, '${esc(nowIso())}')`
  );
  return {
    id, userId, platform: res.platform,
    platformPostId: res.platformPostId || null, postUrl: res.postUrl || null,
    caption: content.caption || "", mediaUrls: content.mediaUrls || [],
    hashtags: content.hashtags || [], publishedAt: res.publishedAt,
    status: "published", error: null, engagementData: undefined,
    scheduledFromId: null, createdAt: nowIso(),
  };
}

export function recordFailedPost(
  userId: string, platform: PlatformId, content: PostContent, error: string
): void {
  ensureSchema();
  const id = uid("pub");
  const mediaUrlsJson = JSON.stringify(content.mediaUrls || []);
  const hashtagsJson = JSON.stringify(content.hashtags || []);
  teamDbExec(
    `INSERT INTO published_posts
       (id, user_id, platform, caption, media_urls, hashtags,
        published_at, status, error, created_at)
     VALUES
       ('${esc(id)}', '${esc(userId)}', '${esc(platform)}',
        '${esc(content.caption || "")}',
        '${esc(mediaUrlsJson)}', '${esc(hashtagsJson)}',
        '${esc(nowIso())}', 'failed', '${esc(error)}', '${esc(nowIso())}')`
  );
}

// ─── History / list ────────────────────────────────────────────
export function listHistory(
  userId: string,
  opts: { limit?: number; offset?: number; platform?: string; fromDate?: string; toDate?: string; status?: string } = {}
): { posts: PublishedPostRecord[]; total: number; limit: number; offset: number } {
  ensureSchema();
  const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
  const offset = Math.max(0, opts.offset ?? 0);
  const where: string[] = [`user_id = '${esc(userId)}'`];
  if (opts.platform) where.push(`platform = '${esc(opts.platform)}'`);
  if (opts.status) where.push(`status = '${esc(opts.status)}'`);
  if (opts.fromDate) where.push(`published_at >= '${esc(opts.fromDate)}'`);
  if (opts.toDate) where.push(`published_at <= '${esc(opts.toDate)}'`);
  const whereClause = where.join(" AND ");

  const totalRows = teamDbQuery<{ n: number }>(
    `SELECT COUNT(*) as n FROM published_posts WHERE ${whereClause}`
  );
  const total = totalRows[0]?.n ?? 0;

  const rows = teamDbQuery<any>(
    `SELECT id, user_id, platform, platform_post_id, post_url, caption,
            media_urls, hashtags, published_at, status, error,
            engagement_data, scheduled_from_id, created_at
     FROM published_posts WHERE ${whereClause}
     ORDER BY published_at DESC LIMIT ${limit} OFFSET ${offset}`
  );
  return {
    posts: rows.map(rowToRecord),
    total, limit, offset,
  };
}

function rowToRecord(r: any): PublishedPostRecord {
  let mediaUrls: string[] = [];
  let hashtags: string[] = [];
  let engagementData: any = undefined;
  try { mediaUrls = r.media_urls ? JSON.parse(r.media_urls) : []; } catch {}
  try { hashtags = r.hashtags ? JSON.parse(r.hashtags) : []; } catch {}
  try { engagementData = r.engagement_data ? JSON.parse(r.engagement_data) : undefined; } catch {}
  return {
    id: r.id, userId: r.user_id, platform: r.platform,
    platformPostId: r.platform_post_id, postUrl: r.post_url,
    caption: r.caption || "",
    mediaUrls, hashtags, publishedAt: r.published_at,
    status: r.status, error: r.error,
    engagementData, scheduledFromId: r.scheduled_from_id,
    createdAt: r.created_at,
  };
}

// ─── Scheduled posts (uses the existing `scheduled_posts` table) ─
// The publishing team already has `scheduled_posts` (brand_id based)
// and `schedule` (content_id based). For user-driven scheduling we
// use the brand-agnostic `scheduled_posts` table but with user_id
// semantics by adding a user_id column if not present.
let _scheduledSchemaEnsured = false;
export function ensureScheduledSchema(): void {
  if (_scheduledSchemaEnsured) return;
  teamDbExec(
    `CREATE TABLE IF NOT EXISTS user_scheduled_posts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      content_json TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      status TEXT DEFAULT 'queued',
      published_id TEXT,
      error TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`
  );
  teamDbExec(
    `CREATE INDEX IF NOT EXISTS idx_user_scheduled_user ON user_scheduled_posts(user_id, scheduled_at)`
  );
  _scheduledSchemaEnsured = true;
}

export function schedulePost(
  userId: string,
  platform: PlatformId,
  content: PostContent,
  scheduledAt: string
): { id: string; scheduledAt: string; platform: PlatformId } {
  ensureScheduledSchema();
  const id = uid("sched");
  const contentJson = JSON.stringify(content);
  teamDbExec(
    `INSERT INTO user_scheduled_posts
       (id, user_id, platform, content_json, scheduled_at, status, created_at)
     VALUES
       ('${esc(id)}', '${esc(userId)}', '${esc(platform)}',
        '${esc(contentJson)}', '${esc(scheduledAt)}', 'queued', '${esc(nowIso())}')`
  );
  return { id, scheduledAt, platform };
}

export function listScheduled(userId: string): Array<{
  id: string; platform: PlatformId; content: PostContent;
  scheduledAt: string; status: string; createdAt: string;
}> {
  ensureScheduledSchema();
  const rows = teamDbQuery<any>(
    `SELECT id, platform, content_json, scheduled_at, status, created_at
     FROM user_scheduled_posts WHERE user_id = '${esc(userId)}' AND status IN ('queued', 'pending')
     ORDER BY scheduled_at ASC`
  );
  return rows.map((r) => ({
    id: r.id, platform: r.platform,
    content: r.content_json ? safeJsonParse(r.content_json, {}) : {},
    scheduledAt: r.scheduled_at, status: r.status, createdAt: r.created_at,
  }));
}

export function cancelScheduled(userId: string, id: string): boolean {
  ensureScheduledSchema();
  // Only cancel rows that are still queued/pending — repeats are a 404
  const rows = teamDbQuery<{ status: string }>(
    `SELECT status FROM user_scheduled_posts
     WHERE id = '${esc(id)}' AND user_id = '${esc(userId)}' AND status IN ('queued','pending')
     LIMIT 1`
  );
  if (rows.length === 0) return false;
  teamDbExec(
    `UPDATE user_scheduled_posts SET status = 'cancelled'
     WHERE id = '${esc(id)}' AND user_id = '${esc(userId)}' AND status IN ('queued','pending')`
  );
  return true;
}

function safeJsonParse(s: string, fallback: any): any {
  try { return JSON.parse(s); } catch { return fallback; }
}
