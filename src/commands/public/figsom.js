import { downloadMediaMessage, getContentType } from "baileys";
import { getBotConfig } from "../../config/botConfig.js";
import { incrementStat } from "../../features/progress/progressStore.js";
import { checkAchievements } from "../../features/achievements/achievementsHandler.js";
import { sendVideoAsSoundSticker } from "../../services/soundSticker.js";
import { downloadLinkedVideo, findVideoLink } from "../../services/soundStickerLinks.js";

const MAX_INPUT_BYTES = 80 * 1024 * 1024;

function parseStartTime(text = "") {
    const match = /^\s*(\d{1,3}:\d{2}(?::\d{2})?)\s+/.exec(String(text));
    if (!match) return { seconds: undefined, text: String(text) };

    const parts = match[1].split(":").map(Number);
    const seconds = parts.length === 3
        ? parts[0] * 3600 + parts[1] * 60 + parts[2]
        : parts[0] * 60 + parts[1];

    return { seconds, text: String(text).slice(match[0].length) };
}

function unwrapMessage(message) {
    let current = message;
    for (let depth = 0; depth < 8 && current; depth += 1) {
        const wrapped =
            current.ephemeralMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message ||
            current.viewOnceMessageV2Extension?.message;
        if (!wrapped) break;
        current = wrapped;
    }
    return current;
}

function getMediaSource(msg) {
    const message = unwrapMessage(msg.message);
    const context = message?.extendedTextMessage?.contextInfo ||
        message?.imageMessage?.contextInfo ||
        message?.videoMessage?.contextInfo;
    if (!context?.quotedMessage) {
        return { content: message, key: msg.key };
    }

    return {
        content: unwrapMessage(context.quotedMessage),
        key: {
            remoteJid: msg.key.remoteJid,
            id: context.stanzaId,
            participant: context.participant,
            fromMe: false
        }
    };
}

function getMessageText(message) {
    const content = unwrapMessage(message);
    return content?.conversation ||
        content?.extendedTextMessage?.text ||
        content?.imageMessage?.caption ||
        content?.videoMessage?.caption ||
        "";
}

export default {
    name: "figsom",
    aliases: ["fs", "som"],
    description: "Cria figurinha animada com som a partir de vídeo ou link",
    usage: "[0:42] <link do TikTok, Instagram ou YouTube> (ou responda a um vídeo)",

    async run({ sock, msg, args = [] }) {
        const jid = msg.key.remoteJid;
        const { content, key } = getMediaSource(msg);

        const commandText = args.join(" ");
        const parsedTime = parseStartTime(commandText);
        const linkText = [
            parsedTime.text,
            getMessageText(msg.message),
            getMessageText(content)
        ].filter(Boolean).join(" ");
        const foundLink = findVideoLink(linkText);

        const mediaType = getContentType(content || {});
        const isAttachedVideo = mediaType === "videoMessage";

        if (!foundLink && !isAttachedVideo) {
            await sock.sendMessage(jid, {
                text: "🔊 Envie um vídeo com !figsom, responda a um vídeo ou use !som [início] <link>. Exemplo: !som 0:42 https://youtu.be/..."
            }, { quoted: msg });
            return;
        }

        let mediaBuffer;
        let seconds = 10;
        let startSeconds = 0;
        let sourceTitle = "";

        try {
            await sock.sendMessage(jid, { react: { text: "⏳", key: msg.key } });

            if (foundLink) {
                await sock.sendMessage(jid, {
                    text: `🔎 Link ${foundLink.platform} identificado. Baixando e preparando a figurinha sonora...`
                }, { quoted: msg });

                const downloaded = await downloadLinkedVideo(foundLink.url);
                mediaBuffer = downloaded.buffer;
                startSeconds = parsedTime.seconds ?? downloaded.startSeconds ?? 0;
                sourceTitle = downloaded.title || sourceTitle;
            } else {
                const video = content.videoMessage;
                seconds = Number(video?.seconds || 10);

                mediaBuffer = await downloadMediaMessage(
                    { key, message: content },
                    "buffer",
                    {},
                    { reuploadRequest: sock.updateMediaMessage }
                );
            }

            if (!Buffer.isBuffer(mediaBuffer) || mediaBuffer.length === 0) {
                throw new Error("O download retornou um vídeo vazio.");
            }

            if (mediaBuffer.length > MAX_INPUT_BYTES) {
                throw new Error("O vídeo original ultrapassa 80 MB. Envie um arquivo menor ou use um link de uma versão reduzida.");
            }

            const metadata = {
                username: msg.pushName || getBotConfig().botName || "GARTHV4",
                botName: "GARTHV4"
            };

            await sendVideoAsSoundSticker(
                sock,
                jid,
                mediaBuffer,
                seconds,
                metadata,
                msg,
                startSeconds
            );

            await sock.sendMessage(jid, {
                react: { text: "🔊", key: msg.key }
            });

            incrementStat(jid, msg.key.participant || jid, "stickers");
            await checkAchievements({
                sock,
                groupId: jid,
                user: msg.key.participant || jid,
                type: "sticker_create",
                quoted: msg,
                pushName: msg.pushName
            });
        } catch (error) {
            console.error("Erro no comando figsom:", error);

            const details = String(error?.message || "");
            let response = "❌ Não consegui criar a figurinha com som. Tente outro vídeo ou link.";

            if (/80 MB/i.test(details)) {
                response = "❌ O vídeo original ultrapassa 80 MB. Tente uma versão menor.";
            } else if (/não contém vídeo|não contém vídeo|só tem fotos|post de fotos/i.test(details)) {
                response = `❌ ${details}`;
            } else if (/Não foi possível reduzir|500 KB|pesado demais/i.test(details)) {
                response = "❌ Mesmo após a compressão automática, o vídeo ficou grande demais. Tente um trecho mais curto.";
            } else if (/No valid media URL or directPath/i.test(details)) {
                response = "❌ Não consegui recuperar essa mídia. Tente encaminhar o vídeo normalmente.";
            } else if (/does not contain any stream|matches no streams|Stream map|does not contain.*audio/i.test(details)) {
                response = "❌ Não encontrei áudio nesse vídeo. Envie um vídeo que tenha som.";
            } else if (/HTTP \d+|Link não reconhecido|TikTok|Instagram|YouTube|publicação/i.test(details)) {
                response = `❌ Não consegui baixar esse link: ${details}`;
            } else if (/libwebp_anim|ffmpeg-static|FFmpeg/i.test(details)) {
                response = "❌ O FFmpeg deste ambiente não possui os recursos necessários para gerar a figurinha sonora.";
            }

            await sock.sendMessage(jid, { text: response }, { quoted: msg }).catch(() => {});
            await sock.sendMessage(jid, {
                react: { text: "❌", key: msg.key }
            }).catch(() => {});
        }
    }
};
