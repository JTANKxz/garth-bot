// Adapted from coelhobugado/whatsapp-figurinhas-com-som (MIT). See THIRD_PARTY_NOTICES.md.
import { createCipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    generateWAMessageFromContent,
    getMediaKeys,
    prepareWAMessageMedia,
    proto
} from "baileys";
import { addStickerMetadata } from "./sticker.js";

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const MAX_SECONDS = 10;
const MAX_STICKER_BYTES = 500_000;
const METADATA_RESERVE = 2_000;
const MAX_AUDIO_BYTES = 256_000;
const SIDECAR_CHUNK = 64 * 1024;
const SOUND_STICKER_BYTES = Symbol.for("garth.sound-sticker.wrapper");
const STICKER_SIZE = 512;

// [FPS, qualidade WebP, resolução efetiva do conteúdo]
const QUALITY_LADDER = [
    [15, 60, 512],
    [12, 50, 512],
    [10, 45, 448],
    [10, 35, 384],
    [8, 30, 320],
    [6, 25, 256],
    [5, 20, 192]
];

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
    return lengthField(1, lengthField(26, stickerBytes));
}

let encoderInstalled = false;

export function installSoundStickerEncoder() {
    if (encoderInstalled) return;
    const originalEncode = proto.Message.encode;
    proto.Message.encode = function encode(message, writer) {
        const wrapper = message?.[SOUND_STICKER_BYTES];
        if (!wrapper) return originalEncode.call(proto.Message, message, writer);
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
    if (!iv || !cipherKey || !macKey) throw new Error("Não consegui derivar as chaves do áudio.");

    const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
    const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
    const mac = createHmac("sha256", macKey)
        .update(iv).update(encrypted).digest().subarray(0, 10);
    const encryptedHash = createHash("sha256").update(encrypted).update(mac).digest();
    const expectedHash = Buffer.from(fileEncSha256);

    if (encryptedHash.length !== expectedHash.length || !timingSafeEqual(encryptedHash, expectedHash)) {
        throw new Error("A validação criptográfica do áudio falhou.");
    }

    const chunks = [];
    for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
        const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
        const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
        chunks.push(createHmac("sha256", macKey).update(previous).update(chunk).digest().subarray(0, 10));
    }
    return Buffer.concat(chunks);
}

async function runTool(file, args, timeout = 120_000) {
    try {
        return await execFileAsync(file, args, {
            timeout,
            killSignal: "SIGKILL",
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024
        });
    } catch (error) {
        const code = error?.code;
        const details = String(error?.stderr || error?.message || "").trim();
        if (code === "ENOENT") {
            throw new Error(`Executável "${file}" não encontrado. Instale FFmpeg/FFprobe ou configure FFMPEG_PATH e FFPROBE_PATH.`);
        }
        if (error?.killed || code === "ETIMEDOUT") {
            throw new Error(`${file} excedeu o tempo limite de ${Math.round(timeout / 1000)} segundos.`);
        }
        throw new Error(details.slice(-900) || `${file} falhou ao processar a mídia.`);
    }
}

function ffmpeg(args, timeout) {
    return runTool(FFMPEG, ["-hide_banner", "-nostdin", "-y", ...args], timeout);
}

async function probeMedia(file) {
    const { stdout } = await runTool(FFPROBE, [
        "-v", "error",
        "-show_entries", "format=duration:stream=codec_type,width,height,avg_frame_rate",
        "-of", "json", file
    ], 20_000);

    const data = JSON.parse(stdout);
    const video = data.streams?.find(stream => stream.codec_type === "video");
    const audio = data.streams?.some(stream => stream.codec_type === "audio");
    const duration = Number(data.format?.duration);
    const [num, den] = (video?.avg_frame_rate || "").split("/").map(Number);
    const fps = num && den ? num / den : 15;

    if (!video) throw new Error("Não encontrei uma faixa de vídeo nesse arquivo.");
    return {
        hasAudio: Boolean(audio),
        duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
        width: video.width || STICKER_SIZE,
        height: video.height || STICKER_SIZE,
        fps: Number.isFinite(fps) && fps > 0 && fps < 1000 ? fps : 15
    };
}

function framingFilter(fps) {
    return [
        `fps=${fps}`,
        `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:flags=lanczos`,
        `crop=${STICKER_SIZE}:${STICKER_SIZE}`,
        "setsar=1"
    ].join(",");
}

function webpFilter([fps, , detail]) {
    const filters = [`fps=${fps}`];
    if (detail < STICKER_SIZE) {
        filters.push(
            `scale=${detail}:${detail}:force_original_aspect_ratio=decrease:flags=area`,
            `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:flags=bicubic`,
            `pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=black`
        );
    }
    filters.push("setsar=1");
    return filters.join(",");
}

async function encodeWebp(source, output, profile, timeout = 120_000, sample = false) {
    const [fps, quality] = profile;
    await ffmpeg([
        "-i", source,
        "-an",
        "-vf", sample
            ? `select='between(t,0,0.5)+between(t,2,2.5)+between(t,4,4.5)',setpts=N/(${fps}*TB),${webpFilter(profile)}`
            : webpFilter(profile),
        "-vsync", "0",
        "-c:v", "libwebp_anim",
        "-lossless", "0",
        "-quality", String(quality),
        "-compression_level", "4",
        "-loop", "0",
        "-f", "webp",
        output
    ], timeout);
    return (await stat(output)).size;
}

async function extractAudio(source, start, seconds, output) {
    const fadeOut = Math.max(0, seconds - 0.12).toFixed(3);
    await ffmpeg([
        ...(start > 0 ? ["-ss", start.toFixed(3)] : []),
        "-t", seconds.toFixed(3),
        "-i", source,
        "-map", "0:a:0",
        "-vn", "-sn", "-dn",
        "-ac", "1", "-ar", "48000",
        "-af", `afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=0.12`,
        "-c:a", "libopus", "-b:a", "48k", "-application", "audio",
        "-map_metadata", "-1",
        "-f", "ogg",
        output
    ], 60_000);

    const audio = await readFile(output);
    if (!audio.length) throw new Error("O áudio extraído ficou vazio.");
    if (audio.length > MAX_AUDIO_BYTES) throw new Error("O áudio ficou maior que o limite permitido.");
    return audio;
}

export async function convertVideoToSoundSticker(inputBuffer, durationSeconds, metadata, startSeconds = 0) {
    if (!Buffer.isBuffer(inputBuffer) || !inputBuffer.length) throw new Error("O vídeo recebido está vazio.");

    const dir = await mkdtemp(path.join(tmpdir(), "garth-sound-sticker-"));
    try {
        const inputPath = path.join(dir, "input-video");
        const basePath = path.join(dir, "base.mkv");
        const audioPath = path.join(dir, "audio.ogg");
        const samplePath = path.join(dir, "sample.webp");
        const requestedSeconds = Math.max(1, Math.min(MAX_SECONDS, Number(durationSeconds) || MAX_SECONDS));
        const start = Math.max(0, Number(startSeconds) || 0);

        await writeFile(inputPath, inputBuffer);
        // O arquivo tempor?rio j? cont?m a m?dia; n?o precisamos manter o buffer original.
        inputBuffer = null;
        const info = await probeMedia(inputPath);
        if (info.duration && start >= info.duration - 0.2) {
            throw new Error("O ponto inicial escolhido está no fim do vídeo.");
        }

        const seconds = Math.min(requestedSeconds, info.duration ? info.duration - start : requestedSeconds);
        if (seconds < 0.2) throw new Error("O trecho do vídeo é curto demais.");

        // Decodifica e enquadra apenas uma vez. O áudio começa em paralelo.
        const audioTask = info.hasAudio
            ? extractAudio(inputPath, start, seconds, audioPath).then(
                audio => ({ audio, error: null }),
                error => ({ audio: null, error })
            )
            : Promise.resolve({ audio: null, error: new Error("O vídeo não possui faixa de áudio.") });

        await ffmpeg([
            ...(start > 0 ? ["-ss", start.toFixed(3)] : []),
            "-t", seconds.toFixed(3),
            "-i", inputPath,
            "-map", "0:v:0",
            "-an", "-sn", "-dn",
            "-vf", framingFilter(Math.min(15, Math.max(1, Math.round(info.fps)))),
            "-c:v", "libx264",
            "-preset", "ultrafast",
            "-crf", "10",
            "-pix_fmt", "yuv444p",
            basePath
        ], 120_000);

        // Uma amostra de 1,5 s estima o peso por segundo sem recodificar o vídeo inteiro.
        let firstProfile = 0;
        if (seconds > 5) {
            const estimateIndex = 0;
            const sampleSize = await encodeWebp(
                basePath,
                samplePath,
                QUALITY_LADDER[estimateIndex],
                60_000,
                true
            ).catch(() => 0);

            if (sampleSize > 0) {
                const estimatedFullSize = sampleSize * seconds / 1.5;
                if (estimatedFullSize > (MAX_STICKER_BYTES - METADATA_RESERVE) * 0.85) {
                    firstProfile = estimatedFullSize > 1_400_000 ? 3 : 1;
                    if (estimatedFullSize > 2_200_000) firstProfile = 4;
                }
            }
        }

        let sticker = null;
        let selectedSeconds = seconds;
        for (let index = firstProfile; index < QUALITY_LADDER.length; index++) {
            const profile = QUALITY_LADDER[index];
            const outputPath = path.join(dir, `sticker-${index}.webp`);
            const size = await encodeWebp(basePath, outputPath, profile);
            if (size <= MAX_STICKER_BYTES - METADATA_RESERVE) {
                sticker = await readFile(outputPath);
                break;
            }
        }

        if (!sticker) {
            throw new Error("Não consegui reduzir a animação para menos de 500 KB. Tente um trecho mais curto.");
        }

        const audioResult = await audioTask;
        if (!audioResult.audio) throw audioResult.error || new Error("Não foi possível extrair o áudio do vídeo.");
        const audio = audioResult.audio;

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
    if (!sock.user?.id) throw new Error("O WhatsApp ainda n?o est? conectado.");

    let converted = null;
    let visual = null;
    let sound = null;
    let audioMessage = null;
    let outgoing = null;
    let content = null;

    try {
        converted = await convertVideoToSoundSticker(inputBuffer, durationSeconds, metadata, startSeconds);
        // A convers?o terminou; liberar a refer?ncia ao v?deo recebido.
        inputBuffer = null;

        const uploadOptions = {
            upload: sock.waUploadToServer,
            mediaUploadTimeoutMs: 60_000
        };

        visual = await prepareWAMessageMedia(
            { sticker: converted.sticker, isAnimated: true, width: 512, height: 512 },
            uploadOptions
        );
        // O Baileys j? preparou a m?dia visual para upload.
        converted.sticker = null;

        sound = await prepareWAMessageMedia(
            {
                audio: converted.audio,
                mimetype: "audio/ogg; codecs=opus",
                seconds: Math.max(1, Math.ceil(converted.durationSeconds))
            },
            uploadOptions
        );

        audioMessage = sound.audioMessage;
        if (!visual.stickerMessage || !audioMessage?.mediaKey || !audioMessage.fileEncSha256) {
            throw new Error("O Baileys n?o conseguiu preparar as m?dias da figurinha sonora.");
        }

        audioMessage.streamingSidecar = await createStreamingSidecar(
            converted.audio,
            audioMessage.mediaKey,
            audioMessage.fileEncSha256
        );
        converted.audio = null;
        sound = null;

        outgoing = generateWAMessageFromContent(jid, visual, {
            userJid: sock.user.id,
            quoted
        });
        content = outgoing.message;
        if (!content?.stickerMessage || !outgoing.key?.id) {
            throw new Error("N?o consegui montar a mensagem da figurinha sonora.");
        }

        content.stickerMessage.isAnimated = true;
        content[SOUND_STICKER_BYTES] = buildSoundStickerWrapper(content.stickerMessage, audioMessage);
        installSoundStickerEncoder();
        await sock.relayMessage(jid, content, { messageId: outgoing.key.id });
        return outgoing.key.id;
    } finally {
        // Ap?s o relay, n?o manter buffers nem objetos grandes vivos neste escopo.
        inputBuffer = null;
        if (converted) {
            converted.sticker = null;
            converted.audio = null;
        }
        converted = null;
        visual = null;
        sound = null;
        audioMessage = null;
        content = null;
        outgoing = null;
    }
}


function getInputExtension(mimetype, isImage) {
    const mime = String(mimetype || "").toLowerCase().split(";")[0].trim();
    const known = {
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
        "image/gif": ".gif",
        "video/mp4": ".mp4",
        "video/3gpp": ".3gp",
        "video/quicktime": ".mov",
        "video/webm": ".webm",
        "audio/mpeg": ".mp3",
        "audio/mp3": ".mp3"
    };
    const extension = known[mime];
    if (!extension || (isImage ? !extension.startsWith(".") || !mime.startsWith("image/") : !mime.startsWith("video/"))) {
        throw new Error("Formato de mídia não suportado para figurinha sonora.");
    }
    return extension;
}

async function getAudioDuration(file) {
    const { stdout } = await runTool(FFPROBE, [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        file
    ], 20_000);
    const duration = Number(stdout.trim());
    if (!Number.isFinite(duration) || duration < 0.2) {
        throw new Error("O áudio do meme não possui duração válida.");
    }
    return duration;
}

/**
 * Usa uma imagem ou um vídeo sem áudio como visual e adiciona o MP3
 * encontrado pela busca compartilhada do comando meme.
 */
export async function sendVisualWithExternalAudioAsSoundSticker(
    sock,
    jid,
    inputBuffer,
    mimetype,
    isImage,
    audioBuffer,
    metadata,
    quoted
) {
    if (!Buffer.isBuffer(inputBuffer) || !inputBuffer.length) {
        throw new Error("A mídia visual recebida está vazia.");
    }
    if (!Buffer.isBuffer(audioBuffer) || !audioBuffer.length) {
        throw new Error("Não consegui baixar o áudio do meme.");
    }

    const dir = await mkdtemp(path.join(tmpdir(), "garth-meme-sound-"));
    let visualBuffer = null;
    let outputBuffer = null;

    try {
        const extension = getInputExtension(mimetype, isImage);
        const visualPath = path.join(dir, `visual${extension}`);
        const audioPath = path.join(dir, "meme.mp3");
        const outputPath = path.join(dir, "combined.mp4");

        await Promise.all([
            writeFile(visualPath, inputBuffer),
            writeFile(audioPath, audioBuffer)
        ]);
        inputBuffer = null;
        audioBuffer = null;

        const audioDuration = await getAudioDuration(audioPath);
        let duration = Math.min(MAX_SECONDS, audioDuration);
        let inputArgs = [];

        if (isImage) {
            inputArgs = ["-loop", "1", "-framerate", "15", "-i", visualPath];
        } else {
            const info = await probeMedia(visualPath);
            if (info.hasAudio) {
                throw new Error("Para usar um termo de meme, o vídeo respondido precisa estar sem áudio. Use uma imagem ou um vídeo mudo.");
            }
            if (info.duration) duration = Math.min(duration, info.duration);
            inputArgs = ["-i", visualPath];
        }

        if (duration < 0.2) {
            throw new Error("A mídia ou o áudio do meme é curto demais para criar a figurinha.");
        }

        await ffmpeg([
            ...inputArgs,
            "-i", audioPath,
            "-t", duration.toFixed(3),
            "-map", "0:v:0",
            "-map", "1:a:0",
            "-vf", framingFilter(15),
            "-c:v", "libx264",
            "-preset", "ultrafast",
            "-crf", "18",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-b:a", "128k",
            "-shortest",
            "-movflags", "+faststart",
            outputPath
        ], 90_000);

        outputBuffer = await readFile(outputPath);
        visualBuffer = outputBuffer;
        outputBuffer = null;

        return await sendVideoAsSoundSticker(
            sock,
            jid,
            visualBuffer,
            duration,
            metadata,
            quoted
        );
    } finally {
        inputBuffer = null;
        audioBuffer = null;
        visualBuffer = null;
        outputBuffer = null;
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
}
