
import { readJSON, writeJSON } from "../../utils/readJSON.js";
import { getBotConfig } from "../../config/botConfig.js";
import { getGroupConfig } from "../../utils/groups.js";

const DB_BIRTHDAYS = "database/birthdays.json";

export default {
  name: "aniversario",
  aliases: ["niver", "bday"],
  description: "Gerencia as datas de aniversário dos membros",
  category: "utils",

  async run({ sock, msg, args }) {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;

    const botConfig = getBotConfig();
    const groupConfig = getGroupConfig(from);
    const prefix = groupConfig.prefix || "!";

    const subCommand = args[0]?.toLowerCase();

    // ==========================================
    // VALIDAÇÃO DA DATA
    // ==========================================

    function validarData(dateStr) {
      if (!/^\d{1,2}\/\d{1,2}$/.test(dateStr)) {
        return false;
      }

      const [dia, mes] = dateStr.split("/").map(Number);

      if (mes < 1 || mes > 12 || dia < 1) {
        return false;
      }

      // Ano bissexto de referência:
      // permite 29/02, já que o aniversário é recorrente.
      const anoReferencia = 2024;

      const diasPorMes = [
        31,
        29,
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31
      ];

      return dia <= diasPorMes[mes - 1];
    }

    // ==========================================
    // SETAR ANIVERSÁRIO
    // ==========================================

    if (subCommand === "set") {
      const mentioned =
        msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];

      let target = sender;
      let dateIdx = 1;

      if (mentioned) {
        // Apenas Admin ou Criador pode setar para outros
        const meta = await sock.groupMetadata(from);
        const isAdmin = meta.participants.find(p => p.id === sender)?.admin;

        if (!isAdmin && sender !== botConfig.botCreator) {
          return sock.sendMessage(
            from,
            {
              text: "❌ Apenas administradores podem setar o aniversário de outros membros."
            },
            { quoted: msg }
          );
        }

        target = mentioned;
        dateIdx = 2;
      }

      const dateStr = args[dateIdx];

      if (!dateStr || !validarData(dateStr)) {
        return sock.sendMessage(
          from,
          {
            text:
`❌ *Data de aniversário inválida!*

Use o formato: ${prefix}aniversario set dd/mm

*Exemplos válidos:*
15/05
31/01
30/04
29/02`
          },
          { quoted: msg }
        );
      }

      // Padroniza para DD/MM
      const [dia, mes] = dateStr.split("/").map(Number);

      const dataFormatada =
        `${String(dia).padStart(2, "0")}/${String(mes).padStart(2, "0")}`;

      const db = readJSON(DB_BIRTHDAYS) || {};

      db[target] = dataFormatada;

      writeJSON(DB_BIRTHDAYS, db);

      return sock.sendMessage(
        from,
        {
          text: `✅ Aniversário de @${target.split("@")[0]} definido para *${dataFormatada}*!`,
          mentions: [target]
        },
        { quoted: msg }
      );
    }

    // ==========================================
    // REMOVER ANIVERSÁRIO
    // ==========================================

    if (subCommand === "delete" || subCommand === "remover") {
      const mentioned =
        msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];

      let target = sender;

      if (mentioned) {
        const meta = await sock.groupMetadata(from);
        const isAdmin = meta.participants.find(p => p.id === sender)?.admin;

        if (!isAdmin && sender !== botConfig.botCreator) {
          return sock.sendMessage(
            from,
            {
              text: "❌ Apenas administradores podem deletar aniversários de outros."
            },
            { quoted: msg }
          );
        }

        target = mentioned;
      }

      const db = readJSON(DB_BIRTHDAYS) || {};

      if (!db[target]) {
        return sock.sendMessage(
          from,
          {
            text: "❌ Nenhum aniversário encontrado para este usuário."
          },
          { quoted: msg }
        );
      }

      delete db[target];

      writeJSON(DB_BIRTHDAYS, db);

      return sock.sendMessage(
        from,
        {
          text: "✅ Aniversário removido com sucesso."
        },
        { quoted: msg }
      );
    }

    // ==========================================
    // LISTAR ANIVERSÁRIOS
    // ==========================================

    if (subCommand === "list" || subCommand === "lista") {
      const db = readJSON(DB_BIRTHDAYS) || {};

      const metadata = await sock.groupMetadata(from);
      const participants = metadata.participants.map(p => p.id);

      const list = Object.entries(db)
        .filter(([jid]) => participants.includes(jid))
        .sort(([, a], [, b]) => {
          const [da, ma] = a.split("/").map(Number);
          const [dbDia, dbMes] = b.split("/").map(Number);

          return ma !== dbMes ? ma - dbMes : da - dbDia;
        });

      if (list.length === 0) {
        return sock.sendMessage(
          from,
          {
            text: "🎂 Nenhum aniversário registrado neste grupo."
          },
          { quoted: msg }
        );
      }

      let text = `🎂 *ANIVERSARIANTES DO GRUPO*\n\n`;

      list.forEach(([jid, date]) => {
        text += `> @${jid.split("@")[0]} — *${date}*\n`;
      });

      return sock.sendMessage(
        from,
        {
          text,
          mentions: list.map(([jid]) => jid)
        },
        { quoted: msg }
      );
    }

    // ==========================================
    // CONSULTAR ANIVERSÁRIO
    // ==========================================

    const mentioned =
      msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0] ||
      sender;

    const db = readJSON(DB_BIRTHDAYS) || {};

    if (db[mentioned]) {
      return sock.sendMessage(
        from,
        {
          text: `🎂 O aniversário de @${mentioned.split("@")[0]} é dia *${db[mentioned]}*!`,
          mentions: [mentioned]
        },
        { quoted: msg }
      );
    }

    // ==========================================
    // AJUDA
    // ==========================================

    return sock.sendMessage(
      from,
      {
        text:
`🎂 *SISTEMA DE ANIVERSÁRIOS*

👉 ${prefix}aniversario set dd/mm - Define sua data
👉 ${prefix}aniversario list - Lista todos do grupo
👉 ${prefix}aniversario delete - Remove sua data

*Admins podem setar/remover de outros mencionando.*

📌 *Exemplo:*
${prefix}aniversario set 15/05`
      },
      { quoted: msg }
    );
  }
};
