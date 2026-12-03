
import fs from "fs";
import path from "path";
import yts from "yt-search";
import { RyndlClient } from "ryndl";
import { getGroupConfig } from "../../utils/groups.js";
import { getBotConfig } from "../../config/botConfig.js";

const client = new RyndlClient();

const cooldownPath = path.resolve("src/database/playCooldown.json");
const COOLDOWN_MS = 3 * 60 * 1000;

function loadCooldown() {
    if (!fs.existsSync(cooldownPath)) {
        fs.writeFileSync(cooldownPath, JSON.stringify({}, null, 2));
    }

    return JSON.parse(fs.readFileSync(cooldownPath, "utf8"));
}

function saveCooldown(db) {
    fs.writeFileSync(cooldownPath, JSON.stringify(db, null, 2));
}

function formatWait(ms) {
    const totalSec = Math.ceil(ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;

    if (min <= 0) return `${sec}s`;
    return sec === 0 ? `${min}min` : `${min}min ${sec}s`;
}

export default {
    name: "play",
    aliases: ["p", "msc", "musica", "musiquinha", "musga", "music", "mp3"],
    description: "Baixa música do YouTube e envia em áudio.",
    usage: "[nome da música]",
    category: "utils",

    async run({ sock, msg, args }) {
        const jid = msg.key.remoteJid;
        const sender = msg.key.participant || msg.key.remoteJid;

        const gConfig = getGroupConfig(jid);
        const prefix = gConfig.prefix;
        const botConfig = getBotConfig();
        const botName = botConfig.botName || "BOT";

        const query = args.join(" ").trim();

        if (!query) {
            await sock.sendMessage(jid, {
                react: { text: "❌", key: msg.key }
            });

            return sock.sendMessage(
                jid,
                { text: `❗ Use: ${prefix}play [nome da música]` },
                { quoted: msg }
            );
        }

        // ===== COOLDOWN =====
        const isCreator = sender === botConfig.botCreator;

        let isVip = false;
        const luckyPath = path.resolve("src/database/lucky.json");

        if (fs.existsSync(luckyPath)) {
            try {
                const luckyDB = JSON.parse(fs.readFileSync(luckyPath, "utf8"));
                const user = luckyDB[jid]?.[sender];
                const vipUntil = user?.items?.vip_profile || 0;

                if (vipUntil > Date.now()) {
                    isVip = true;
                }
            } catch {}
        }

        const cdDB = loadCooldown();
        const now = Date.now();

        if (!isCreator && !isVip) {
            if (!cdDB[jid]) cdDB[jid] = {};
            if (!cdDB[jid][sender]) cdDB[jid][sender] = 0;

            const lastUse = cdDB[jid][sender];

            if (now - lastUse < COOLDOWN_MS) {
                const wait = COOLDOWN_MS - (now - lastUse);

                await sock.sendMessage(jid, {
                    react: { text: "⏳", key: msg.key }
                });

                return sock.sendMessage(
                    jid,
                    {
                        text: `⏳ Espere *${formatWait(wait)}* para usar *${prefix}play* novamente.`
                    },
                    { quoted: msg }
                );
            }

            cdDB[jid][sender] = now;
            saveCooldown(cdDB);
        }
        // ====================

        await sock.sendMessage(jid, {
            react: { text: "⏳", key: msg.key }
        });

        try {
            let videoUrl;
            let metadata = {};

            // ===== PESQUISA NO YOUTUBE =====
            if (query.startsWith("http")) {
                videoUrl = query;
            } else {
                const search = await yts(query);

                if (!search.videos.length) {
                    await sock.sendMessage(jid, {
                        react: { text: "❌", key: msg.key }
                    });

                    return sock.sendMessage(
                        jid,
                        { text: `❌ Nenhum resultado encontrado para "${query}".` },
                        { quoted: msg }
                    );
                }

                const first = search.videos[0];

                videoUrl = first.url;

                metadata = {
                    title: first.title,
                    duration: first.timestamp || "Desconhecido",
                    channel: first.author?.name || "Canal desconhecido",
                    views: first.views
                        ? `${first.views.toLocaleString()} visualizações`
                        : "Visualizações desconhecidas",
                    thumbnail: first.thumbnail
                };
            }

            await sock.sendMessage(jid, {
                react: { text: "🔄", key: msg.key }
            });

            // ===== DOWNLOAD PELO RYNDL =====
            console.log("[play] Solicitando MP3 ao RYNDL:", videoUrl);

            const result = await client.ytmp3(videoUrl);

            console.log("[play] Resposta do RYNDL:");
            console.dir(result, { depth: 3 });

            if (!result?.download) {
                throw new Error("RYNDL não retornou uma URL de download.");
            }

            // ===== BAIXAR O ARQUIVO =====
            console.log("[play] Baixando arquivo MP3...");

            const response = await fetch(result.download);

            if (!response.ok) {
                throw new Error(
                    `Falha ao baixar MP3: HTTP ${response.status}`
                );
            }

            const audioBuffer = Buffer.from(
                await response.arrayBuffer()
            );

            if (!audioBuffer.length) {
                throw new Error("O arquivo MP3 recebido está vazio.");
            }

            console.log(
                `[play] MP3 recebido: ${(audioBuffer.length / 1024 / 1024).toFixed(2)} MB`
            );

            // ===== MINIATURA =====
            let thumb = null;

            if (metadata.thumbnail) {
                try {
                    const res = await fetch(metadata.thumbnail);

                    if (res.ok) {
                        thumb = Buffer.from(await res.arrayBuffer());
                    }
                } catch (err) {
                    console.log("[play] Não foi possível obter a thumbnail:", err.message);
                }
            }

            // ===== LEGENDA =====
            const caption =
                `╔════ *${botName}* ════╗
> Título: ${metadata.title || result.title || "Desconhecido"}

> Duração: ${metadata.duration || "Desconhecida"}

> Canal: ${metadata.channel || "Desconhecido"}

> ${metadata.views || ""}

> Link: ${videoUrl}
╚═════════════════╝`;

            if (thumb) {
                await sock.sendMessage(
                    jid,
                    { image: thumb, caption },
                    { quoted: msg }
                );
            }

            // ===== ENVIAR ÁUDIO =====
            await sock.sendMessage(
                jid,
                {
                    audio: audioBuffer,
                    mimetype: "audio/mpeg",
                    ptt: false
                },
                { quoted: msg }
            );

            await sock.sendMessage(jid, {
                react: { text: "✅", key: msg.key }
            });

            console.log("[play] Música enviada com sucesso!");

        } catch (err) {
            console.error("[play] Erro ao processar música:", err);

            await sock.sendMessage(jid, {
                react: { text: "❌", key: msg.key }
            });

            await sock.sendMessage(
                jid,
                {
                    text: `❌ Erro ao baixar música.\n\n*Detalhes:* ${err.message}`
                },
                { quoted: msg }
            );
        }
    }
};
