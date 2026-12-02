import axios from "axios";
import { load } from "cheerio";

const BASE_URL = "https://www.myinstants.com";

export async function searchMyInstants(query) {
    const url = BASE_URL + "/pt/search/?name=" + encodeURIComponent(query);
    const { data: html } = await axios.get(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
        timeout: 10000
    });
    const $ = load(html);
    const results = [];
    $(".instant").each((_, el) => {
        const onclick = $(el).find("button.small-button").attr("onclick");
        if (!onclick) return;
        const match = onclick.match(/play\('([^']+\.mp3)'/);
        if (!match) return;
        results.push({
            title: $(el).find("a.instant-link").text().trim() || "Som sem nome",
            url: BASE_URL + match[1]
        });
    });
    return results;
}

export async function downloadMemeAudio(url) {
    const response = await axios.get(url, {
        responseType: "arraybuffer",
        timeout: 30000,
        maxContentLength: 12 * 1024 * 1024,
        maxBodyLength: 12 * 1024 * 1024
    });
    const audio = Buffer.from(response.data);
    if (!audio.length) throw new Error("O áudio encontrado no MyInstants está vazio.");
    if (audio.length > 12 * 1024 * 1024) throw new Error("O áudio do meme ultrapassa 12 MB.");
    return audio;
}