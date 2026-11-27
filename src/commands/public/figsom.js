import fs from "fs";
import { downloadMediaMessage, getContentType } from "baileys";
import { getBotConfig } from "../../config/botConfig.js";
import { incrementStat } from "../../features/progress/progressStore.js";
import { checkAchievements } from "../../features/achievements/achievementsHandler.js";
import { sendVideoAsSoundSticker } from "../../services/soundSticker.js";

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
    const context = msg.message?.extendedTextMessage?.contextInfo;
    if (!context?.quotedMessage) {
        return { content: unwrapMessage(msg.message), key: msg.key };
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

export default {
    name: "figsom",
    aliases: ["fs", "som"],
    description: "Cria uma figurinha animada com o áudio original do vídeo (até 10s)",
    usage: "(envie com um vídeo ou responda a um vídeo)",

    async run({ sock, msg }) {
        const jid = msg.key.remoteJid;
        const { content, key } = getMediaSource(msg);
        const mediaType = getContentType(content || {});
        if (mediaType !== "videoMessage") {
            await sock.sendMessage(jid, {
                text: "🔊 Para criar uma figurinha com som, envie um vídeo com o comando ou responda a um vídeo com !figsom."
            }, { quoted: msg });
            return;
        }

        const video = content.videoMessage;
        const seconds = Number(video?.seconds || 10);
        let mediaBuffer;
        try {
            await sock.sendMessage(jid, { react: { text: "⏳", key: msg.key } });

            mediaBuffer = await downloadMediaMessage(
                { key, message: content },
                "buffer",
                {},
                { reuploadRequest: sock.updateMediaMessage }
            );

            if (!Buffer.isBuffer(mediaBuffer) || mediaBuffer.length === 0) {
                throw new Error("A mídia foi baixada vazia.");
            }

            if (mediaBuffer.length > 16 * 1024 * 1024) {
                throw new Error("O v�deo passa de 16 MB.");
            }

            const metadata = {
                username: msg.pushName || getBotConfig().botName || "GARTHV4",
                botName: "GARTHV4"
            };

            await sendVideoAsSoundSticker(sock, jid, mediaBuffer, seconds, metadata, msg);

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
            let response = "❌ Não consegui criar a figurinha com som. Tente outro vídeo.";
            if (/16 MB/i.test(details)) {
                response = "? O video precisa ter no maximo 16 MB.";
            } else if (/does not contain any stream|matches no streams|Stream map|audio/i.test(details)) {
                response = "❌ Não encontrei áudio nesse vídeo. Envie um vídeo que tenha som.";
            } else if (/No valid media URL or directPath/i.test(details)) {
                response = "❌ Não consegui recuperar essa mídia. Tente encaminhar o vídeo normalmente.";
            } else if (/libwebp_anim|ffmpeg-static|FFmpeg/i.test(details)) {
                response = "❌ O FFmpeg deste ambiente não possui os recursos necessários para gerar a figurinha sonora.";
            } else if (/500 KB|pesado demais/i.test(details)) {
                response = "❌ O vídeo ficou muito pesado. Tente um trecho mais curto ou com menos movimento.";
            }

            await sock.sendMessage(jid, { text: response }, { quoted: msg }).catch(() => {});
            await sock.sendMessage(jid, {
                react: { text: "❌", key: msg.key }
            }).catch(() => {});
        }
    }
};
