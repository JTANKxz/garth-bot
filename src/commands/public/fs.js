import {
    downloadMediaMessage,
    getContentType,
    normalizeMessageContent
} from "baileys";
import { getBotConfig } from "../../config/botConfig.js";
import { sendVideoAsSoundSticker } from "../../services/soundSticker.js";

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

function unwrapMessage(message) {
    let current = message;

    for (let depth = 0; depth < 8 && current; depth++) {
        const wrapped =
            current.ephemeralMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message ||
            current.viewOnceMessageV2Extension?.message ||
            current.documentWithCaptionMessage?.message;

        if (!wrapped) break;
        current = wrapped;
    }

    return current;
}

function getMediaTarget(msg) {
    const context = msg.message?.extendedTextMessage?.contextInfo;
    const quoted = context?.quotedMessage;

    if (quoted) {
        const content = normalizeMessageContent(unwrapMessage(quoted));

        return {
            message: {
                key: {
                    remoteJid: msg.key.remoteJid,
                    id: context.stanzaId,
                    participant: context.participant,
                    fromMe: false
                },
                message: content
            },
            content
        };
    }

    const content = normalizeMessageContent(unwrapMessage(msg.message));

    return {
        message: { key: msg.key, message: content },
        content
    };
}

export default {
    name: "fs",
    description: "Cria uma figurinha animada com som a partir de um vídeo.",
    usage: "Responda a um vídeo com !fs ou envie um vídeo com a legenda !fs",

    async run({ sock, msg }) {
        const jid = msg.key.remoteJid;
        const { message: mediaMessage, content } = getMediaTarget(msg);
        const mediaType = getContentType(content);
        const media = content?.[mediaType];

        const isVideo = mediaType === "videoMessage";
        const isVideoDocument =
            mediaType === "documentMessage" &&
            /^video\//i.test(media?.mimetype || "");

        if (!isVideo && !isVideoDocument) {
            return sock.sendMessage(jid, {
                text: "🎬 Responda a um vídeo com *!fs* ou envie um vídeo com a legenda *!fs*. Também aceito vídeo enviado como documento."
            }, { quoted: msg });
        }

        const fileLength = Number(media?.fileLength || 0);
        if (fileLength > MAX_INPUT_BYTES) {
            return sock.sendMessage(jid, {
                text: "❌ Esse vídeo passa de 16 MB. Envie um arquivo menor."
            }, { quoted: msg });
        }

        let input = null;
        try {
            await sock.sendMessage(jid, {
                react: { text: "⏳", key: msg.key }
            });

            input = await downloadMediaMessage(
                mediaMessage,
                "buffer",
                { options: { signal: AbortSignal.timeout(60000) } },
                { reuploadRequest: sock.updateMediaMessage }
            );

            if (!Buffer.isBuffer(input) || !input.length) {
                throw new Error("Não consegui baixar o vídeo. Reenvie como vídeo ou documento.");
            }

            if (input.length > MAX_INPUT_BYTES) {
                throw new Error("O vídeo passa de 16 MB. Envie um arquivo menor.");
            }

            const config = getBotConfig();
            const metadata = {
                username: msg.pushName || config.botName || "Fyne Bot",
                botName: config.botName || "Fyne Bot"
            };

            // O serviço limita a figurinha a 10 segundos e mantém áudio/imagem sincronizados.
            await sendVideoAsSoundSticker(
                sock,
                jid,
                input,
                Math.min(Number(media?.seconds) || 10, 10),
                metadata,
                msg
            );
            // O envio terminou; n?o manter o v?deo original referenciado no handler.
            input = null;

            await sock.sendMessage(jid, {
                react: { text: "🔊", key: msg.key }
            });
        } catch (error) {
            console.error("[fs] Erro ao criar figurinha com som:", error);

            const detail = String(error?.message || "");
            const message = /matches no streams|does not contain any stream/i.test(detail)
                ? "❌ Esse vídeo não possui uma faixa de áudio. Envie um vídeo com som."
                : /No valid media URL or directPath/i.test(detail)
                    ? "❌ Não consegui recuperar essa mídia. Reenvie o vídeo como arquivo normal."
                    : `❌ Não consegui criar a figurinha com som. ${detail || "Verifique o vídeo e tente novamente."}`;

            await sock.sendMessage(jid, {
                text: message
            }, { quoted: msg });

            await sock.sendMessage(jid, {
                react: { text: "❌", key: msg.key }
            });
        }
    }
};
