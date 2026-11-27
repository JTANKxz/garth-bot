import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import shan from "shan-server";
import { instagramGetUrl } from "instagram-url-direct";
import { downloadYoutubeVideo } from "./youtubeScraper.js";

const { ShAnTikdl } = shan;
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";

const PATTERNS = [
    ["tiktok", /https?:\/\/(?:[a-z0-9-]+\.)?tiktok\.com\/[^\s]+/i],
    ["instagram", /https?:\/\/(?:www\.)?(?:instagram\.com|instagr\.am)\/(?:[^\s/]+\/)?(?:reels?|p|tv)\/[^\s]+/i],
    ["youtube", /https?:\/\/(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?[^\s]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)[^\s]+/i]
];

export function findVideoLink(text = "") {
    let best;
    for (const [platform, pattern] of PATTERNS) {
        const match = pattern.exec(String(text));
        if (match && (!best || match.index < best.index)) {
            best = {
                platform,
                url: match[0].replace(/[)\].,!?>]+$/, ""),
                index: match.index
            };
        }
    }
    return best ? { platform: best.platform, url: best.url } : undefined;
}

export function getYoutubeStart(url) {
    const value = /[?&#](?:t|start)=([\dhms]+)/i.exec(url)?.[1]?.toLowerCase();
    if (!value) return 0;
    if (/^\d+s?$/.test(value)) return Number(value.replace("s", ""));
    const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
    if (!match) return 0;
    return Number(match[1] || 0) * 3600 +
        Number(match[2] || 0) * 60 +
        Number(match[3] || 0);
}

function normalizeMediaUrl(value) {
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
        return value.url || value.play || value.playAddr || value.download_url || value.src;
    }
    return undefined;
}

async function fetchVideo(url, headers = {}) {
    const response = await fetch(url, {
        headers: { "User-Agent": UA, ...headers },
        redirect: "follow",
        signal: AbortSignal.timeout(90_000)
    });

    if (!response.ok) {
        throw new Error(`Falha ao baixar o vídeo (HTTP ${response.status}).`);
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("application/json")) {
        throw new Error("A plataforma retornou uma página em vez do arquivo de vídeo.");
    }

    const declaredSize = Number(response.headers.get("content-length") || 0);
    if (declaredSize > MAX_DOWNLOAD_BYTES) {
        throw new Error("O vídeo original ultrapassa 80 MB. Envie um link de uma versão menor.");
    }

    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
        total += chunk.length;
        if (total > MAX_DOWNLOAD_BYTES) {
            throw new Error("O vídeo original ultrapassa 80 MB. Envie um link de uma versão menor.");
        }
        chunks.push(Buffer.from(chunk));
    }

    const buffer = Buffer.concat(chunks, total);
    if (!buffer.length) throw new Error("O download retornou um arquivo vazio.");
    return buffer;
}

async function downloadTikTok(url) {
    const data = await ShAnTikdl(url, "GARTHV4");
    if (!data || data.status !== "success" || !data.ShAn) {
        throw new Error("O TikTok não retornou um vídeo disponível.");
    }

    const candidates = Array.isArray(data.ShAn) ? data.ShAn : [data.ShAn];
    const videoUrl = candidates.map(normalizeMediaUrl).find(Boolean);
    if (!videoUrl) throw new Error("Não encontrei o arquivo de vídeo do TikTok.");

    const buffer = await fetchVideo(videoUrl, { Referer: "https://www.tiktok.com/" });
    return { buffer, title: data.title || data.desc || "TikTok" };
}

async function downloadInstagram(url) {
    const data = await instagramGetUrl(url, { retries: 1, delay: 500 });
    const details = data?.media_details || [];
    const videos = details
        .filter(item => item.type === "video")
        .map(item => normalizeMediaUrl(item.url))
        .filter(Boolean);

    if (!videos.length) {
        if (details.length) throw new Error("Essa publicação do Instagram não contém vídeo.");
        throw new Error("Não consegui encontrar um vídeo nessa publicação do Instagram.");
    }

    const buffer = await fetchVideo(videos[0], { Referer: "https://www.instagram.com/" });
    return { buffer, title: data.post_info?.caption || "Instagram" };
}

async function downloadYouTube(url) {
    const dir = await mkdtemp(path.join(tmpdir(), "garth-youtube-"));
    const output = path.join(dir, `${randomBytes(6).toString("hex")}.mp4`);

    try {
        const metadata = await downloadYoutubeVideo(url, output);
        const info = await stat(output);
        if (info.size > MAX_DOWNLOAD_BYTES) {
            throw new Error("O vídeo do YouTube ultrapassa 80 MB. Tente um vídeo menor.");
        }
        const buffer = await readFile(output);
        return {
            buffer,
            title: metadata?.title || metadata?.name || "YouTube",
            startSeconds: getYoutubeStart(url)
        };
    } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
}

export async function downloadLinkedVideo(link) {
    const found = findVideoLink(link);
    if (!found) {
        throw new Error("Link não reconhecido. Envie um link do TikTok, Instagram ou YouTube.");
    }

    let result;
    if (found.platform === "tiktok") result = await downloadTikTok(found.url);
    else if (found.platform === "instagram") result = await downloadInstagram(found.url);
    else result = await downloadYouTube(found.url);

    return {
        ...result,
        platform: found.platform,
        url: found.url,
        startSeconds: result.startSeconds || 0
    };
}
