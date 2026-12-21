import "dotenv/config";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  jidNormalizedUser,
  fetchLatestWaWebVersion
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import fs from "node:fs/promises";
import path from "node:path";
import { Quality, Ytdl } from "@distube/ytdl-core";
import * as K from "./kingdoms.js";

/* ───────────────────────── Config ───────────────────────── */

const CREATOR = "𝑺𝒆𝒏𝒌𝒖𝒖𝒖𝒖𝒖𝒖 𓏲ּ ֶָ𝆹ׁ𝅥ׅ›.⛧";

// Main prefix is "."  and "!" keeps working too (both are accepted everywhere).
const PREFIX = ".";
const PREFIXES = [...new Set([".", "!", (process.env.PREFIX || "").trim()].filter(Boolean))].sort(
  (a, b) => b.length - a.length
);

const OWNER_NUMBER = (process.env.OWNER_NUMBER || "").replace(/\D/g, "");
const PAIRING_NUMBER = (process.env.PAIRING_NUMBER || "").replace(/\D/g, "");
const STRIKE_LIMIT = 3; // 3 warnings = kick
const DEFAULT_COUNTRY_CODE = (process.env.DEFAULT_COUNTRY_CODE || "20").replace(/\D/g, "");

const AUTH_DIR = "./auth_info";
const DATA_DIR = "./data";
const STRIKES_FILE = path.join(DATA_DIR, "contact-strikes.json");
const SETTINGS_FILE = path.join(DATA_DIR, "group-settings.json");
const KINGDOMS_FILE = path.join(DATA_DIR, "kingdoms.json");

if (!OWNER_NUMBER) {
  console.error("Set OWNER_NUMBER (digits only, with country code) in your environment variables first.");
  process.exit(1);
}

const ownerJid = jidNormalizedUser(OWNER_NUMBER + "@s.whatsapp.net");
const logger = pino({ level: "silent" });

await fs.mkdir(DATA_DIR, { recursive: true });

/* ───────────────────────── Storage ───────────────────────── */

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

let strikes = await readJson(STRIKES_FILE, {});
let groupSettings = await readJson(SETTINGS_FILE, {});
let kingdoms = await readJson(KINGDOMS_FILE, {});
K.config.prefix = PREFIX;

async function updateSettings(groupJid, patch) {
  groupSettings[groupJid] = { ...(groupSettings[groupJid] || {}), ...patch };
  await writeJson(SETTINGS_FILE, groupSettings);
}

/**
 * Is the bot switched off in this chat?
 * A per-chat setting (true/false) always wins; otherwise the global
 * "all groups" / "all private chats" switch decides.
 */
function isChatDisabled(chatJid) {
  const own = groupSettings[chatJid]?.disabled;
  if (typeof own === "boolean") return own;
  const g = groupSettings._global || {};
  return Boolean(isGroupChat(chatJid) ? g.groupsOff : g.privateOff);
}

/** scope: "groups" | "private" | "all". Also clears the per-chat exceptions of that kind. */
async function setBotState(scope, off) {
  const g = (groupSettings._global ||= {});
  for (const [key, settings] of Object.entries(groupSettings)) {
    if (key === "_global") continue;
    const group = isGroupChat(key);
    if (group ? scope !== "private" : scope !== "groups") delete settings.disabled;
  }
  if (scope !== "private") g.groupsOff = off;
  if (scope !== "groups") g.privateOff = off;
  await writeJson(SETTINGS_FILE, groupSettings);
}

/* ───────────────────── JID / identity helpers ─────────────────────
   Newer WhatsApp groups use "LID" addressing (xxxx@lid) instead of phone
   numbers. Every participant and the bot itself are therefore compared
   across ALL of their known IDs.
──────────────────────────────────────────────────────────────── */

function normalizeJid(jid = "") {
  try {
    return jidNormalizedUser(jid);
  } catch {
    return jid;
  }
}

function userPart(jid = "") {
  return String(jid).split("@")[0].split(":")[0];
}

const isGroupChat = jid => String(jid || "").endsWith("@g.us");

const toAsciiDigits = text => String(text).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d));

function participantIds(p) {
  return [p?.id, p?.lid, p?.jid, p?.phoneNumber].filter(Boolean).map(normalizeJid);
}

function botIds(sock) {
  return [sock.user?.id, sock.user?.lid].filter(Boolean).map(normalizeJid);
}

function findParticipant(metadata, jid) {
  if (!jid || !metadata) return null;
  const target = normalizeJid(jid);
  return (metadata.participants || []).find(p => participantIds(p).includes(target)) || null;
}

function isBotParticipant(sock, p) {
  const mine = botIds(sock);
  return participantIds(p).some(id => mine.includes(id));
}

function isOwnerParticipant(p) {
  return participantIds(p).includes(ownerJid);
}

function isBotAdmin(sock, metadata) {
  const me = (metadata.participants || []).find(p => isBotParticipant(sock, p));
  return Boolean(me?.admin);
}

function groupAdmins(metadata) {
  return (metadata.participants || []).filter(p => p.admin === "admin" || p.admin === "superadmin");
}

function senderIds(message) {
  return [message.key.participant, message.key.participantAlt].filter(Boolean).map(normalizeJid);
}

/** The group participant who sent this message (or null). */
function senderParticipant(message, metadata) {
  return senderIds(message).map(id => findParticipant(metadata, id)).find(Boolean) || null;
}

/** Who sent the message. In private chats there is no "participant", so the chat itself is the sender. */
function senderTag(sock, message) {
  const raw = message.key.participant || (message.key.fromMe ? sock.user?.id : message.key.remoteJid) || "";
  const jid = normalizeJid(raw);
  return { jid, tag: "@" + userPart(jid) };
}

/** Pass the group metadata inside groups, or null in private chats. */
function isOwnerSender(message, metadata) {
  if (message.key.fromMe) return true;
  if (!metadata) {
    return [message.key.remoteJid, message.key.remoteJidAlt].filter(Boolean).map(normalizeJid).includes(ownerJid);
  }
  const ids = senderIds(message);
  if (ids.includes(ownerJid)) return true;
  for (const id of ids) {
    const p = findParticipant(metadata, id);
    if (p && isOwnerParticipant(p)) return true;
  }
  return false;
}

async function getMetadata(sock, groupJid) {
  try {
    return await sock.groupMetadata(groupJid);
  } catch (error) {
    console.error("Could not fetch group metadata:", error?.message || error);
    return null;
  }
}

/* ───────────────────── Message helpers ───────────────────── */

function unwrapMessage(message) {
  let current = message || {};
  for (let i = 0; i < 6; i++) {
    const wrapped =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message;
    if (!wrapped) break;
    current = wrapped;
  }
  return current;
}

function getText(message) {
  const m = unwrapMessage(message);
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  ).trim();
}

function getContextInfo(message) {
  const m = unwrapMessage(message);
  for (const value of Object.values(m)) {
    if (value && typeof value === "object" && value.contextInfo) return value.contextInfo;
  }
  return null;
}

function isContactMessage(message) {
  const m = unwrapMessage(message);
  return Boolean(m.contactMessage || m.contactsArrayMessage);
}

/** A member mentioned this group in their Status (WhatsApp posts a special message in the group). */
function isGroupStatusMention(message) {
  const m = unwrapMessage(message);
  return Object.keys(m).some(key => /groupstatusmention|groupmentioned|statusmention/i.test(key));
}

/** Returns the replied-to message as a delete-ready key plus the author's JID. */
function getQuoted(sock, message, groupJid) {
  const context = getContextInfo(message.message);
  if (!context?.stanzaId) return null;
  const participant = context.participant ? normalizeJid(context.participant) : null;
  return {
    participant,
    key: {
      remoteJid: groupJid,
      id: context.stanzaId,
      participant: context.participant || undefined,
      fromMe: participant ? botIds(sock).includes(participant) : false
    }
  };
}

function botName(sock) {
  return sock.user?.name?.trim() || "Group Guard";
}

function reply(sock, groupJid, quotedMsg, text, mentions) {
  const content = mentions?.length ? { text, mentions } : { text };
  return sock.sendMessage(groupJid, content, quotedMsg ? { quoted: quotedMsg } : undefined);
}

function box(sock, title, lines) {
  return ["╭━━━『 " + botName(sock) + " 』━━━╮", "┃ ✦ " + title, "╰━━━━━━━━━━━━━━━━━━╯", ...lines].join("\n");
}

/** Remove a member and report whether WhatsApp accepted it. */
async function removeMember(sock, groupJid, participantId) {
  const result = await sock.groupParticipantsUpdate(groupJid, [participantId], "remove");
  const status = String(result?.[0]?.status ?? "200");
  return status === "200";
}

/** Promote a member to group admin and report whether WhatsApp accepted it. */
async function promoteMember(sock, groupJid, participantId) {
  const result = await sock.groupParticipantsUpdate(groupJid, [participantId], "promote");
  const status = String(result?.[0]?.status ?? "200");
  return status === "200";
}

/** Delete someone's message (needs admin) with one retry. */
async function deleteMessage(sock, groupJid, key) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await sock.sendMessage(groupJid, { delete: key });
      return true;
    } catch (error) {
      console.error("Delete failed:", error?.message || error);
      await new Promise(r => setTimeout(r, 800));
    }
  }
  return false;
}

/** Phone number typed in the command args -> JID (local 0xxxxxxxx numbers get the default country code). */
function numberFromArgs(args) {
  for (const a of args) {
    let digits = toAsciiDigits(a).replace(/\D/g, "");
    if (digits.length < 8) continue;
    if (digits.startsWith("0")) digits = DEFAULT_COUNTRY_CODE + digits.slice(1);
    return `${digits}@s.whatsapp.net`;
  }
  return null;
}

/**
 * Finds the member a command is aimed at: @mention first, then the replied-to message,
 * then a typed phone number. Returns { participant, quoted } or { error: "none" | "missing" }.
 */
function resolveMember(sock, message, groupJid, metadata, args) {
  const mentioned = getContextInfo(message.message)?.mentionedJid || [];
  const quoted = getQuoted(sock, message, groupJid);
  const raw = mentioned[0] || quoted?.participant || numberFromArgs(args);
  if (!raw) return { error: "none" };
  const participant = findParticipant(metadata, raw);
  if (!participant) return { error: "missing" };
  return { participant, quoted };
}

/* ───────────────────────── Games config ───────────────────────── */

const GAME_COOLDOWN_MS = 3000;
const cooldowns = new Map();
const guessGames = new Map();
const GUESS_REWARD = 50;
const WORD_REWARD = 10;
const WORD_TIME_MS = 60 * 1000;
const wordGames = new Map();

/* ───────────────────────── Menu ───────────────────────── */

function menuText(sock) {
  const p = PREFIX;
  const row = (cmd, desc) => "┃ ❖ " + cmd + "  ❯  " + desc;
  const end = "┗━━━━━━━━━━━━━━━━━━━━━━━┛";

  return [
    "╭┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈╮",
    "    🐞  ✦  *" + botName(sock) + "*  ✦  🐈",
    "       ⚜️  𝑷𝒂𝒓𝒊𝒔  𝑬𝒅𝒊𝒕𝒊𝒐𝒏  ⚜️",
    "╰┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈╯",
    "",
    "🗼 _Creator_  ❯  " + CREATOR,
    "🌸 _Prefix_   ❯  " + p + "   (و ! شغالة برضو)",
    "",
    "┏━━━ 👑 *الممالك · KINGDOMS* ━━━┓",
    row(p + "مملكة", "شوف مملكتك (أو رد/منشن على حد)"),
    row(p + "متجر", "اشتري جنود وأسلحة ودفاعات"),
    row(p + "وحش", "حارب الوحوش واكسب فلوس"),
    row(p + "هجوم @عضو", "غير على مملكة حد"),
    row(p + "طور", "طوّر قلعتك"),
    row(p + "تحويل @عضو 100", "حوّل فلوس لمملكة تانية"),
    row(p + "رهان 100 احمر", "اكسب الضعف أو اخسر"),
    row(p + "ترتيب", "أقوى الممالك"),
    end,
    "",
    "┏━━━ 🎮 *الألعاب · GAMES* ━━━┓",
    row(p + "guess", "خمّن الرقم (1-50) • " + GUESS_REWARD + "💰"),
    row(p + "كتابة", "أول واحد يكتب الكلمة • " + WORD_REWARD + "💰"),
    row(p + "تفكيك", "اكتب الكلمة حرف حرف • " + WORD_REWARD + "💰"),
    end,
    "",
    "┏━━━ 🎵 *الموسيقى · MUSIC* ━━━┓",
    row(p + "p <اسم الأغنية>", "بدوّر في يوتيوب وببعتلك الصوت"),
    end,
    "",
    "┏━━━ ⚠️ *الإنذارات · WARNINGS* ━━━┓",
    row(p + "انذاراتي", "شوف إنذاراتك"),
    row(p + "انذارات @عضو", "إنذارات عضو (منشن أو رقم أو رد)"),
    row(p + "s", "إنذار لعضو 🛡️ مشرفين بس (رد أو منشن أو رقم)"),
    "┃ " + STRIKE_LIMIT + " إنذارات = طرد تلقائي",
    end,
    "",
    "┏━━━ 🛡️ *الإدارة · MODERATION* 🔒 ━━━┓",
    row(p + "k", "طرد عضو (رد أو منشن)"),
    row(p + "a / " + p + "add", "رفع مشرف (رد أو منشن أو رقم)"),
    row(p + "add coin 500", "زوّد فلوس (منشن/رقم/رد، أو لنفسك)"),
    row(p + "d", "مسح رسالة (رد عليها)"),
    row(p + "منع_جهات", "حماية: جهات الاتصال + منشن الجروب في الستوري"),
    row(p + "منع_جهات قفل", "إيقاف الحماية"),
    end,
    "",
    "┏━━━ ⚙️ *التحكم · CONTROL* 🔒 ━━━┓",
    row(p + "بوت قفل / فتح", "الشات ده بس"),
    row(p + "بوت قفل الجروبات", "كل الجروبات"),
    row(p + "بوت قفل الخاص", "كل الشاتات الخاصة"),
    row(p + "بوت قفل كله", "كل حاجة"),
    row(p + "games on / off", "تشغيل/إيقاف الألعاب هنا"),
    end,
    "",
    "📜 " + p + "m / " + p + "menu  ❯  القائمة دي",
    "🔒 = للمالك بس",
    "",
    "┈┈┈┈  🐞 Spots on!  ✦  🐈 Claws out!  ┈┈┈┈",
    "⚜️ " + CREATOR + " ⚜️"
  ].join("\n");
}

/* ───────────────────────── Guess game ───────────────────────── */

function onCooldown(key, ms = GAME_COOLDOWN_MS) {
  const now = Date.now();
  if (cooldowns.size > 500) cooldowns.clear();
  if (now - (cooldowns.get(key) || 0) < ms) return true;
  cooldowns.set(key, now);
  return false;
}

const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

async function handleGuess(sock, message, args, groupJid) {
  const { jid, tag } = senderTag(sock, message);
  if (onCooldown(`${jid}:guess`)) return;
  const say = (text, mentions) => reply(sock, groupJid, message, text, mentions);

  let game = guessGames.get(groupJid);
  if (game && game.expires < Date.now()) {
    guessGames.delete(groupJid);
    game = null;
  }

  if (!args[0]) {
    if (game) {
      return say(`🔢 A round is already running (${game.attempts} guesses so far).\nGuess with ${PREFIX}guess <1-50>`);
    }
    guessGames.set(groupJid, { secret: rand(1, 50), attempts: 0, expires: Date.now() + 10 * 60 * 1000 });
    return say(`🔢 New round started!\nI'm thinking of a number between 1 and 50.\nGuess with ${PREFIX}guess <number>`);
  }

  const n = Number(toAsciiDigits(args[0]));
  if (!Number.isInteger(n) || n < 1 || n > 50) return say("Pick a whole number between 1 and 50.");
  if (!game) return say(`No round is running. Start one with ${PREFIX}guess`);

  game.attempts += 1;
  if (n === game.secret) {
    guessGames.delete(groupJid);
    const rewarded = await rewardGold(sock, message, groupJid, GUESS_REWARD);
    return say(
      `🏆 ${tag} got it! The number was ${n}.\nTotal guesses: ${game.attempts}${rewarded ? `\n💰 +${GUESS_REWARD} gold added to your kingdom.` : ""}`,
      [jid]
    );
  }
  return say(n < game.secret ? "⬆️ Higher!" : "⬇️ Lower!");
}

/* ───────────────────────── Word games (كتابة / تفكيك) ─────────────────────────
   The bot posts a word. First member to answer correctly wins gold.
   كتابة  -> type the word exactly      تفكيك -> type it letter by letter (ن ا ر و ت)
──────────────────────────────────────────────────────────────── */

const WORDS = [
  "ناروتو", "لوفي", "غوكو", "بيكاتشو", "كتاب", "مدرسة", "سيارة", "طيارة", "شجرة", "قمر",
  "شمس", "نجمة", "بحر", "جبل", "صحراء", "نهر", "مطر", "ثلج", "نار", "ورقة",
  "قلم", "كرسي", "طاولة", "شباك", "باب", "مفتاح", "ساعة", "تليفون", "كمبيوتر", "لوحة",
  "موز", "تفاحة", "برتقال", "عنب", "بطيخ", "مانجو", "شوكولاتة", "بيتزا", "برجر", "أسد",
  "نمر", "فيل", "زرافة", "حصان", "قطة", "كلب", "عصفور", "فراشة", "سمكة", "قلعة"
];

/** Forgiving comparison: ignores diacritics, hamza forms, ة/ه, ى/ي and extra spaces. */
const normalizeWord = s =>
  String(s)
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function wordAnswerMatches(game, text) {
  const answer = normalizeWord(text);
  const target = normalizeWord(game.word);
  if (!answer) return false;
  if (game.mode === "type") return answer === target;
  // "split": one letter per token, e.g. "ن ا ر و ت"
  const tokens = answer.split(" ");
  return tokens.length === Array.from(target).length && tokens.join("") === target;
}

async function handleWordGame(sock, message, mode, groupJid) {
  const { jid } = senderTag(sock, message);
  if (onCooldown(`${jid}:word`)) return;
  const say = (lines, mentions) =>
    reply(sock, groupJid, message, box(sock, mode === "split" ? "لعبة التفكيك" : "لعبة الكتابة", ["", ...lines]), mentions);

  let game = wordGames.get(groupJid);
  if (game && game.expires < Date.now()) {
    wordGames.delete(groupJid);
    game = null;
  }
  if (game) {
    await say(["في جولة شغالة دلوقتي ⏳", "اكتب الكلمة قبل ما الوقت يخلص."]);
    return;
  }

  const word = WORDS[rand(0, WORDS.length - 1)];
  wordGames.set(groupJid, { mode, word, expires: Date.now() + WORD_TIME_MS });
  if (mode === "split") {
    await say([`🧩 فكّك الكلمة دي: 『 ${word} 』`, "اكتبها حرف حرف بمسافات بينهم.", `أول واحد يكسب 💰 ${WORD_REWARD} • عندك دقيقة ⏱️`]);
  } else {
    await say([`✍️ اكتب الكلمة دي: 『 ${word} 』`, `أول واحد يكتبها صح يكسب 💰 ${WORD_REWARD} • عندك دقيقة ⏱️`]);
  }
}

async function handleWordAnswer(sock, message, text, groupJid) {
  const game = wordGames.get(groupJid);
  if (!game) return;
  if (game.expires < Date.now()) {
    wordGames.delete(groupJid);
    return;
  }
  const settings = groupSettings[groupJid];
  if (isChatDisabled(groupJid) || settings?.games === false) return;
  if (!wordAnswerMatches(game, text)) return;

  wordGames.delete(groupJid); // first correct answer wins; remove before any await
  const { jid, tag } = senderTag(sock, message);
  const rewarded = await rewardGold(sock, message, groupJid, WORD_REWARD);
  const lines = ["", `🏆 ${tag} كسب!`];
  if (rewarded) lines.push(`💰 +${WORD_REWARD} فلوس اتضافت لمملكتك`);
  await reply(sock, groupJid, message, box(sock, game.mode === "split" ? "لعبة التفكيك" : "لعبة الكتابة", lines), [jid]);
}

/* ───────────────────────── Music (p) ─────────────────────────
   Searches YouTube, sends the thumbnail + title + duration, then the audio.
   Audio is sent as AAC (m4a) because WhatsApp can play it directly without
   needing ffmpeg on the server.
──────────────────────────────────────────────────────────────── */

const yt = new Ytdl();
const PLAY_MAX_MINUTES = Math.max(1, Number(process.env.PLAY_MAX_MINUTES || 10));
const PLAY_COOLDOWN_MS = 15000;
const PLAY_OWNER_ONLY = process.env.PLAY_OWNER_ONLY === "1";
let playBusy = false;

function formatDuration(totalSeconds = 0) {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = n => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

function bestThumbnail(video) {
  const sorted = [...(video.thumbnails || [])].sort((a, b) => (b.width || 0) - (a.width || 0));
  return sorted[0]?.url || `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`;
}

async function downloadAudio(videoId) {
  const stream = yt.download(videoId, {
    quality: Quality.HighestAudio,
    filter: { hasAudio: true, hasVideo: false, audioCodec: "mp4a" }
  });
  const timer = setTimeout(() => stream.destroy(new Error("Download timed out")), 150000);
  try {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}

async function handlePlay(sock, message, args, groupJid) {
  const say = text => reply(sock, groupJid, message, text);
  const query = args.join(" ").trim();

  if (!query) {
    return say(`🎵 Usage: ${PREFIX}p <song name>\nExample: ${PREFIX}p Believer Imagine Dragons`);
  }

  const { jid } = senderTag(sock, message);
  if (!message.key.fromMe && onCooldown(`${jid}:play`, PLAY_COOLDOWN_MS)) {
    return say("⏳ Please wait a few seconds before requesting another song.");
  }
  if (playBusy) return say("⏳ I'm still working on another song. Try again in a moment.");

  playBusy = true;
  try {
    await say(`🔎 Searching for "${query}"...`);

    const results = await yt.search(query, { limit: 8 });
    const maxSeconds = PLAY_MAX_MINUTES * 60;
    const video = results.find(
      v => !v.isLive && !v.isUpcoming && v.lengthSeconds && v.lengthSeconds <= maxSeconds
    );
    if (!video) {
      return say(`❌ No result found (songs longer than ${PLAY_MAX_MINUTES} minutes are skipped).`);
    }

    const caption = [
      `🎵 ${video.title}`,
      `⏱️ Duration: ${formatDuration(video.lengthSeconds)}`,
      video.author?.name ? `📺 Channel: ${video.author.name}` : "",
      `🔗 ${video.url}`
    ].filter(Boolean).join("\n");

    try {
      await sock.sendMessage(groupJid, { image: { url: bestThumbnail(video) }, caption }, { quoted: message });
    } catch (error) {
      console.error("Thumbnail failed:", error?.message || error);
      await say(caption);
    }

    const audio = await downloadAudio(video.id);
    await sock.sendMessage(groupJid, { audio, mimetype: "audio/mp4", ptt: false }, { quoted: message });
  } catch (error) {
    console.error("Play failed:", error?.code || "", error?.message || error);
    await say("❌ Couldn't fetch that song right now. Try another name or try again later.");
  } finally {
    playBusy = false;
  }
}

/* ───────────────────────── Kingdoms ───────────────────────── */

const KINGDOM_ALIASES = {
  "مملكة": "kingdom",
  "مملكه": "kingdom",
  "متجر": "shop",
  "وحش": "monster",
  "هجوم": "attack",
  "طور": "upgrade",
  "ترتيب": "top",
  "تحويل": "transfer",
  "رهان": "bet"
};

let savePromise = Promise.resolve();
function saveKingdoms() {
  savePromise = savePromise
    .then(async () => {
      const tmp = `${KINGDOMS_FILE}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(kingdoms));
      await fs.rename(tmp, KINGDOMS_FILE);
    })
    .catch(error => console.error("Could not save kingdoms:", error?.message || error));
  return savePromise;
}

const metaCache = new Map();
async function getMetadataCached(sock, groupJid) {
  const hit = metaCache.get(groupJid);
  if (hit && Date.now() - hit.at < 30_000) return hit.data;
  const data = await getMetadata(sock, groupJid);
  if (data) metaCache.set(groupJid, { data, at: Date.now() });
  return data;
}

/** Stable per-group player id for whoever sent the message. */
function identify(sock, message, metadata) {
  const raw = message.key.participant || (message.key.fromMe ? sock.user?.id : "") || "";
  const p = findParticipant(metadata, raw) || senderParticipant(message, metadata);
  const jid = p?.id || normalizeJid(raw);
  return { id: userPart(jid), jid };
}

/**
 * Works out who is playing and where their kingdom is stored.
 * Groups: one kingdom per member per group.  Private chats: one solo kingdom per person.
 */
async function playerContext(sock, message, chatJid) {
  if (isGroupChat(chatJid)) {
    const metadata = await getMetadataCached(sock, chatJid);
    if (!metadata) return null;
    const me = identify(sock, message, metadata);
    if (!me.id) return null;
    return { metadata, me, group: (kingdoms[chatJid] ||= {}), priv: false };
  }
  const jid = senderTag(sock, message).jid;
  const id = userPart(jid);
  if (!id) return null;
  return { metadata: null, me: { id, jid }, group: (kingdoms.private ||= {}), priv: true };
}

/** Adds gold to the sender's kingdom (founding it first if needed). Returns false if it could not be saved. */
async function rewardGold(sock, message, chatJid, amount) {
  try {
    const ctx = await playerContext(sock, message, chatJid);
    if (!ctx) return false;
    const mine = (ctx.group[ctx.me.id] ||= K.createKingdom(message.pushName?.trim(), Date.now()));
    mine.gold += amount;
    await saveKingdoms();
    return true;
  } catch (error) {
    console.error("Could not reward gold:", error?.message || error);
    return false;
  }
}

/** Target of هجوم / مملكة: first @mention, otherwise the replied-to member. */
function resolveTarget(sock, message, groupJid, metadata) {
  const mentioned = getContextInfo(message.message)?.mentionedJid || [];
  const quoted = getQuoted(sock, message, groupJid);
  const raw = mentioned[0] || quoted?.participant;
  if (!raw) return null;
  const p = findParticipant(metadata, raw);
  const jid = p?.id || normalizeJid(raw);
  return { id: userPart(jid), jid };
}

async function handleKingdom(sock, message, action, args, groupJid) {
  const ctx = await playerContext(sock, message, groupJid);
  if (!ctx) return;
  const { metadata, me, group, priv } = ctx;
  if (onCooldown(`${me.id}:kingdom`, 2000)) return;

  const now = Date.now();
  const send = (r, mentions) => reply(sock, groupJid, message, box(sock, r.title, r.lines), mentions);
  const note = (title, text) => send({ title, lines: ["", text] });
  const groupOnly = () => note("الجروبات بس", "الأمر ده بيشتغل جوه الجروبات بس 👥");

  if (action === "top") {
    if (priv) await groupOnly();
    else await send(K.leaderboardView(group));
    return;
  }

  // The first kingdom command founds your kingdom.
  let fresh = false;
  let mine = group[me.id];
  if (!mine) {
    mine = group[me.id] = K.createKingdom(message.pushName?.trim(), now);
    fresh = true;
  }
  const gain = K.collectIncome(mine, now);

  if (action === "kingdom") {
    const target = priv ? null : resolveTarget(sock, message, groupJid, metadata);
    if (target && target.id !== me.id) {
      const other = group[target.id];
      if (!other) await note("المملكة", "العضو ده لسه ماعملش مملكة.");
      else await send(K.kingdomView(other, now, { own: false }));
    } else {
      await send(K.kingdomView(mine, now, { gain, fresh }));
    }
  } else if (action === "shop") {
    if (!args.length) {
      await send(K.shopView(mine));
    } else {
      const parts = args.map(toAsciiDigits);
      let qty = 1;
      if (parts.length > 1 && /^\d+$/.test(parts[parts.length - 1])) qty = Number(parts.pop());
      await send(K.buy(mine, parts.join(" "), qty));
    }
  } else if (action === "monster") {
    await send(K.fightMonster(mine, now));
  } else if (action === "upgrade") {
    await send(K.upgrade(mine));
  } else if (action === "bet") {
    await send(K.bet(mine, args));
  } else if (action === "transfer") {
    if (priv) {
      await groupOnly();
    } else {
      const target = resolveTarget(sock, message, groupJid, metadata);
      const amount = Number(args.map(toAsciiDigits).find(a => /^\d+$/.test(a)));
      if (!target || !amount) {
        await note("التحويل", `اعمل منشن أو رد على رسالة العضو واكتب المبلغ:\n${PREFIX}تحويل @عضو 100`);
      } else if (target.id === me.id) {
        await note("التحويل", "مينفعش تحول لنفسك 😅");
      } else if (!group[target.id]) {
        await note("التحويل", "العضو ده لسه ماعملش مملكة.");
      } else if (mine.gold < amount) {
        await note("التحويل", `فلوسك مش كفاية. معاك: ${K.fmt(mine.gold)}💰`);
      } else {
        mine.gold -= amount;
        group[target.id].gold += amount;
        await send(
          { title: "التحويل", lines: ["", `💸 @${userPart(me.jid)} حوّل ${K.fmt(amount)}💰 لـ @${userPart(target.jid)}`, `💰 باقي معاك: ${K.fmt(mine.gold)}`] },
          [me.jid, target.jid]
        );
      }
    }
  } else if (action === "attack") {
    if (priv) {
      await groupOnly();
    } else {
      const target = resolveTarget(sock, message, groupJid, metadata);
      if (!target) {
        await note("الحرب", `اعمل منشن أو رد على رسالة اللي عايز تهاجمه:\n${PREFIX}هجوم @عضو`);
      } else if (target.id === me.id) {
        await note("الحرب", "مينفعش تهاجم نفسك 😅");
      } else if (!group[target.id]) {
        await note("الحرب", "العضو ده لسه ماعملش مملكة.");
      } else {
        const foe = group[target.id];
        K.collectIncome(foe, now);
        const r = K.attackKingdom(mine, foe, now);
        if (r.ok) {
          r.lines.splice(1, 0, `⚔️ @${userPart(me.jid)} هاجم @${userPart(target.jid)}!`);
          await send(r, [me.jid, target.jid]);
        } else {
          await send(r);
        }
      }
    }
  }

  await saveKingdoms();
}

/**
 * Owner only:  .add coin <amount> [@member | number | reply]
 * No target = the owner's own kingdom. A minus amount (-500) removes coins.
 */
async function handleAddCoin(sock, message, rest, groupJid) {
  const say = (title, lines, mentions) => reply(sock, groupJid, message, box(sock, title, ["", ...lines]), mentions);
  const usage = () =>
    say("ADD COIN", [
      `${PREFIX}add coin 500 @member`,
      `${PREFIX}add coin 500 201012345678`,
      `${PREFIX}add coin 500   (reply to the member's message)`,
      "No target = your own kingdom. Use -500 to take coins away."
    ]);

  const tokens = rest.map(toAsciiDigits);
  const amountIndex = tokens.findIndex(t => /^[+-]?\d{1,7}$/.test(t));
  if (amountIndex === -1) return usage();
  const amount = Number(tokens[amountIndex]);
  if (!amount) return usage();

  const ctx = await playerContext(sock, message, groupJid);
  if (!ctx) {
    await say("ADD COIN", ["❌ Couldn't read this chat. Try again in a moment."]);
    return;
  }

  let targetId = ctx.me.id;
  let targetJid = ctx.me.jid;
  let isSelf = true;

  if (!ctx.priv) {
    const mentioned = getContextInfo(message.message)?.mentionedJid || [];
    const quoted = getQuoted(sock, message, groupJid);
    const typed = numberFromArgs(tokens.filter((_, i) => i !== amountIndex));
    const raw = mentioned[0] || quoted?.participant || typed;
    if (raw) {
      const p = findParticipant(ctx.metadata, raw);
      if (!p) {
        await say("ADD COIN", ["That person isn't in this group.", "If you typed a number, try mentioning them instead."]);
        return;
      }
      targetId = userPart(p.id);
      targetJid = p.id;
      isSelf = targetId === ctx.me.id;
    }
  }

  const target = (ctx.group[targetId] ||= K.createKingdom(isSelf ? message.pushName?.trim() : undefined, Date.now()));
  target.gold = Math.max(0, target.gold + amount);
  await saveKingdoms();

  await say(
    "ADD COIN",
    [
      `${amount > 0 ? "✅ Added" : "✅ Removed"} ${K.fmt(Math.abs(amount))}💰 ${amount > 0 ? "to" : "from"} @${userPart(targetJid)}`,
      `💰 Balance: ${K.fmt(target.gold)}`
    ],
    [targetJid]
  );
}

/* ───────────────────── Warnings (strikes) ─────────────────────
   Used by: contact-card protection, group mentioned in a Status,
   and the admin command  .s
   3 warnings = automatic kick.
──────────────────────────────────────────────────────────────── */

const strikeKeyFor = (groupJid, memberId) => `${groupJid}:${userPart(memberId)}`;

/**
 * Gives one warning to a member, optionally deleting a message, and kicks at the limit.
 * headline uses {user} as a placeholder for the member's @tag.
 */
async function giveStrike(sock, groupJid, metadata, targetId, { headline, reason = "", deleteKey = null, tagAdmins = false }) {
  const botAdmin = isBotAdmin(sock, metadata);

  let deleted = false;
  if (deleteKey && botAdmin) deleted = await deleteMessage(sock, groupJid, deleteKey);

  const strikeKey = strikeKeyFor(groupJid, targetId);
  strikes[strikeKey] = (strikes[strikeKey] || 0) + 1;
  const count = strikes[strikeKey];
  await writeJson(STRIKES_FILE, strikes);

  const admins = tagAdmins ? groupAdmins(metadata).map(p => p.id) : [];
  const lines = ["", headline.replace("{user}", "@" + userPart(targetId))];
  if (reason) lines.push(`Reason: ${reason}`);
  lines.push(`Strike: ${count}/${STRIKE_LIMIT}`);
  if (deleteKey) {
    lines.push(
      botAdmin
        ? deleted ? "🗑️ Message deleted." : "⚠️ I couldn't delete the message."
        : "⚠️ I'm not a group admin, so I couldn't delete the message."
    );
  }
  if (admins.length) lines.push(admins.map(id => "@" + userPart(id)).join(" "));

  await sock.sendMessage(groupJid, {
    text: box(sock, "SECURITY ALERT", lines),
    mentions: [targetId, ...admins]
  });

  if (count < STRIKE_LIMIT) return count;

  if (!botAdmin) {
    await sock.sendMessage(groupJid, {
      text: box(sock, "SECURITY", ["", "Strike limit reached, but I'm not a group admin so I can't kick."])
    });
    return count;
  }

  try {
    const ok = await removeMember(sock, groupJid, targetId);
    if (ok) {
      delete strikes[strikeKey];
      await writeJson(STRIKES_FILE, strikes);
    }
    await sock.sendMessage(groupJid, {
      text: box(sock, "SECURITY", [
        "",
        ok ? `🚫 Member removed after ${STRIKE_LIMIT} strikes.` : "❌ WhatsApp refused the removal request."
      ])
    });
  } catch (error) {
    console.error("Could not remove member:", error?.message || error);
    await sock.sendMessage(groupJid, {
      text: box(sock, "SECURITY", ["", "❌ Couldn't remove the member. Check my admin permissions."])
    });
  }
  return count;
}

/** Automatic protection: contact cards and group mentions in a Status. */
async function handleProtection(sock, message, groupJid, kind) {
  if (message.key.fromMe || isChatDisabled(groupJid)) return;
  if (!groupSettings[groupJid]?.contactProtection) return;

  const metadata = await getMetadata(sock, groupJid);
  if (!metadata) return;

  // Owner and group admins are exempt.
  if (isOwnerSender(message, metadata)) return;
  const author = senderParticipant(message, metadata);
  if (author?.admin) return;

  const senderId = author?.id || normalizeJid(message.key.participant || "");
  if (!senderId) return;

  await giveStrike(sock, groupJid, metadata, senderId, {
    headline: kind === "contact" ? "Contact card detected from {user}." : "{user} mentioned this group in a Status.",
    deleteKey: message.key,
    tagAdmins: true
  });
}

/** .s  — an admin warns a member (reply, mention or number). Replying also deletes that message. */
async function handleWarnCommand(sock, message, args, groupJid) {
  const say = lines => reply(sock, groupJid, message, box(sock, "WARNING", ["", ...lines]));

  const metadata = await getMetadata(sock, groupJid);
  if (!metadata) return;

  const author = senderParticipant(message, metadata);
  if (!isOwnerSender(message, metadata) && !author?.admin) {
    await say(["Only group admins can give warnings."]);
    return;
  }

  const found = resolveMember(sock, message, groupJid, metadata, args);
  if (found.error === "none") {
    await say([`Reply to the member's message, mention them, or type their number:`, `${PREFIX}s  (reply)`, `${PREFIX}s @member reason`, `${PREFIX}s 201012345678`]);
    return;
  }
  if (found.error === "missing") {
    await say(["That person isn't in this group.", "If you typed a number, try mentioning them instead."]);
    return;
  }

  const target = found.participant;
  if (isBotParticipant(sock, target) || isOwnerParticipant(target) || target.admin) {
    await say(["I can't warn the bot, the owner or a group admin."]);
    return;
  }

  // Delete the replied-to message only if it belongs to the warned member.
  const quotedAuthor = found.quoted?.participant ? findParticipant(metadata, found.quoted.participant) : null;
  const deleteKey = quotedAuthor && quotedAuthor.id === target.id ? found.quoted.key : null;

  const reason = args
    .filter(a => !a.startsWith("@") && toAsciiDigits(a).replace(/\D/g, "").length < 7)
    .join(" ")
    .trim();

  await giveStrike(sock, groupJid, metadata, target.id, {
    headline: "{user} received a warning from an admin.",
    reason,
    deleteKey
  });
}

/** .انذارات @member  /  .انذاراتي */
async function handleWarningsView(sock, message, args, groupJid, own) {
  const say = (lines, mentions) => reply(sock, groupJid, message, box(sock, "WARNINGS", ["", ...lines]), mentions);

  const metadata = await getMetadata(sock, groupJid);
  if (!metadata) return;

  let target;
  if (own) {
    target = senderParticipant(message, metadata);
    if (!target) {
      await say(["Couldn't identify you in this group."]);
      return;
    }
  } else {
    const found = resolveMember(sock, message, groupJid, metadata, args);
    if (found.error === "none") {
      await say([`Mention the member, reply to their message, or type their number:`, `${PREFIX}انذارات @member`, `${PREFIX}انذارات 201012345678`]);
      return;
    }
    if (found.error === "missing") {
      await say(["That person isn't in this group."]);
      return;
    }
    target = found.participant;
  }

  const count = strikes[strikeKeyFor(groupJid, target.id)] || 0;
  await say([`@${userPart(target.id)}`, `Warnings: ${count}/${STRIKE_LIMIT}`], [target.id]);
}

/* ───────────────────────── Commands ───────────────────────── */

const OWNER_COMMANDS = new Set(["k", "a", "add", "addcoin", "d", "منع_جهات", "games", "بوت", "bot"]);
const COIN_WORDS = new Set(["coin", "coins", "عملة", "عملات", "فلوس"]);

/** body = the message text with the prefix already removed. */
async function handleCommand(sock, message, body, groupJid) {
  const [rawCommand, ...args] = body.trim().split(/\s+/);
  const command = (rawCommand || "").toLowerCase().replace(/[أإآ]/g, "ا");
  if (!command) return;

  const say = text => reply(sock, groupJid, message, text);
  const inGroup = isGroupChat(groupJid);

  // When the bot is switched off in this chat, only the on/off command still works.
  if (isChatDisabled(groupJid) && command !== "بوت" && command !== "bot") return;

  // Public commands
  if (command === "m" || command === "menu") {
    await sock.sendMessage(groupJid, { text: menuText(sock) });
    return;
  }

  if (command === "p" || command === "play") {
    if (PLAY_OWNER_ONLY) {
      const meta = inGroup ? await getMetadata(sock, groupJid) : null;
      if ((inGroup && !meta) || !isOwnerSender(message, meta)) return;
    }
    await handlePlay(sock, message, args, groupJid);
    return;
  }

  if (command === "guess") {
    if (groupSettings[groupJid]?.games === false) return;
    await handleGuess(sock, message, args, groupJid);
    return;
  }

  if (command === "كتابة" || command === "كتابه" || command === "تفكيك") {
    if (groupSettings[groupJid]?.games === false) return;
    await handleWordGame(sock, message, command === "تفكيك" ? "split" : "type", groupJid);
    return;
  }

  if (KINGDOM_ALIASES[command]) {
    if (groupSettings[groupJid]?.games === false) return;
    await handleKingdom(sock, message, KINGDOM_ALIASES[command], args, groupJid);
    return;
  }

  // Warnings
  if (command === "s" || command === "انذارات" || command === "انذاراتي") {
    if (!inGroup) {
      await say(box(sock, "GROUP ONLY", ["", "This command only works inside groups."]));
      return;
    }
    if (command === "s") await handleWarnCommand(sock, message, args, groupJid);
    else await handleWarningsView(sock, message, args, groupJid, command === "انذاراتي");
    return;
  }

  // Owner-only commands
  if (!OWNER_COMMANDS.has(command)) return;

  const metadata = inGroup ? await getMetadata(sock, groupJid) : null;
  if (inGroup && !metadata) return;

  // Owner-only commands are silently ignored for everyone else.
  if (!isOwnerSender(message, metadata)) return;

  const isCoinCommand =
    command === "addcoin" || (command === "add" && COIN_WORDS.has(String(args[0] || "").toLowerCase()));

  // In private chats only: games, bot on/off and add coin.
  if (!inGroup && !["games", "بوت", "bot"].includes(command) && !isCoinCommand) {
    await say(box(sock, "GROUP ONLY", ["", "This command only works inside groups."]));
    return;
  }

  if (isCoinCommand) {
    await handleAddCoin(sock, message, command === "addcoin" ? args : args.slice(1), groupJid);
    return;
  }

  const botAdmin = inGroup ? isBotAdmin(sock, metadata) : false;

  if (command === "بوت" || command === "bot") {
    const mode = (args[0] || "").toLowerCase();
    const off = ["قفل", "اقفل", "ايقاف", "إيقاف", "طفي", "off"].includes(mode);
    const on = ["فتح", "افتح", "تشغيل", "شغل", "on"].includes(mode);
    const p = PREFIX;
    const g = groupSettings._global || {};
    const stateOf = isOff => (isOff ? "🔕 مقفول" : "🔔 شغال");

    if (!off && !on) {
      await say(box(sock, "التحكم في البوت", [
        "",
        `📍 هنا: ${stateOf(isChatDisabled(groupJid))}`,
        `👥 كل الجروبات: ${stateOf(g.groupsOff)}`,
        `💬 كل الشاتات الخاصة: ${stateOf(g.privateOff)}`,
        "",
        `${p}بوت قفل / فتح  ➜ الشات ده بس`,
        `${p}بوت قفل الجروبات  ➜ كل الجروبات`,
        `${p}بوت قفل الخاص  ➜ كل الشاتات الخاصة`,
        `${p}بوت قفل كله  ➜ كل حاجة`,
        "(وبـ «فتح» بدل «قفل» عشان يرجع)"
      ]));
      return;
    }

    // Which scope? Words after the mode: الجروبات / الخاص / كله. Nothing = this chat only.
    const words = args.slice(1).map(w => w.replace(/^ال/, "")).filter(Boolean);
    const wantsGroups = words.some(w => ["جروبات", "groups"].includes(w));
    const wantsPrivate = words.some(w => ["خاص", "خاصه", "خاصة", "private", "dm"].includes(w));
    const wantsAll = !wantsGroups && !wantsPrivate && words.some(w => ["كل", "كله", "كلها", "all"].includes(w));

    if (words.length && !wantsGroups && !wantsPrivate && !wantsAll) {
      await say(box(sock, "التحكم في البوت", ["", "مفهمتش المقصود 🤔", `جرّب: ${p}بوت ${off ? "قفل" : "فتح"} الجروبات  أو  الخاص  أو  كله`]));
      return;
    }

    const verb = off ? "اتقفل" : "اشتغل";
    const icon = off ? "🔕" : "🔔";
    const undo = `${p}بوت ${off ? "فتح" : "قفل"}`;

    if (wantsAll) {
      await setBotState("all", off);
      await say(box(sock, "التحكم في البوت", ["", `${icon} البوت ${verb} في كل الجروبات وكل الشاتات الخاصة.`, `للعكس: ${undo} كله`]));
    } else if (wantsGroups) {
      await setBotState("groups", off);
      await say(box(sock, "التحكم في البوت", ["", `${icon} البوت ${verb} في كل الجروبات.`, `للعكس: ${undo} الجروبات`, `أو ${undo} جوه جروب معين لوحده.`]));
    } else if (wantsPrivate) {
      await setBotState("private", off);
      await say(box(sock, "التحكم في البوت", ["", `${icon} البوت ${verb} في كل الشاتات الخاصة.`, `للعكس: ${undo} الخاص`, `أو ${undo} جوه شات معين لوحده.`]));
    } else {
      await updateSettings(groupJid, { disabled: off });
      await say(box(sock, "التحكم في البوت", ["", `${icon} البوت ${verb} في ${inGroup ? "الجروب" : "الشات"} ده.`, `للعكس اكتب: ${undo}`]));
    }
    return;
  }

  if (command === "منع_جهات") {
    const turnOff = (args[0] || "") === "قفل";
    await updateSettings(groupJid, { contactProtection: !turnOff });
    const lines = ["", turnOff ? "Status: ❌ DISABLED" : "Status: ✅ ENABLED"];
    if (!turnOff) {
      lines.push("Protects against: contact cards + group mentions in a Status");
      lines.push(`Strike limit: ${STRIKE_LIMIT}`);
      if (!botAdmin) lines.push("⚠️ I'm not a group admin yet, so I can't delete messages or kick.");
    }
    await say(box(sock, "GROUP PROTECTION", lines));
    return;
  }

  if (command === "games") {
    const mode = (args[0] || "").toLowerCase();
    if (mode !== "on" && mode !== "off") {
      await say(`Usage: ${PREFIX}games on | off`);
      return;
    }
    await updateSettings(groupJid, { games: mode === "on" });
    await say(box(sock, "MINI-GAMES", ["", mode === "on" ? "Status: ✅ ENABLED" : "Status: ❌ DISABLED"]));
    return;
  }

  const quoted = getQuoted(sock, message, groupJid);

  if (command === "a" || command === "add") {
    const mentioned = getContextInfo(message.message)?.mentionedJid || [];
    let targetJid = mentioned[0] || quoted?.participant || null;

    if (!targetJid && args.length) {
      let digits = args.map(toAsciiDigits).join("").replace(/\D/g, "");
      if (digits.length >= 7) {
        if (digits.startsWith("0")) digits = DEFAULT_COUNTRY_CODE + digits.slice(1);
        targetJid = `${digits}@s.whatsapp.net`;
      }
    }
    if (!targetJid) {
      await say(box(sock, "PROMOTE", ["", "Mention the member, reply to their message, or type their number:", `${PREFIX}a @member`, `${PREFIX}a 201012345678`]));
      return;
    }

    const target = findParticipant(metadata, targetJid);
    if (!target) {
      await say(box(sock, "PROMOTE", ["", "That person isn't in this group.", "If you typed a number, try mentioning them instead (WhatsApp hides numbers in some groups)."]));
      return;
    }
    if (target.admin) {
      await say(box(sock, "PROMOTE", ["", "They're already a group admin."]));
      return;
    }
    if (!botAdmin) {
      await say(box(sock, "PROMOTE", ["", "I need to be a group admin to promote members."]));
      return;
    }
    try {
      const ok = await promoteMember(sock, groupJid, target.id);
      await reply(
        sock,
        groupJid,
        message,
        box(sock, "PROMOTE", ["", ok ? `✅ @${userPart(target.id)} is now a group admin.` : "❌ WhatsApp refused the request."]),
        ok ? [target.id] : undefined
      );
    } catch (error) {
      console.error("Promote failed:", error?.message || error);
      await say(box(sock, "PROMOTE", ["", "❌ Couldn't promote the member."]));
    }
    return;
  }

  if (command === "d") {
    if (!quoted) {
      await say(box(sock, "DELETE", ["", "Reply to the message you want to delete."]));
      return;
    }
    if (!quoted.key.fromMe && !botAdmin) {
      await say(box(sock, "DELETE", ["", "I need to be a group admin to delete members' messages."]));
      return;
    }
    const ok = await deleteMessage(sock, groupJid, quoted.key);
    if (!ok) await say(box(sock, "DELETE", ["", "Couldn't delete that message."]));
    return;
  }

  if (command === "k") {
    const mentioned = getContextInfo(message.message)?.mentionedJid || [];
    const targetJid = mentioned[0] || quoted?.participant;
    if (!targetJid) {
      await say(box(sock, "KICK", ["", `Mention the member (${PREFIX}k @member) or reply to their message.`]));
      return;
    }
    const target = findParticipant(metadata, targetJid);
    if (!target) {
      await say(box(sock, "KICK", ["", "That member is no longer in the group."]));
      return;
    }
    if (isBotParticipant(sock, target) || isOwnerParticipant(target)) {
      await say(box(sock, "KICK", ["", "I can't remove that account."]));
      return;
    }
    if (!botAdmin) {
      await say(box(sock, "KICK", ["", "I need to be a group admin to remove members."]));
      return;
    }
    try {
      const ok = await removeMember(sock, groupJid, target.id);
      await say(box(sock, "KICK", ["", ok ? "✅ Member removed." : "❌ WhatsApp refused the request (the target may be the group creator)."]));
    } catch (error) {
      console.error("Kick failed:", error?.message || error);
      await say(box(sock, "KICK", ["", "❌ Couldn't remove the member."]));
    }
  }
}

/* ───────────────────────── Bot startup ───────────────────────── */

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  console.log("Starting bot...");
  console.log(state.creds.registered ? "Saved session found." : "No saved session yet, waiting for QR / pairing code...");

  // Fetch the live WhatsApp Web version. The bundled Baileys version can be
  // outdated and may be rejected by WhatsApp with HTTP 405.
  let version;
  try {
    const latest = await Promise.race([
      fetchLatestWaWebVersion(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Live WhatsApp version lookup timed out after 15 seconds")), 15000)
      )
    ]);

    if (!latest?.version || !Array.isArray(latest.version)) {
      throw latest?.error || new Error("The live WhatsApp version response did not contain a valid version.");
    }

    version = latest.version;
    console.log("Using live WhatsApp Web version:", version.join("."));
  } catch (error) {
    console.error("Could not fetch the live WhatsApp Web version:", error?.message || error);
    console.error("Bot startup stopped instead of trying a potentially outdated version.");
    throw error;
  }

  const sock = makeWASocket({
    auth: state,
    logger,
    version,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on("creds.update", saveCreds);

  let pairingRequested = false;

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect, qr } = update;
    if (connection === "connecting") console.log("Connecting to WhatsApp...");

    if (qr) {
      if (PAIRING_NUMBER && !state.creds.registered) {
        if (!pairingRequested) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(PAIRING_NUMBER);
            console.log(`\nPairing code: ${code}\nWhatsApp > Linked devices > Link with phone number instead.\n`);
          } catch (error) {
            console.error("Could not request a pairing code:", error?.message || error);
          }
        }
      } else {
        console.log("\nScan this QR with WhatsApp > Linked devices:\n");
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection === "open") {
      console.log("WhatsApp account connected successfully.");
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.error("Connection closed. Status:", statusCode || "unknown");

      if (statusCode === DisconnectReason.loggedOut) {
        console.error("Session logged out. Delete the auth_info folder and pair again.");
        process.exit(1);
      }

      console.log("Reconnecting in 3 seconds...");
      setTimeout(() => {
        startBot().catch(error => {
          console.error("Reconnect failed:", error);
          process.exit(1);
        });
      }, 3000);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const message of messages) {
      try {
        // Live messages only; "append" is accepted for the owner's own recent messages.
        if (type !== "notify") {
          const age = Date.now() / 1000 - Number(message.messageTimestamp || 0);
          if (type !== "append" || !message.key.fromMe || age > 30) continue;
        }

        // The "groupJid" name is kept for the chat id; it is a private chat id when not a group.
        const groupJid = message.key.remoteJid || "";
        const inGroup = isGroupChat(groupJid);
        const inPrivate = groupJid.endsWith("@s.whatsapp.net") || groupJid.endsWith("@lid");
        if ((!inGroup && !inPrivate) || !message.message) continue;

        if (process.env.DEBUG_MSG === "1") {
          console.log("MSG types:", Object.keys(unwrapMessage(message.message)).join(", "));
        }

        const text = getText(message.message);
        const usedPrefix = text ? PREFIXES.find(p => text.startsWith(p)) : null;
        if (usedPrefix) {
          await handleCommand(sock, message, text.slice(usedPrefix.length), groupJid);
        } else if (text && wordGames.has(groupJid)) {
          await handleWordAnswer(sock, message, text, groupJid);
        }

        if (inGroup && isContactMessage(message.message)) {
          await handleProtection(sock, message, groupJid, "contact");
        } else if (inGroup && isGroupStatusMention(message.message)) {
          await handleProtection(sock, message, groupJid, "status");
        }
      } catch (error) {
        console.error("Message handling error:", error?.message || error);
      }
    }
  });
}

startBot().catch(error => {
  console.error("Bot failed to start:", error);
  process.exit(1);
});
