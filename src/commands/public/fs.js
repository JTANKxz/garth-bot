import {
    downloadMediaMessage,
    getContentType,
    normalizeMessageContent
} from "baileys";
import { getBotConfig } from "../../config/botConfig.js";
import {
    sendVideoAsSoundSticker,
    sendVisualWithExternalAudioAsSoundSticker
} from "../../services/soundSticker.js";
import {
    searchMyInstants,
    downloadMemeAudio
} from "../../services/memeAudio.js";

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
    description: "Cria figurinhas animadas com áudio original ou áudio de um meme.",
    usage: "Responda a um vídeo com !fs ou a uma imagem/vídeo sem áudio com !fs [termo]",

    async run({ sock, msg, args = [] }) {
        const jid = msg.key.remoteJid;
        const term = args.join(" ").trim();
        const { message: mediaMessage, content } = getMediaTarget(msg);
        const mediaType = getContentType(content);
        const media = content?.[mediaType];

        const isVideo =
            mediaType === "videoMessage" ||
            (mediaType === "documentMessage" && /^video\//i.test(media?.mimetype || ""));
        const isImage =
            mediaType === "imageMessage" ||
            (mediaType === "documentMessage" && /^image\//i.test(media?.mimetype || ""));

        if (term ? (!isImage && !isVideo) : !isVideo) {
            const usage = term
                ? "🖼️ Responda a uma imagem ou vídeo sem áudio com *!fs [termo do meme]*."
                : "🎬 Responda a um vídeo com *!fs* ou envie um vídeo com a legenda *!fs*. Também aceito vídeo enviado como documento.";
            return sock.sendMessage(jid, { text: usage }, { quoted: msg });
        }

        const fileLength = Number(media?.fileLength || 0);
        if (fileLength > MAX_INPUT_BYTES) {
            return sock.sendMessage(jid, {
                text: "❌ Essa mídia passa de 16 MB. Envie um arquivo menor."
            }, { quoted: msg });
        }

        let input = null;
        let memeAudio = null;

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
                throw new Error("Não consegui baixar a mídia. Reenvie como arquivo normal.");
            }

            if (input.length > MAX_INPUT_BYTES) {
                throw new Error("A mídia passa de 16 MB. Envie um arquivo menor.");
            }

            const config = getBotConfig();
            const metadata = {
                username: msg.pushName || config.botName || "Fyne Bot",
                botName: config.botName || "Fyne Bot"
            };

            if (term) {
                const results = await searchMyInstants(term);
                if (!results.length) {
                    throw new Error(`Nenhum áudio encontrado para "${term}" no MyInstants.`);
                }

                memeAudio = await downloadMemeAudio(results[0].url);
                await sendVisualWithExternalAudioAsSoundSticker(
                    sock,
                    jid,
                    input,
                    media?.mimetype || (isImage ? "image/jpeg" : "video/mp4"),
                    isImage,
                    memeAudio,
                    metadata,
                    msg
                );
                input = null;
                memeAudio = null;
            } else {
                // Sem termo: mantém o fluxo atual e exige áudio original no vídeo.
                await sendVideoAsSoundSticker(
                    sock,
                    jid,
                    input,
                    Math.min(Number(media?.seconds) || 10, 10),
                    metadata,
                    msg
                );
                input = null;
            }

            await sock.sendMessage(jid, {
                react: { text: "🔊", key: msg.key }
            });
        } catch (error) {
            console.error("[fs] Erro ao criar figurinha com som:", error);

            const detail = String(error?.message || "");
            const message = /matches no streams|does not contain any stream|vídeo respondido precisa estar sem áudio/i.test(detail)
                ? "❌ Para usar um termo de meme, responda a uma imagem ou a um vídeo sem áudio."
                : /No valid media URL or directPath/i.test(detail)
                    ? "❌ Não consegui recuperar essa mídia. Reenvie como arquivo normal."
                    : detail.includes("Nenhum áudio encontrado")
                        ? `❌ Não encontrei o meme "${term}" no MyInstants. Tente outro termo.`
                        : `❌ Não consegui criar a figurinha com som. ${detail || "Verifique a mídia e tente novamente."}`;

            await sock.sendMessage(jid, { text: message }, { quoted: msg });
            await sock.sendMessage(jid, {
                react: { text: "❌", key: msg.key }
            });
        } finally {
            input = null;
            memeAudio = null;
        }
    }
};
