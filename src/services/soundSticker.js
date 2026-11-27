// Adapted from coelhobugado/whatsapp-figurinhas-com-som (MIT). See THIRD_PARTY_NOTICES.md.
import { createCipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ffmpegPath from "ffmpeg-static";
import {
    generateWAMessageFromContent,
    getMediaKeys,
    prepareWAMessageMedia,
    proto
} from "baileys";
import { addStickerMetadata } from "./sticker.js";

const execFileAsync = promisify(execFile);
const MAX_SECONDS = 10;
const MAX_STICKER_BYTES = 500_000;
const SIDECAR_CHUNK = 64 * 1024;
const SOUND_STICKER_BYTES = Symbol.for("garth.sound-sticker.wrapper");

function varint(value) {
    const bytes = [];
    do {
        let byte = value % 128;
        value = Math.floor(value / 128);
        if (value) byte |= 0x80;
        bytes.push(byte);
    } while (value);
    return Buffer.from(bytes);
}

function lengthField(field, payload) {
    return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

export function buildSoundStickerWrapper(sticker, audio) {
    const stickerBytes = Buffer.concat([
        proto.Message.StickerMessage.encode(sticker).finish(),
        lengthField(26, proto.Message.AudioMessage.encode(audio).finish())
    ]);
    const innerMessage = lengthField(26, stickerBytes);
    return lengthField(1, innerMessage);
}

let encoderInstalled = false;

export function installSoundStickerEncoder() {
    if (encoderInstalled) return;

    const originalEncode = proto.Message.encode;
    proto.Message.encode = function encode(message, writer) {
        const wrapper = message?.[SOUND_STICKER_BYTES];
        if (!wrapper) return originalEncode.call(proto.Message, message, writer);

        // stickerMessage permanece no objeto para o Baileys definir mediatype="sticker".
        const { stickerMessage: _visibleOnlyToBaileys, ...rest } = message;
        const output = originalEncode.call(proto.Message, rest, writer);
        output.uint32(134 * 8 + 2).bytes(wrapper);
        return output;
    };

    encoderInstalled = true;
}

export async function createStreamingSidecar(audio, mediaKey, fileEncSha256) {
    const keys = await getMediaKeys(Buffer.from(mediaKey), "audio");
    const { iv, cipherKey, macKey } = keys || {};

    if (!iv || !cipherKey || !macKey) {
        throw new Error("N√£o consegui derivar as chaves do √°udio.");
    }

    const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
    const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
    const mac = createHmac("sha256", macKey)
        .update(iv)
        .update(encrypted)
        .digest()
        .subarray(0, 10);

    const encryptedHash = createHash("sha256")
        .update(encrypted)
        .update(mac)
        .digest();

    const expectedHash = Buffer.from(fileEncSha256);
    if (
        encryptedHash.length !== expectedHash.length ||
        !timingSafeEqual(encryptedHash, expectedHash)
    ) {
        throw new Error("A valida√ß√£o criptogr√°fica do √°udio falhou.");
    }

    const chunks = [];
    for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
        const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
        const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
        chunks.push(
            createHmac("sha256", macKey)
                .update(previous)
                .update(chunk)
                .digest()
                .subarray(0, 10)
        );
    }

    return Buffer.concat(chunks);
}

async function runFfmpeg(args, timeout = 120_000) {
    if (!ffmpegPath) {
        throw new Error("O ffmpeg-static n√£o encontrou um execut√°vel para este sistema.");
    }

    try {
        await execFileAsync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], {
            timeout,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024
        });
    } catch (error) {
        const details = String(error?.stderr || error?.message || "").trim();
        throw new Error(details.slice(-700) || "O FFmpeg n√£o conseguiu processar o v√≠deo.");
    }
}

export async function convertVideoToSoundSticker(inputBuffer, durationSeconds, metadata, startSeconds = 0) {
    const dir = await mkdtemp(path.join(tmpdir(), "garth-sound-sticker-"));

    try {
        const inputPath = path.join(dir, "input-video");
        const audioPath = path.join(dir, "audio.ogg");
        const webpPath = path.join(dir, "sticker.webp");
        const requestedSeconds = Math.max(1, Math.min(MAX_SECONDS, Number(durationSeconds) || MAX_SECONDS));
        const start = Math.max(0, Number(startSeconds) || 0);

        await writeFile(inputPath, inputBuffer);

        // ReduÁ„o progressiva: qualidade, FPS, resoluÁ„o e, se necess·rio, duraÁ„o.
        // O ·udio È extraÌdo depois da escolha visual para permanecer sincronizado.
        const profiles = [
            { seconds: requestedSeconds, fps: 15, size: 512, quality: 55 },
            { seconds: requestedSeconds, fps: 15, size: 512, quality: 40 },
            { seconds: requestedSeconds, fps: 12, size: 512, quality: 30 },
            { seconds: requestedSeconds, fps: 10, size: 448, quality: 28 },
            { seconds: Math.min(8, requestedSeconds), fps: 10, size: 448, quality: 25 },
            { seconds: Math.min(6, requestedSeconds), fps: 10, size: 384, quality: 23 },
            { seconds: Math.min(5, requestedSeconds), fps: 8, size: 384, quality: 20 },
            { seconds: Math.min(4, requestedSeconds), fps: 8, size: 320, quality: 18 }
        ];

        let sticker = null;
        let selectedSeconds = requestedSeconds;

        for (const profile of profiles) {
            await runFfmpeg([
                "-ss", String(start),
                "-i", inputPath,
                "-t", String(profile.seconds),
                "-an",
                "-vf", `fps=${profile.fps},scale=${profile.size}:${profile.size}:force_original_aspect_ratio=increase:flags=lanczos,crop=${profile.size}:${profile.size},setsar=1`,
                "-c:v", "libwebp_anim",
                "-lossless", "0",
                "-quality", String(profile.quality),
                "-compression_level", "6",
                "-loop", "0",
                "-f", "webp",
                webpPath
            ], 120_000);

            const candidate = await readFile(webpPath);
            if (candidate.length <= MAX_STICKER_BYTES - 2_000) {
                sticker = candidate;
                selectedSeconds = profile.seconds;
                break;
            }
        }

        if (!sticker) {
            throw new Error("N„o foi possÌvel reduzir o vÌdeo para menos de 500 KB, mesmo diminuindo qualidade, resoluÁ„o, FPS e duraÁ„o.");
        }

        await runFfmpeg([
            "-ss", String(start),
            "-i", inputPath,
            "-t", String(selectedSeconds),
            "-map", "0:a:0",
            "-vn", "-sn", "-dn",
            "-ac", "1", "-ar", "48000",
            "-af", `afade=t=in:d=0.02,afade=t=out:st=${Math.max(0, selectedSeconds - 0.12).toFixed(3)}:d=0.12`,
            "-c:a", "libopus", "-b:a", "48k", "-application", "audio",
            "-map_metadata", "-1", "-f", "ogg", audioPath
        ], 60_000);

        const audio = await readFile(audioPath);
        if (!audio.length) throw new Error("O vÌdeo n„o possui ·udio aproveit·vel.");
        if (audio.length > 256_000) throw new Error("O ·udio ficou maior que o limite permitido.");

        const metadataPath = await addStickerMetadata(sticker, metadata);
        try {
            sticker = await readFile(metadataPath);
        } finally {
            await rm(metadataPath, { force: true }).catch(() => {});
        }

        if (sticker.length > MAX_STICKER_BYTES) {
            throw new Error("Os metadados fizeram a figurinha ultrapassar 500 KB.");
        }

        return { sticker, audio, durationSeconds: selectedSeconds, startSeconds: start };
    } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
}

export async function sendVideoAsSoundSticker(sock, jid, inputBuffer, durationSeconds, metadata, quoted, startSeconds = 0) {
    if (!sock.user?.id) throw new Error("O WhatsApp ainda n√£o est√° conectado.");
    const converted = await convertVideoToSoundSticker(inputBuffer, durationSeconds, metadata, startSeconds);
    const uploadOptions = {
        upload: sock.waUploadToServer,
        mediaUploadTimeoutMs: 60_000
    };

    const visual = await prepareWAMessageMedia(
        { sticker: converted.sticker, isAnimated: true, width: 512, height: 512 },
        uploadOptions
    );
    const sound = await prepareWAMessageMedia(
        {
            audio: converted.audio,
            mimetype: "audio/ogg; codecs=opus",
            seconds: Math.max(1, Math.ceil(converted.durationSeconds))
        },
        uploadOptions
    );

    const audioMessage = sound.audioMessage;
    if (!visual.stickerMessage || !audioMessage?.mediaKey || !audioMessage.fileEncSha256) {
        throw new Error("O Baileys n√£o conseguiu preparar as m√≠dias da figurinha sonora.");
    }

    audioMessage.streamingSidecar = await createStreamingSidecar(
        converted.audio,
        audioMessage.mediaKey,
        audioMessage.fileEncSha256
    );

    const outgoing = generateWAMessageFromContent(jid, visual, {
        userJid: sock.user.id,
        quoted
    });
    const content = outgoing.message;
    if (!content?.stickerMessage || !outgoing.key?.id) {
        throw new Error("N√£o consegui montar a mensagem da figurinha sonora.");
    }

    content.stickerMessage.isAnimated = true;
    content[SOUND_STICKER_BYTES] = buildSoundStickerWrapper(
        content.stickerMessage,
        audioMessage
    );

    installSoundStickerEncoder();
    await sock.relayMessage(jid, content, { messageId: outgoing.key.id });
    return outgoing.key.id;
}
