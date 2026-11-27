import { incrementStat } from "../../features/progress/progressStore.js";
import { checkAchievements } from "../../features/achievements/achievementsHandler.js";

import fs from "fs";
import path from "path";
import { tmpdir } from "os";
import { randomBytes } from "crypto";
import { downloadMediaMessage, getContentType } from "baileys";
import {
    processStaticSticker,
    processAnimatedStickerFromVideo
} from "../../services/sticker.js";
import { getBotConfig } from "../../config/botConfig.js";

function unwrapMessage(message) {
    let current = message;

    // Mensagens podem vir encapsuladas em mais de um wrapper.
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

function getQuotedMediaMessage(msg) {
    const context = msg.message?.extendedTextMessage?.contextInfo;
    const quoted = context?.quotedMessage;

    if (!quoted) {
        return {
            content: unwrapMessage(msg.message),
            key: msg.key,
            isQuoted: false
        };
    }

    // O quotedMessage não é um WAMessage completo. Reconstituímos a key
    // usando os identificadores de contextInfo para permitir reupload.
    const key = {
        remoteJid: msg.key.remoteJid,
        id: context.stanzaId,
        participant: context.participant,
        fromMe: false
    };

    return {
        content: unwrapMessage(quoted),
        key,
        isQuoted: true
    };
}

export default {
    name: "tofig",
    aliases: ["f", "s", "fig", "figurinha", "skank"],
    description: "Cria figurinhas de imagem, GIF ou vídeo (máx 10s)",
    usage: "[nome do pack/autor]",

    async run({ sock, msg, args }) {
        const jid = msg.key.remoteJid;
        const groupId = jid;
        const user = msg.key.participant || jid;

        const { content: webMessage, key: mediaKey } = getQuotedMediaMessage(msg);

        if (!webMessage) {
            await sock.sendMessage(
                jid,
                { text: "❌ Marque ou responda uma imagem, GIF ou vídeo!" },
                { quoted: msg }
            );
            return;
        }

        const mediaType = getContentType(webMessage);
        const isImage = mediaType === "imageMessage";
        const isVideo = mediaType === "videoMessage";

        if (!isImage && !isVideo) {
            await sock.sendMessage(
                jid,
                { text: "❌ Marque ou responda uma imagem, GIF ou vídeo!" },
                { quoted: msg }
            );
            return;
        }

        const media = webMessage[mediaType];
        const seconds = Number(media?.seconds || 0);

        if (isVideo && seconds > 10) {
            await sock.sendMessage(
                jid,
                { text: "❌ O vídeo precisa ter até 10 segundos!" },
                { quoted: msg }
            );
            return;
        }

        const [packArg, authorArg] = args
            .join(" ")
            .split("/")
            .map(value => value?.trim());

        const metadata = {
            username: packArg || msg.pushName || getBotConfig().botName,
            botName: authorArg || ""
        };

        let originalPath = null;
        let stickerPath = null;

        try {
            // downloadMediaMessage aceita o WAMessage reconstruído e permite
            // que o Baileys solicite o reenvio da mídia quando URL/directPath
            // não estiverem presentes no objeto citado.
            const mediaBuffer = await downloadMediaMessage(
                {
                    key: mediaKey,
                    message: webMessage
                },
                "buffer",
                {},
                {
                    reuploadRequest: sock.updateMediaMessage
                }
            );

            if (!Buffer.isBuffer(mediaBuffer) || mediaBuffer.length === 0) {
                throw new Error("A mídia foi baixada vazia.");
            }

            const extension = isImage ? ".jpg" : ".mp4";
            originalPath = path.join(
                tmpdir(),
                `garth-sticker-${randomBytes(8).toString("hex")}${extension}`
            );

            await fs.promises.writeFile(originalPath, mediaBuffer);

            stickerPath = isImage
                ? await processStaticSticker(originalPath, metadata)
                : await processAnimatedStickerFromVideo(originalPath, metadata);

            await sock.sendMessage(
                jid,
                { sticker: { url: stickerPath } },
                { quoted: msg }
            );

            await sock.sendMessage(jid, {
                react: { text: "✅", key: msg.key }
            });

            incrementStat(groupId, user, "stickers");

            await checkAchievements({
                sock,
                groupId,
                user,
                type: "sticker_create",
                quoted: msg,
                pushName: msg.pushName
            });
        } catch (err) {
            console.error("Erro no comando sticker:", err);

            const message = /No valid media URL or directPath/i.test(
                String(err?.message || "")
            )
                ? "❌ Não consegui recuperar essa mídia. Tente abrir a visualização única e enviar novamente, ou encaminhar a mídia como arquivo normal."
                : "❌ Ocorreu um erro ao criar a figurinha.";

            await sock.sendMessage(
                jid,
                { text: message },
                { quoted: msg }
            );
        } finally {
            for (const filePath of [originalPath, stickerPath]) {
                if (filePath && fs.existsSync(filePath)) {
                    try {
                        await fs.promises.unlink(filePath);
                    } catch (cleanupError) {
                        console.error("Erro ao limpar arquivo temporário:", cleanupError);
                    }
                }
            }
        }
    }
};
