"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
  Loader2, Check, AlertCircle, Clock, Send, ExternalLink, RefreshCw, Eye,
  Image as ImageIcon, Video, Users, Zap, X, Link2,
} from "lucide-react";
import { cn } from "@/lib/utils";

// ── Platform metadata (ids match /api/social/platforms + /api/publish/batch) ──
const PLATFORM_META: Record<string, { name: string; icon: string; color: string; bgClass: string }> = {
  tiktok: { name: "TikTok", icon: "🎵", color: "text-[#ff0050]", bgClass: "bg-[#ff0050]/10 border-[#ff0050]/20" },
  instagram: { name: "Instagram", icon: "📸", color: "text-[#e1306c]", bgClass: "bg-[#e1306c]/10 border-[#e1306c]/20" },
  facebook: { name: "Facebook", icon: "📘", color: "text-[#1877f2]", bgClass: "bg-[#1877f2]/10 border-[#1877f2]/20" },
  youtube: { name: "YouTube", icon: "▶️", color: "text-[#ff0000]", bgClass: "bg-[#ff0000]/10 border-[#ff0000]/20" },
  linkedin: { name: "LinkedIn", icon: "💼", color: "text-[#0a66c2]", bgClass: "bg-[#0a66c2]/10 border-[#0a66c2]/20" },
  snapchat: { name: "Snapchat", icon: "👻", color: "text-[#a89a00]", bgClass: "bg-[#fffc00]/10 border-[#fffc00]/20" },
  pinterest: { name: "Pinterest", icon: "📌", color: "text-[#e60023]", bgClass: "bg-[#e60023]/10 border-[#e60023]/20" },
  twitter: { name: "X (Twitter)", icon: "🐦", color: "text-zinc-900", bgClass: "bg-zinc-900/5 border-zinc-900/10" },
};
const PLATFORM_IDS = Object.keys(PLATFORM_META);

const ALIASES: Record<string, string> = {
  x: "twitter",
  ig: "instagram",
  fb: "facebook",
  yt: "youtube",
  youtube_shorts: "youtube",
  "youtube-shorts": "youtube",
};
function normalizePlatform(raw: string): string {
  const key = (raw || "").trim().toLowerCase();
  return ALIASES[key] || key;
}

// ── Types ──────────────────────────────────────────────────
interface PlatformAccount {
  id: string;
  connected: boolean;
  username?: string | null;
}

interface ScheduledPost {
  id: string;
  platform: string;
  scheduledAt: string;
  serverStatus: string;
  caption: string;
  hashtags: string;
  serverError?: string;
}

type OutcomeStatus = "publishing" | "published" | "failed" | "not_connected";
interface Outcome {
  status: OutcomeStatus;
  url?: string;
  reason?: string;
}

interface BatchResult {
  platform: string;
  success: boolean;
  postUrl?: string;
  error?: string;
  code?: string;
}

type PostState = "pending" | "publishing" | "posted" | "failed";

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso || "—";
  return d.toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  });
}

function outcomeMap(platforms: string[], make: (platform: string) => Outcome): Record<string, Outcome> {
  const out: Record<string, Outcome> = {};
  for (const p of platforms) out[p] = make(p);
  return out;
}

function toOutcome(r: BatchResult): Outcome {
  const platform = normalizePlatform(r.platform);
  if (r.success) return { status: "published", url: r.postUrl };
  if (r.code === "NO_TOKEN") {
    return { status: "not_connected", reason: r.error || `${PLATFORM_META[platform]?.name || platform} is not connected.` };
  }
  return { status: "failed", reason: r.error || "Publishing failed." };
}

export default function PublishPage() {
  // Connected accounts — real state from /api/social/platforms
  const [accounts, setAccounts] = useState<PlatformAccount[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [accountsError, setAccountsError] = useState<string | null>(null);

  // Scheduled posts — real rows from /api/schedule/calendar
  const [posts, setPosts] = useState<ScheduledPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Selection
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [selectedPlatforms, setSelectedPlatforms] = useState<Set<string>>(new Set());

  // Real per-platform results, keyed by post id then platform id
  const [outcomes, setOutcomes] = useState<Record<string, Record<string, Outcome>>>({});

  // Optional media URL per post (TikTok / Instagram / YouTube need one)
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({});

  // Publishing state
  const [isPublishing, setIsPublishing] = useState(false);
  const [isPublishAll, setIsPublishAll] = useState(false);

  // UI
  const [filter, setFilter] = useState<string>("all");
  const [showPreview, setShowPreview] = useState(false);
  const [toast, setToast] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // ── Load connected accounts ─────────────────────────────
  const loadAccounts = useCallback(async () => {
    setAccountsError(null);
    try {
      const res = await fetch("/api/social/platforms", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) throw new Error(json?.message || `Failed (${res.status})`);
      const list: PlatformAccount[] = (json.platforms || [])
        .map((p: any) => ({ id: normalizePlatform(p.id), connected: !!p.connected, username: p.username ?? null }))
        .filter((p: PlatformAccount) => PLATFORM_IDS.includes(p.id));
      setAccounts(list);
    } catch (err: any) {
      setAccounts(PLATFORM_IDS.map(id => ({ id, connected: false, username: null })));
      setAccountsError(err?.message || "Couldn't load connected accounts.");
    } finally {
      setAccountsLoaded(true);
    }
  }, []);

  // ── Load scheduled posts (real data, no mock fallback) ──
  const loadPosts = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const start = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const end = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
      const res = await fetch(`/api/schedule/calendar?startDate=${start}&endDate=${end}`, { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.message || `Couldn't load scheduled posts (${res.status}).`);

      const data: Record<string, any[]> = json?.data && typeof json.data === "object" ? json.data : {};
      const flat: ScheduledPost[] = [];
      for (const entries of Object.values(data)) {
        for (const e of entries || []) {
          if (!e || !e.id) continue;
          flat.push({
            id: String(e.id),
            platform: normalizePlatform(e.platform || ""),
            scheduledAt: `${e.date || ""}T${e.time || "00:00"}:00`,
            serverStatus: String(e.status || "queued"),
            caption: String(e.caption || ""),
            hashtags: String(e.hashtags || ""),
            serverError: e.error ? String(e.error) : undefined,
          });
        }
      }
      flat.sort((a, b) => (a.scheduledAt < b.scheduledAt ? -1 : a.scheduledAt > b.scheduledAt ? 1 : 0));
      setPosts(flat);
    } catch (err: any) {
      setPosts([]);
      setLoadError(err?.message || "Couldn't load scheduled posts.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAccounts();
    loadPosts();
  }, [loadAccounts, loadPosts]);

  const refresh = async () => {
    setRefreshing(true);
    await Promise.all([loadAccounts(), loadPosts()]);
    setRefreshing(false);
  };

  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(null), 5000);
      return () => clearTimeout(t);
    }
  }, [toast]);

  // ── Derived: real state of a post ───────────────────────
  const postState = useCallback((post: ScheduledPost): PostState => {
    const outs = outcomes[post.id];
    if (outs) {
      const values = Object.values(outs);
      if (values.some(o => o.status === "publishing")) return "publishing";
      if (values.length > 0) {
        return values.every(o => o.status === "published") ? "posted" : "failed";
      }
    }
    const s = (post.serverStatus || "").toLowerCase();
    if (["published", "posted", "done", "sent"].includes(s)) return "posted";
    if (["failed", "error"].includes(s)) return "failed";
    return "pending";
  }, [outcomes]);

  const connectedPlatforms = useMemo(
    () => accounts.filter(a => a.connected).map(a => a.id),
    [accounts]
  );
  const connectedCount = connectedPlatforms.length;

  const selectedPost = posts.find(p => p.id === selectedPostId) || null;

  const selectPost = (post: ScheduledPost) => {
    setSelectedPostId(post.id);
    setShowPreview(false);
    const defaults = new Set<string>(connectedPlatforms);
    if (post.platform && PLATFORM_IDS.includes(post.platform)) defaults.add(post.platform);
    setSelectedPlatforms(defaults);
  };

  const togglePlatform = (id: string) => {
    setSelectedPlatforms(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // ── The one real publish call ───────────────────────────
  const runBatch = async (
    caption: string,
    hashtags: string,
    platforms: string[],
    mediaUrl?: string
  ): Promise<Record<string, Outcome>> => {
    const hashtagList = (hashtags || "").split(/[\s,]+/).map(h => h.trim()).filter(h => h.startsWith("#"));
    const media = (mediaUrl || "").trim();
    const contentPerPlatform: Record<string, { caption: string; mediaUrls: string[]; hashtags: string[] }> = {};
    for (const p of platforms) {
      contentPerPlatform[p] = { caption, mediaUrls: media ? [media] : [], hashtags: hashtagList };
    }

    const res = await fetch("/api/publish/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platforms, contentPerPlatform }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(
        res.status === 401
          ? "Not signed in — sign in again to publish."
          : json?.message || json?.error || `Publish request failed (${res.status}).`
      );
    }

    const results: BatchResult[] = Array.isArray(json?.results) ? json.results : [];
    const byPlatform: Record<string, BatchResult> = {};
    for (const r of results) byPlatform[normalizePlatform(r.platform)] = r;
    return outcomeMap(platforms, p => {
      const r = byPlatform[p];
      return r ? toOutcome(r) : { status: "failed", reason: "No result returned for this platform." };
    });
  };

  const summarize = (map: Record<string, Outcome>) => {
    const values = Object.values(map);
    const published = values.filter(o => o.status === "published").length;
    const notConnected = values.filter(o => o.status === "not_connected").length;
    const failed = values.filter(o => o.status === "failed").length;
    return { published, notConnected, failed, total: values.length };
  };

  // ── Publish one post to the checked platforms ───────────
  const publishSelected = async () => {
    if (!selectedPost) return;
    const platforms = Array.from(selectedPlatforms).filter(p => PLATFORM_IDS.includes(p));
    if (platforms.length === 0) {
      setToast({ type: "error", message: "Select at least one platform to publish." });
      return;
    }

    const postId = selectedPost.id;
    setIsPublishing(true);
    setIsPublishAll(false);
    setToast(null);
    setOutcomes(prev => ({
      ...prev,
      [postId]: outcomeMap(platforms, () => ({ status: "publishing" })),
    }));

    try {
      const resultMap = await runBatch(selectedPost.caption, selectedPost.hashtags, platforms, mediaUrls[postId]);
      setOutcomes(prev => ({ ...prev, [postId]: resultMap }));
      const s = summarize(resultMap);
      if (s.published === s.total) {
        setToast({ type: "success", message: `Published to all ${s.total} platform${s.total > 1 ? "s" : ""}.` });
      } else {
        setToast({
          type: "error",
          message: `${s.published} of ${s.total} published${s.failed ? `, ${s.failed} failed` : ""}${s.notConnected ? `, ${s.notConnected} not connected` : ""}.`,
        });
      }
    } catch (err: any) {
      const reason = err?.message || "Publish request failed.";
      setOutcomes(prev => ({
        ...prev,
        [postId]: outcomeMap(platforms, () => ({ status: "failed", reason })),
      }));
      setToast({ type: "error", message: reason });
    } finally {
      setIsPublishing(false);
    }
  };

  // ── Publish every pending post to the connected platforms ──
  const publishAll = async () => {
    const pending = posts.filter(p => postState(p) === "pending");
    if (pending.length === 0) {
      setToast({ type: "error", message: "No pending posts to publish." });
      return;
    }
    if (connectedPlatforms.length === 0) {
      setToast({ type: "error", message: "No connected accounts — connect a platform first." });
      return;
    }

    setIsPublishing(true);
    setIsPublishAll(true);
    setToast(null);

    let published = 0;
    let failed = 0;
    let notConnected = 0;
    let attempted = 0;

    for (const post of pending) {
      setOutcomes(prev => ({
        ...prev,
        [post.id]: outcomeMap(connectedPlatforms, () => ({ status: "publishing" })),
      }));
      attempted += connectedPlatforms.length;
      try {
        const resultMap = await runBatch(post.caption, post.hashtags, connectedPlatforms, mediaUrls[post.id]);
        setOutcomes(prev => ({ ...prev, [post.id]: resultMap }));
        const s = summarize(resultMap);
        published += s.published;
        failed += s.failed;
        notConnected += s.notConnected;
      } catch (err: any) {
        const reason = err?.message || "Publish request failed.";
        setOutcomes(prev => ({
          ...prev,
          [post.id]: outcomeMap(connectedPlatforms, () => ({ status: "failed", reason })),
        }));
        failed += connectedPlatforms.length;
      }
    }

    setIsPublishing(false);
    setIsPublishAll(false);
    setToast({
      type: published === attempted ? "success" : "error",
      message: `Published ${published}/${attempted} platform posts across ${pending.length} post${pending.length > 1 ? "s" : ""}${failed ? ` — ${failed} failed` : ""}${notConnected ? `, ${notConnected} not connected` : ""}.`,
    });
  };

  // ── Derived lists ───────────────────────────────────────
  const pendingCount = posts.filter(p => postState(p) === "pending").length;
  const postedCount = posts.filter(p => postState(p) === "posted").length;
  const failedCount = posts.filter(p => postState(p) === "failed").length;

  const filteredPosts = filter === "all"
    ? posts
    : posts.filter(p => postState(p) === filter);

  // ── Render ──────────────────────────────────────────────
  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* Toast */}
      {toast && (
        <div className={cn(
          "fixed top-4 right-4 z-50 flex items-center gap-3 px-5 py-3 rounded-xl shadow-lg animate-slideUp backdrop-blur-md",
          toast.type === "success" ? "bg-emerald-500/20 border border-emerald-500/30 text-emerald-700" : "bg-red-500/20 border border-red-500/30 text-red-700"
        )}>
          {toast.type === "success" ? <Check className="w-5 h-5" /> : <AlertCircle className="w-5 h-5" />}
          <span className="text-sm font-medium">{toast.message}</span>
          <button onClick={() => setToast(null)} className="ml-2 opacity-50 hover:opacity-100"><X className="w-4 h-4" /></button>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-dark font-playfair">Publish</h1>
          <p className="text-sm text-charcoal/60 mt-1">Multi-platform publishing command center</p>
        </div>
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" onClick={refresh} disabled={refreshing}>
            <RefreshCw className={cn("w-4 h-4 mr-1.5", refreshing && "animate-spin")} />
            Refresh
          </Button>
          <Button variant="glow" size="sm" onClick={publishAll} disabled={isPublishing || pendingCount === 0}>
            {isPublishing && isPublishAll ? (
              <><Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> Publishing All...</>
            ) : (
              <><Zap className="w-4 h-4 mr-1.5" /> Publish All ({pendingCount})</>
            )}
          </Button>
        </div>
      </div>

      {/* Load error */}
      {loadError && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-700 text-sm">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
          <span className="flex-1">{loadError}</span>
          <button onClick={loadPosts} className="text-xs underline">Retry</button>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: "Scheduled", count: posts.length, color: "text-dark" },
          { label: "Pending", count: pendingCount, color: "text-amber-600" },
          { label: "Published", count: postedCount, color: "text-emerald-600" },
          { label: "Failed", count: failedCount, color: "text-red-600" },
        ].map(s => (
          <div key={s.label} className="bg-white/80 backdrop-blur-md border border-gold/10 rounded-xl p-4">
            <div className={cn("text-2xl font-bold", s.color)}>{s.count}</div>
            <div className="text-xs text-charcoal/50 mt-0.5">{s.label}</div>
          </div>
        ))}
      </div>

      {/* Connected accounts (real state) */}
      <div className="bg-white/80 backdrop-blur-md border border-gold/10 rounded-2xl p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-dark flex items-center gap-2">
            <Users className="w-5 h-5 text-gold" />
            Connected Accounts
          </h2>
          <div className="flex items-center gap-3">
            <span className="text-xs text-charcoal/50">
              {accountsLoaded ? `${connectedCount} / ${PLATFORM_IDS.length} connected` : "Loading..."}
            </span>
            <Link href="/dashboard/connections" className="text-xs text-gold hover:underline">Manage</Link>
          </div>
        </div>
        {accountsError && (
          <p className="text-xs text-red-600 mb-3 flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5" /> {accountsError}
          </p>
        )}
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-8 gap-3">
          {PLATFORM_IDS.map(id => {
            const meta = PLATFORM_META[id];
            const acc = accounts.find(a => a.id === id);
            const isConnected = !!acc?.connected;
            return (
              <div key={id} className={cn(
                "p-3 rounded-xl border transition-all duration-200",
                isConnected ? cn(meta.bgClass, "opacity-100") : "border-gray-200 bg-gray-50/50 opacity-70"
              )}>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-lg">{meta.icon}</span>
                  {isConnected
                    ? <Check className={cn("w-4 h-4", meta.color)} />
                    : <X className="w-4 h-4 text-gray-300" />}
                </div>
                <div className="text-xs font-medium text-dark/80">{meta.name}</div>
                <div className="text-[10px] text-charcoal/50 mt-0.5 truncate">
                  {isConnected ? (acc?.username || "Connected") : "Not connected"}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* List + detail */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Post list */}
        <div className="lg:col-span-1 space-y-4">
          <h2 className="text-lg font-semibold text-dark flex items-center gap-2">
            <Clock className="w-5 h-5 text-gold" />
            Scheduled Posts
          </h2>

          <div className="flex gap-1 bg-white/60 border border-gold/10 rounded-xl p-1">
            {(["all", "pending", "posted", "failed"] as const).map(f => (
              <button key={f} onClick={() => setFilter(f)}
                className={cn("flex-1 px-3 py-1.5 rounded-lg text-xs font-medium capitalize transition-all",
                  filter === f ? "bg-gold/10 text-gold" : "text-charcoal/50 hover:text-charcoal/70")}>
                {f}
              </button>
            ))}
          </div>

          <div className="space-y-2 max-h-[500px] overflow-y-auto pr-1">
            {loading ? (
              <div className="bg-white/80 border border-gold/10 rounded-xl p-12 text-center">
                <Loader2 className="w-8 h-8 animate-spin text-gold mx-auto mb-3" />
                <p className="text-sm text-charcoal/50">Loading scheduled posts...</p>
              </div>
            ) : filteredPosts.length === 0 ? (
              <div className="bg-white/80 border border-gold/10 rounded-xl p-12 text-center">
                <Clock className="w-8 h-8 text-charcoal/20 mx-auto mb-3" />
                <p className="text-sm text-charcoal/50">
                  {posts.length === 0
                    ? "No scheduled posts yet. Schedule content and it will show up here."
                    : `No ${filter} posts`}
                </p>
                {posts.length === 0 && (
                  <Link href="/dashboard" className="text-xs text-gold hover:underline mt-2 inline-block">Create content</Link>
                )}
              </div>
            ) : (
              filteredPosts.map(post => {
                const isSelected = selectedPostId === post.id;
                const meta = PLATFORM_META[post.platform];
                const state = postState(post);
                return (
                  <button key={post.id} onClick={() => selectPost(post)}
                    className={cn(
                      "w-full text-left p-4 rounded-xl border transition-all duration-200",
                      isSelected
                        ? "border-gold/30 bg-gold/5 shadow-sm"
                        : "border-gray-100 bg-white/60 hover:border-gold/20 hover:bg-white"
                    )}>
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-medium text-gold">{meta?.name || post.platform}</span>
                      <span className={cn(
                        "text-[10px] px-1.5 py-0.5 rounded-full font-medium",
                        state === "posted" ? "bg-emerald-100 text-emerald-700" :
                        state === "publishing" ? "bg-amber-100 text-amber-700" :
                        state === "failed" ? "bg-red-100 text-red-700" :
                        "bg-gray-100 text-gray-600"
                      )}>{state}</span>
                    </div>
                    <p className="text-sm text-dark/80 line-clamp-2">{post.caption || "No caption"}</p>
                    <div className="flex items-center gap-2 mt-2">
                      <span className="text-sm">{meta?.icon || "📱"}</span>
                      <span className="text-[10px] text-charcoal/40 ml-auto">{formatTime(post.scheduledAt)}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Detail */}
        <div className="lg:col-span-2">
          {!selectedPost ? (
            <div className="bg-white/80 border border-gold/10 rounded-2xl p-16 text-center">
              <div className="w-16 h-16 mx-auto rounded-2xl bg-gold/10 flex items-center justify-center mb-4">
                <Eye className="w-8 h-8 text-gold/40" />
              </div>
              <h3 className="text-lg font-semibold text-dark/50 mb-2">Select a post</h3>
              <p className="text-sm text-charcoal/50 max-w-sm mx-auto">
                Choose a scheduled post to publish it across your platforms and see what each one reports back.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Content */}
              <div className="bg-white/80 backdrop-blur-md border border-gold/10 rounded-2xl p-6">
                <div className="flex items-start justify-between mb-4">
                  <div>
                    <span className="text-xs text-gold font-medium">{PLATFORM_META[selectedPost.platform]?.name || selectedPost.platform}</span>
                    <h3 className="text-lg font-semibold text-dark mt-1">{selectedPost.caption || "No caption"}</h3>
                  </div>
                  <span className="text-xs text-charcoal/50">{formatTime(selectedPost.scheduledAt)}</span>
                </div>
                {selectedPost.hashtags && (
                  <p className="text-xs text-gold/80 mb-3">{selectedPost.hashtags}</p>
                )}
                {selectedPost.serverError && (
                  <p className="text-xs text-red-600 mb-3">Last attempt: {selectedPost.serverError}</p>
                )}

                <button onClick={() => setShowPreview(!showPreview)}
                  className="flex items-center gap-2 text-xs text-gold hover:text-gold/80 transition-colors mb-3">
                  <ImageIcon className="w-4 h-4" />
                  {showPreview ? "Hide Preview" : "Show Preview"}
                </button>

                {showPreview && (
                  <div className="aspect-video rounded-xl bg-gray-100 border border-gray-200 flex items-center justify-center overflow-hidden">
                    {mediaUrls[selectedPost.id] ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={mediaUrls[selectedPost.id]} alt="Media preview" className="max-h-full max-w-full object-contain" />
                    ) : (
                      <div className="text-center">
                        <Video className="w-10 h-10 text-gray-300 mx-auto mb-2" />
                        <span className="text-xs text-gray-400">No media attached</span>
                      </div>
                    )}
                  </div>
                )}

                <div className="mt-4">
                  <label className="text-xs font-medium text-dark/70 flex items-center gap-1.5 mb-1.5">
                    <Link2 className="w-3.5 h-3.5" /> Media URL (optional — TikTok, Instagram and YouTube need one)
                  </label>
                  <input
                    type="url"
                    value={mediaUrls[selectedPost.id] || ""}
                    onChange={e => setMediaUrls(prev => ({ ...prev, [selectedPost.id]: e.target.value }))}
                    placeholder="https://.../video.mp4"
                    className="w-full px-3 py-2 text-sm rounded-lg border border-gray-200 bg-white/70 focus:outline-none focus:border-gold/40"
                  />
                </div>
              </div>

              {/* Platform selection */}
              <div className="bg-white/80 backdrop-blur-md border border-gold/10 rounded-2xl p-6">
                <h3 className="text-sm font-semibold text-dark/70 mb-3">Select Platforms</h3>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {PLATFORM_IDS.map(id => {
                    const meta = PLATFORM_META[id];
                    const isSelected = selectedPlatforms.has(id);
                    const isConnected = !!accounts.find(a => a.id === id)?.connected;
                    const perPlat = outcomes[selectedPost.id]?.[id];
                    return (
                      <button key={id} onClick={() => !isPublishing && togglePlatform(id)}
                        disabled={isPublishing}
                        className={cn(
                          "p-3 rounded-xl border text-left transition-all duration-200",
                          isSelected ? cn(meta.bgClass, "ring-1 ring-gold/30") : "border-gray-100 bg-white/50 hover:border-gray-200",
                          isPublishing && "opacity-60 cursor-not-allowed"
                        )}>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-lg">{meta.icon}</span>
                          {perPlat?.status === "published" && <Check className="w-4 h-4 text-emerald-500" />}
                          {perPlat?.status === "publishing" && <Loader2 className="w-4 h-4 text-amber-500 animate-spin" />}
                          {perPlat?.status === "failed" && <X className="w-4 h-4 text-red-500" />}
                          {perPlat?.status === "not_connected" && <AlertCircle className="w-4 h-4 text-amber-500" />}
                        </div>
                        <div className="text-xs font-medium text-dark/80">{meta.name}</div>
                        {accountsLoaded && !isConnected && (
                          <div className="text-[10px] text-charcoal/40 mt-0.5">Not connected</div>
                        )}
                      </button>
                    );
                  })}
                </div>
                {accountsLoaded && connectedCount === 0 && (
                  <p className="text-xs text-charcoal/50 text-center py-3">
                    No accounts connected yet — <Link href="/dashboard/connections" className="text-gold hover:underline">connect one</Link> to publish.
                  </p>
                )}
              </div>

              {/* Real per-platform results */}
              {outcomes[selectedPost.id] && Object.keys(outcomes[selectedPost.id]).length > 0 && (
                <div className="bg-white/80 backdrop-blur-md border border-gold/10 rounded-2xl p-6">
                  <h3 className="text-sm font-semibold text-dark/70 mb-3">Publish Result</h3>
                  <div className="space-y-2">
                    {Object.entries(outcomes[selectedPost.id]).map(([id, o]) => {
                      const meta = PLATFORM_META[id] || { name: id, icon: "📱" };
                      return (
                        <div key={id} className="flex items-center justify-between p-3 rounded-lg bg-gray-50 border border-gray-100">
                          <div className="flex items-center gap-3 min-w-0">
                            <span className="text-lg">{meta.icon}</span>
                            <div className="min-w-0">
                              <div className="text-sm text-dark/80">{meta.name}</div>
                              {o.status === "published" && o.url && (
                                <a href={o.url} target="_blank" rel="noopener noreferrer"
                                  className="text-xs text-gold hover:underline flex items-center gap-1 truncate">
                                  View post <ExternalLink className="w-3 h-3 shrink-0" />
                                </a>
                              )}
                              {o.status === "published" && !o.url && (
                                <div className="text-xs text-emerald-600">Published (no post URL returned)</div>
                              )}
                              {o.status === "failed" && (
                                <div className="text-xs text-red-600 break-words">{o.reason || "Publishing failed."}</div>
                              )}
                              {o.status === "not_connected" && (
                                <div className="text-xs text-amber-700 break-words">
                                  Not connected — <Link href="/dashboard/connections" className="underline">connect {meta.name}</Link>
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="shrink-0 ml-3">
                            {o.status === "publishing" && <Loader2 className="w-5 h-5 text-amber-500 animate-spin" />}
                            {o.status === "published" && <Check className="w-5 h-5 text-emerald-500" />}
                            {o.status === "failed" && <X className="w-5 h-5 text-red-500" />}
                            {o.status === "not_connected" && <AlertCircle className="w-5 h-5 text-amber-500" />}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <Button variant="glow" size="lg" className="w-full" onClick={publishSelected}
                disabled={isPublishing || selectedPlatforms.size === 0}>
                {isPublishing && !isPublishAll ? (
                  <><Loader2 className="w-5 h-5 mr-2 animate-spin" />
                    Publishing to {selectedPlatforms.size} platform{selectedPlatforms.size > 1 ? "s" : ""}...</>
                ) : (
                  <><Send className="w-5 h-5 mr-2" />
                    Publish to {selectedPlatforms.size} Platform{selectedPlatforms.size !== 1 ? "s" : ""}</>
                )}
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
