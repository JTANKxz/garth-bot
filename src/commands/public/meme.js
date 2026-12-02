import fs from "fs";
import path from "path";
import os from "os";
import axios from "axios";
import { exec } from "child_process";
import { getGroupConfig } from "../../utils/groups.js";
import { searchMyInstants } from "../../services/memeAudio.js";

export default {
    name: "meme",
    aliases: ["instant"],
    description: "Busca um meme sonoro e envia como áudio",
    usage: "[termo]",
    category: "fun",

    async run({ sock, msg, args }) {
        const jid = msg.key.remoteJid;
        const gConfig = getGroupConfig(jid);
        const prefix = gConfig.prefix || "!";
        const query = args.join(" ").trim();

        if (!query) {
            await sock.sendMessage(jid, { react: { text: "❌", key: msg.key } });
            return sock.sendMessage(
                jid,
                { text: `❗ Use: *${prefix}meme [termo]*\\nExemplo: *${prefix}meme para de mandar áudio*` },
                { quoted: msg }
            );
        }

        await sock.sendMessage(jid, { react: { text: "⏳", key: msg.key } });

        const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
        const tempMp3 = path.join(os.tmpdir(), `meme_${id}.mp3`);
        const tempM4a = path.join(os.tmpdir(), `meme_${id}.m4a`);

        try {
            const results = await searchMyInstants(query);

            if (!results.length) {
                await sock.sendMessage(jid, { react: { text: "❌", key: msg.key } });
                return sock.sendMessage(
                    jid,
                    { text: `❌ Nenhum áudio encontrado para "${query}".` },
                    { quoted: msg }
                );
            }

            const writer = fs.createWriteStream(tempMp3);
            const audioResp = await axios({
                url: results[0].url,
                method: "GET",
                responseType: "stream",
                timeout: 30000
            });
            audioResp.data.pipe(writer);

            await new Promise((resolve, reject) => {
                writer.on("finish", resolve);
                writer.on("error", reject);
                audioResp.data.on("error", reject);
            });

            await new Promise((resolve, reject) => {
                exec(
                    `ffmpeg -y -i "${tempMp3}" -c:a aac -b:a 128k "${tempM4a}"`,
                    (error) => {
                        if (error) {
                            console.error("Erro FFmpeg:", error);
                            return reject(new Error("Erro ao converter o áudio."));
                        }
                        resolve();
                    }
                );
            });

            await sock.sendMessage(
                jid,
                { audio: { url: tempM4a }, mimetype: "audio/mp4", ptt: false },
                { quoted: msg }
            );

            await sock.sendMessage(jid, { react: { text: "✅", key: msg.key } });
        } catch (err) {
            console.error("Erro no comando meme:", err);
            await sock.sendMessage(jid, { react: { text: "❌", key: msg.key } });
            await sock.sendMessage(
                jid,
                { text: "❌ Ocorreu um erro ao buscar ou processar o áudio. Tente novamente mais tarde." },
                { quoted: msg }
            );
        } finally {
            for (const fp of [tempMp3, tempM4a]) {
                if (fs.existsSync(fp)) {
                    try { fs.unlinkSync(fp); } catch {}
                }
            }
        }
    }
};
