"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Send, CheckCircle2, Loader2, ArrowLeft, XCircle, AlertCircle, Link2,
} from "lucide-react";

// Platform metadata mirrors the ids accepted by /api/publish/batch
// (src/lib/services/social-connections.ts → PLATFORMS).
const PLATFORM_META: Record<string, { name: string; icon: string }> = {
  tiktok: { name: "TikTok", icon: "🎵" },
  instagram: { name: "Instagram", icon: "📸" },
  facebook: { name: "Facebook", icon: "📘" },
  youtube: { name: "YouTube", icon: "▶️" },
  linkedin: { name: "LinkedIn", icon: "💼" },
  snapchat: { name: "Snapchat", icon: "👻" },
  pinterest: { name: "Pinterest", icon: "📌" },
  twitter: { name: "X (Twitter)", icon: "🐦" },
};
const PLATFORM_IDS = Object.keys(PLATFORM_META);

const ALIASES: Record<string, string> = {
  x: "twitter",
  twitter: "twitter",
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

type Outcome = {
  platform: string;
  status: "published" | "failed" | "not_connected";
  url?: string;
  reason?: string;
};

type BatchResult = {
  platform: string;
  success: boolean;
  postUrl?: string;
  error?: string;
  code?: string;
};

function toOutcome(r: BatchResult): Outcome {
  const platform = normalizePlatform(r.platform);
  if (r.success) return { platform, status: "published", url: r.postUrl };
  if (r.code === "NO_TOKEN") {
    return { platform, status: "not_connected", reason: r.error || `${PLATFORM_META[platform]?.name || platform} is not connected.` };
  }
  return { platform, status: "failed", reason: r.error || "Publishing failed." };
}

export default function PublishPage() {
  const [content, setContent] = useState("");
  const [mediaUrl, setMediaUrl] = useState("");
  const [selectedPlatforms, setSelectedPlatforms] = useState<string[]>(["instagram"]);
  const [connected, setConnected] = useState<Record<string, boolean>>({});
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [banner, setBanner] = useState<{ type: "error" | "info"; message: string } | null>(null);

  // Real connection state — replaces the hardcoded account list.
  const loadAccounts = useCallback(async () => {
    try {
      const res = await fetch("/api/social/platforms", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) throw new Error(json?.message || `Failed (${res.status})`);
      const map: Record<string, boolean> = {};
      for (const p of json.platforms || []) map[normalizePlatform(p.id)] = !!p.connected;
      setConnected(map);
    } catch {
      // Not signed in or the endpoint is unavailable: nothing is connected
      // as far as we know, and the batch call will say so per platform.
      setConnected({});
    } finally {
      setAccountsLoaded(true);
    }
  }, []);

  useEffect(() => { loadAccounts(); }, [loadAccounts]);

  const togglePlatform = (id: string) => {
    setSelectedPlatforms(prev => prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id]);
  };

  const handlePublish = async () => {
    const platforms = selectedPlatforms.filter(p => PLATFORM_IDS.includes(p));
    if (!content.trim() || platforms.length === 0) return;

    setPublishing(true);
    setBanner(null);
    setOutcomes([]);

    const media = mediaUrl.trim();
    const contentPerPlatform: Record<string, { caption: string; mediaUrls: string[]; hashtags: string[] }> = {};
    for (const p of platforms) {
      contentPerPlatform[p] = { caption: content, mediaUrls: media ? [media] : [], hashtags: [] };
    }

    try {
      const res = await fetch("/api/publish/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platforms, contentPerPlatform }),
      });
      const json = await res.json().catch(() => null);

      if (!res.ok) {
        const message = json?.message || json?.error || `Publish request failed (${res.status}).`;
        setBanner({ type: "error", message: res.status === 401 ? "Sign in to publish — no session found." : message });
        setOutcomes(platforms.map(p => ({ platform: p, status: "failed" as const, reason: message })));
        return;
      }

      const results: BatchResult[] = Array.isArray(json?.results) ? json.results : [];
      const byPlatform: Record<string, BatchResult> = {};
      for (const r of results) byPlatform[normalizePlatform(r.platform)] = r;
      const mapped: Outcome[] = platforms.map(p => {
        const r = byPlatform[p];
        return r ? toOutcome(r) : { platform: p, status: "failed" as const, reason: "No result returned for this platform." };
      });
      setOutcomes(mapped);

      const publishedCount = mapped.filter(o => o.status === "published").length;
      if (publishedCount === 0) {
        setBanner({ type: "error", message: `Nothing was published — 0 of ${mapped.length} platforms succeeded.` });
      } else if (publishedCount < mapped.length) {
        setBanner({ type: "info", message: `Published to ${publishedCount} of ${mapped.length} platforms. See the per-platform result below.` });
      } else {
        setBanner({ type: "info", message: `Published to all ${mapped.length} platforms.` });
      }
    } catch (err: any) {
      const message = err?.message || "Publish request failed.";
      setBanner({ type: "error", message });
      setOutcomes(platforms.map(p => ({ platform: p, status: "failed" as const, reason: message })));
    } finally {
      setPublishing(false);
    }
  };

  const allConnected = accountsLoaded && PLATFORM_IDS.every(id => connected[id]);

  return (
    <div className="min-h-screen bg-[#12121a] text-white">
      <header className="fixed top-0 left-0 right-0 z-50 backdrop-blur-xl border-b border-[#1e1e2a] px-6 py-3 flex items-center justify-between">
        <Link href="/dashboard" className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#c9a96e] to-[#d4b87a] flex items-center justify-center">
            <span className="text-sm font-black text-[#12121a]">OP</span>
          </div>
          <span className="font-bold text-white text-sm">Publish</span>
        </Link>
        <Link href="/dashboard"><Button variant="outline" size="sm"><ArrowLeft className="h-4 w-4 mr-1" /> Dashboard</Button></Link>
      </header>
      <main className="pt-28 pb-24 px-6 max-w-3xl mx-auto">
        <div className="bg-[#0a0a0f]/40 border border-[#1e1e2a] rounded-2xl p-8 space-y-6">
          <h1 className="text-2xl font-bold text-white" style={{ fontFamily: "'Playfair Display', Georgia, serif" }}>
            <Send className="h-6 w-6 text-[#c9a96e] inline mr-3" />Cross-Platform Publish
          </h1>

          {banner && (
            <div className={`flex items-start gap-2 rounded-xl border p-3 text-sm ${
              banner.type === "error"
                ? "bg-red-500/10 border-red-500/30 text-red-300"
                : "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
            }`}>
              {banner.type === "error"
                ? <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
                : <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />}
              <span>{banner.message}</span>
            </div>
          )}

          <div>
            <label className="text-sm font-bold text-slate-300 mb-2 block">Content</label>
            <Textarea value={content} onChange={e => setContent(e.target.value)}
              placeholder="Write your post content..."
              className="min-h-[100px] bg-[#12121a] border-[#1e1e2a] focus:border-[#c9a96e]/50" />
          </div>

          <div>
            <label className="text-sm font-bold text-slate-300 mb-2 block">
              Media URL <span className="font-normal text-slate-500">(optional — required by TikTok, Instagram, YouTube)</span>
            </label>
            <Input value={mediaUrl} onChange={e => setMediaUrl(e.target.value)}
              placeholder="https://.../video.mp4"
              className="bg-[#12121a] border-[#1e1e2a] focus:border-[#c9a96e]/50" />
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-sm font-bold text-slate-300">Platforms</label>
              <Link href="/dashboard/connections" className="text-xs text-[#c9a96e] hover:underline">Manage connections</Link>
            </div>
            <div className="flex flex-wrap gap-2">
              {PLATFORM_IDS.map(id => {
                const meta = PLATFORM_META[id];
                const isConnected = !!connected[id];
                const isSelected = selectedPlatforms.includes(id);
                return (
                  <button key={id} onClick={() => togglePlatform(id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all ${
                      isSelected
                        ? "bg-[#c9a96e]/10 border-[#c9a96e]/30 text-[#c9a96e]"
                        : "bg-[#12121a] border-[#1e1e2a] text-slate-500"
                    }`}>
                    {meta.icon} {meta.name}
                    {accountsLoaded && !isConnected && (
                      <span className="ml-1.5 text-[10px] font-normal text-slate-500">not connected</span>
                    )}
                  </button>
                );
              })}
            </div>
            {accountsLoaded && !allConnected && (
              <p className="mt-2 text-xs text-slate-500">
                Platforms marked “not connected” will report back as not connected until you link an account.
              </p>
            )}
          </div>

          <Button onClick={handlePublish} disabled={publishing || !content.trim() || selectedPlatforms.length === 0}
            className="w-full py-4 text-sm font-bold bg-gradient-to-r from-[#c9a96e] to-[#d4b87a] text-[#12121a] rounded-xl shadow-lg shadow-[#c9a96e]/20 disabled:opacity-50">
            {publishing ? <><Loader2 className="h-5 w-5 animate-spin mr-2" /> Publishing...</>
            : <><Send className="h-5 w-5 mr-2" /> Publish Now</>}
          </Button>

          {outcomes.length > 0 && (
            <div className="bg-[#12121a] border border-[#1e1e2a] rounded-xl p-4 space-y-3">
              <h3 className="text-sm font-bold text-slate-300">Per-platform result</h3>
              {outcomes.map(o => {
                const meta = PLATFORM_META[o.platform] || { name: o.platform, icon: "📱" };
                return (
                  <div key={o.platform} className="flex items-start gap-3 text-sm">
                    <span className="w-6 text-center">{meta.icon}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-slate-300">{meta.name}</span>
                        {o.status === "published" && (
                          <span className="flex items-center gap-1 text-emerald-400"><CheckCircle2 className="h-3.5 w-3.5" /> Published</span>
                        )}
                        {o.status === "failed" && (
                          <span className="flex items-center gap-1 text-red-400"><XCircle className="h-3.5 w-3.5" /> Failed</span>
                        )}
                        {o.status === "not_connected" && (
                          <span className="flex items-center gap-1 text-amber-400"><AlertCircle className="h-3.5 w-3.5" /> Not connected</span>
                        )}
                      </div>
                      {o.status === "published" && (
                        o.url
                          ? <a href={o.url} target="_blank" rel="noopener noreferrer"
                              className="text-xs text-[#c9a96e] hover:underline inline-flex items-center gap-1 mt-0.5">
                              <Link2 className="h-3 w-3" /> {o.url}
                            </a>
                          : <p className="text-xs text-slate-500 mt-0.5">Published, but the platform returned no post URL.</p>
                      )}
                      {o.status === "failed" && o.reason && (
                        <p className="text-xs text-red-300/80 mt-0.5 break-words">{o.reason}</p>
                      )}
                      {o.status === "not_connected" && (
                        <p className="text-xs text-amber-300/80 mt-0.5 break-words">
                          {o.reason}{" "}
                          <Link href="/dashboard/connections" className="underline">Connect {meta.name}</Link>
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>
      <footer className="border-t border-[#1e1e2a] py-8 px-6 text-center text-sm text-slate-500">
        <p>&copy; 2026 Aura Haven Tech. All rights reserved.</p>
      </footer>
    </div>
  );
}
