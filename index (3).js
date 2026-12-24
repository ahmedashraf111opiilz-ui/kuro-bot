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
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { Ytdl } from "@distube/ytdl-core";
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
const MSGSTATS_FILE = path.join(DATA_DIR, "msg-stats.json");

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
let msgStats = await readJson(MSGSTATS_FILE, {});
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

/* ───────────────────── Message look (Winter design) ─────────────────────
   Every message follows one quiet layout:
     ❄ ▍ *Title*
     ┈┈┈┈┈┈ ✦ ┈┈┈┈┈┈
     plain lines
   RLM forces each line to start from the right, and LRE..PDF keeps a
   command such as ".متجر" looking exactly like it is typed.
──────────────────────────────────────────────────────────────── */

const RLM = "\u200F";
const LRE = "\u202A";
const PDF = "\u202C";
const MARK = "▍"; // also used to recognise the bot's own messages
const RULE = "┈┈┈┈┈┈ ✦ ┈┈┈┈┈┈";

const ltr = text => LRE + text + PDF;

function box(sock, title, lines = []) {
  const body = [...lines];
  while (body.length && body[0] === "") body.shift();
  return [RLM + "❄ " + MARK + " *" + title + "*", RLM + RULE, ...body.map(l => (l ? RLM + l : ""))].join("\n");
}

/** Plain text that still starts from the right. */
const plain = text => RLM + text;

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

/** Real chat content only (no reactions, protocol or key-sync messages). */
function isCountableMessage(message) {
  const m = unwrapMessage(message);
  return Object.keys(m).some(key =>
    /^(conversation|extendedTextMessage|imageMessage|videoMessage|audioMessage|stickerMessage|documentMessage|contactMessage|contactsArrayMessage|locationMessage|liveLocationMessage|pollCreationMessage\w*)$/.test(key)
  );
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
  return sock.user?.name?.trim() || "KURO";
}

function reply(sock, groupJid, quotedMsg, text, mentions) {
  const content = mentions?.length ? { text, mentions } : { text };
  return sock.sendMessage(groupJid, content, quotedMsg ? { quoted: quotedMsg } : undefined);
}

/** Remove a member and report whether WhatsApp accepted it. */
async function removeMember(sock, groupJid, participantId) {
  const result = await sock.groupParticipantsUpdate(groupJid, [participantId], "remove");
  const status = String(result?.[0]?.status ?? "200");
  return status === "200";
}

/** Promote or demote a group admin and report whether WhatsApp accepted it. */
async function changeAdminRole(sock, groupJid, participantId, action) {
  const result = await sock.groupParticipantsUpdate(groupJid, [participantId], action);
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

/** Same, but accepts a number typed with spaces ("+20 101 234 5678"). */
function numberFromJoinedArgs(args) {
  let digits = args.map(toAsciiDigits).join("").replace(/\D/g, "");
  if (digits.length < 7) return null;
  if (digits.startsWith("0")) digits = DEFAULT_COUNTRY_CODE + digits.slice(1);
  return `${digits}@s.whatsapp.net`;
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

const groupOnlyText = sock => plain("الأمر ده بيشتغل جوه الجروبات بس.");

/* ───────────────────────── Menu ───────────────────────── */

function menuText(sock) {
  const P = PREFIX;
  const row = (cmd, desc) => RLM + "│ " + ltr(P + cmd) + RLM + "  ·  " + desc;
  const section = (english, arabic, rows) => ["", RLM + "╭┈ ✦ *" + english + "* · " + arabic, ...rows, RLM + "╰┈┈┈┈┈┈┈┈┈┈"];

  return [
    RLM + "☃︎ " + MARK + " *" + botName(sock) + "* · _Winter Menu_",
    RLM + RULE,
    RLM + "_Prefix_ · البريفكس: " + ltr(". أو !"),
    ...section("Kingdoms", "الممالك", [
      row("مملكة", "مملكتك أو مملكة عضو"),
      row("متجر", "جنود وأسلحة ودفاعات"),
      row("وحش", "حارب واكسب فلوس"),
      row("هجوم @عضو 1", "1 اقتحام · 2 تسلل · 3 حصار"),
      row("دفاع 1", "1 أسوار · 2 حراسة · 3 كمين"),
      row("طور", "طوّر قلعتك"),
      row("تحويل @عضو 100", "حوّل فلوس"),
      row("رهان 100 احمر", "احمر ولا ازرق"),
      row("ترتيب", "أقوى الممالك")
    ]),
    ...section("Games", "الألعاب", [
      row("g", "خمّن من 1 لـ 50، وجاوب بـ .25"),
      row("b", "لعبة القمبلة 💣"),
      row("جيفت 500 3", "هدية 🎁"),
      row("كتابة", "أسرع كتابة"),
      row("تفكيك", "فكّك الكلمة"),
      row("اعلام", "خمّن العلم"),
      RLM + "│ " + ltr("..") + RLM + "  ·  أعِد آخر لعبة"
    ]),
    ...section("Music", "الموسيقى", [row("play اسم الأغنية والفنان", "تشغيل"), row("p", "اختصار")]),
    ...section("Stats & Warnings", "الإحصائيات والإنذارات", [
      row("msg24", "رسايل آخر 24 ساعة"),
      row("انذاراتي", "إنذاراتك"),
      row("انذارات @عضو", "إنذارات عضو"),
      row("s", "إنذار لعضو"),
      row("us", "شيل إنذار"),
      RLM + "│ _" + STRIKE_LIMIT + " إنذارات = طرد تلقائي_"
    ]),
    ...section("Chat Control", "للمالك والمشرفين", [
      row("ch", "فتح الشات"),
      row("chl", "قفل الشات"),
      row("mu @عضو", "كتم عضو"),
      row("unmu @عضو", "فك الكتم")
    ]),
    ...section("Owner", "الإدارة", [
      row("k", "طرد عضو"),
      row("a", "رفع مشرف"),
      row("an", "خفض مشرف"),
      row("d", "مسح رسالة بالرد"),
      row("add coin 500", "زوّد فلوس"),
      row("منع_جهات", "حماية الجروب"),
      row("منع_جهات قفل", "إيقاف الحماية"),
      row("بوت قفل / فتح", "تشغيل وإيقاف البوت"),
      row("games on / off", "تشغيل وإيقاف الألعاب")
    ]),
    "",
    RLM + "❅ _Menu_ · " + ltr(P + "m"),
    RLM + "✦ _Made by_ " + CREATOR
  ].join("\n");
}

/* ───────────────────────── Shared game helpers ───────────────────────── */

const GAME_COOLDOWN_MS = 3000;
const cooldowns = new Map();
const GUESS_REWARD = 500;
const WORD_REWARD = 100;
const FLAG_REWARD = 150;
const QUIZ_TIME_MS = 60 * 1000;

let currentSock = null; // updated on every (re)connect, used by game timers

function onCooldown(key, ms = GAME_COOLDOWN_MS) {
  const now = Date.now();
  if (cooldowns.size > 500) cooldowns.clear();
  if (now - (cooldowns.get(key) || 0) < ms) return true;
  cooldowns.set(key, now);
  return false;
}

const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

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

const lastGameKind = new Map(); // chat -> "guess" | "type" | "split" | "flag"
const recentPicks = new Map(); // chat -> recently used keys (no immediate repeats)

function pickFresh(chat, list, keyOf = x => x) {
  const key = `${chat}`;
  const recent = recentPicks.get(key) || [];
  let item = list[rand(0, list.length - 1)];
  for (let i = 0; i < 12 && recent.includes(keyOf(item)); i++) item = list[rand(0, list.length - 1)];
  recent.push(keyOf(item));
  while (recent.length > Math.min(60, Math.floor(list.length / 2))) recent.shift();
  recentPicks.set(key, recent);
  return item;
}

/* ───────────────────────── Guess game ───────────────────────── */

const guessGames = new Map();

async function handleGuess(sock, message, args, chat) {
  const { jid, tag } = senderTag(sock, message);
  if (onCooldown(`${jid}:guess`)) return;
  const say = (lines, mentions) => reply(sock, chat, message, box(sock, "خمّن الرقم", lines), mentions);

  let game = guessGames.get(chat);
  if (game && game.expires < Date.now()) {
    guessGames.delete(chat);
    game = null;
  }

  if (!args[0]) {
    if (game) {
      return say([`في جولة شغالة (${game.attempts} محاولة لحد دلوقتي).`, `خمّن بـ ${ltr(PREFIX + "25")}`]);
    }
    guessGames.set(chat, { secret: rand(1, 50), attempts: 0, expires: Date.now() + 10 * 60 * 1000 });
    lastGameKind.set(chat, "guess");
    return say(["فكرت في رقم من 1 لـ 50.", `خمّن بـ ${ltr(PREFIX + "25")}`, `الجايزة ${GUESS_REWARD} فلوس`]);
  }

  const n = Number(toAsciiDigits(args[0]));
  if (!Number.isInteger(n) || n < 1 || n > 50) return say(["اكتب رقم صحيح من 1 لـ 50."]);
  if (!game) return say([`مفيش جولة شغالة. ابدأ بـ ${ltr(PREFIX + "guess")}`]);

  game.attempts += 1;
  if (n === game.secret) {
    guessGames.delete(chat);
    const rewarded = await rewardGold(sock, message, chat, GUESS_REWARD);
    return say(
      [`${tag} جابها صح. الرقم كان ${n}.`, `عدد المحاولات: ${game.attempts}`, rewarded ? `+${GUESS_REWARD} فلوس لمملكتك` : "", `جولة تانية؟ اكتب ..`].filter(Boolean),
      [jid]
    );
  }
  return say([n < game.secret ? "أعلى من كده." : "أقل من كده."]);
}

/* ───────────────────────── 🎁 Gift ───────────────────────── */

const gifts = new Map(); // chat -> running gift
const GIFT_TTL_MS = 10 * 60_000;

async function refundGift(chat, gift) {
  clearTimeout(gift.timer);
  gifts.delete(chat);
  gift.kingdom.gold += gift.amount;
  await saveKingdoms();
}

async function handleGift(sock, message, args, chat) {
  const [amount, turn = 1] = args.map(a => Number(toAsciiDigits(a)));
  const say = (lines, mentions) => reply(sock, chat, message, box(sock, "🎁 جيفت", ["", ...lines]), mentions);
  if (!Number.isInteger(amount) || amount < 10 || !Number.isInteger(turn) || turn < 1 || turn > 10) {
    return say(["اكتب: " + ltr(PREFIX + "جيفت 500 3"), "المبلغ 10 على الأقل، ورقم الرسالة من 1 لـ 10."]);
  }
  const ctx = await playerContext(sock, message, chat);
  if (!ctx) return;
  if (gifts.has(chat)) return say(["في جيفت شغال، استنوا لما حد يكسبه."]);
  const mine = ctx.group[ctx.me.id];
  if (!mine || mine.gold < amount) return say(["فلوس مملكتك مش كفاية. اكتب " + ltr(PREFIX + "مملكة") + " وشوف رصيدك."]);

  mine.gold -= amount;
  const gift = { amount, left: turn, from: ctx.me.id, kingdom: mine };
  gift.timer = setTimeout(async () => {
    try {
      await refundGift(chat, gift);
      await currentSock?.sendMessage(chat, { text: box(currentSock, "🎁 جيفت", ["", "محدش أخد الهدية، الفلوس رجعت لصاحبها."]) });
    } catch (error) {
      console.error("Gift refund failed:", error?.message || error);
    }
  }, GIFT_TTL_MS);
  gifts.set(chat, gift);
  await saveKingdoms();
  await say(
    ["🎀✨🎁✨🎀", `@${userPart(ctx.me.jid)} رمى هدية بـ *${amount}* فلوس 💰`, `صاحب الرسالة رقم *${turn}* من دلوقتي يكسبها 👀`],
    [ctx.me.jid]
  );
}

/** Counts normal messages (not the gift sender's) until the winning one. */
async function countGift(sock, message, chat) {
  const gift = gifts.get(chat);
  if (!gift || !isCountableMessage(message.message) || getText(message.message).includes(MARK)) return;
  const ctx = await playerContext(sock, message, chat);
  if (!ctx || ctx.me.id === gift.from || gifts.get(chat) !== gift) return;
  if (--gift.left > 0) return;
  gifts.delete(chat);
  clearTimeout(gift.timer);
  if (await rewardGold(sock, message, chat, gift.amount)) {
    await reply(sock, chat, message, box(sock, "🎁 جيفت", ["", "🎉🎊🎁🎊🎉", `مبروك @${userPart(ctx.me.jid)} كسبت *${gift.amount}* فلوس 💰`]), [ctx.me.jid]);
  }
}

/* ───────────────────────── 💣 Bomb ───────────────────────── */

const bombs = new Map(); // chat -> game
const BOMB_FUSE_MS = 30_000;
const BOMB_REWARD = 300;
const BOMB_WORDS = new Set(["b", "انا", "يلا", "الغاء"]);
const tagOf = jid => "@" + userPart(jid);

function sendBomb(chat, title, lines, mentions = [], quoted) {
  return reply(currentSock, chat, quoted, box(currentSock, title, ["", ...lines]), mentions);
}

async function handleBomb(sock, message, command, chat) {
  const ctx = await playerContext(sock, message, chat);
  if (!ctx) return;
  const me = ctx.me.jid;
  const say = (lines, mentions) => sendBomb(chat, "💣 القمبلة", lines, mentions, message);
  let game = bombs.get(chat);

  if (command === "b") {
    if (game) return say(["في لعبة شغالة."]);
    game = { host: me, players: [me], started: false };
    game.timer = setTimeout(() => bombs.delete(chat), 5 * 60_000);
    bombs.set(chat, game);
    return say([`${tagOf(me)} فتح اللعبة 🔥`, "للدخول اكتب " + ltr(PREFIX + "انا"), "صاحب اللعبة يبدأ بـ " + ltr(PREFIX + "يلا") + " (3 لاعبين على الأقل)"], [me]);
  }
  if (!game) return;

  if (command === "انا") {
    if (game.started) return;
    if (!game.players.includes(me)) game.players.push(me);
    return say([`${tagOf(me)} دخل ✅  ·  العدد: ${game.players.length}`], [me]);
  }
  if (me !== game.host && !isOwnerSender(message, ctx.metadata)) return;
  if (command === "الغاء") {
    clearTimeout(game.timer);
    bombs.delete(chat);
    return say(["اللعبة اتلغت."]);
  }
  if (game.started) return;
  if (game.players.length < 3) return say(["لازم 3 لاعبين على الأقل."]);
  game.started = true;
  clearTimeout(game.timer);
  await newBomb(chat, game);
}

/** The holder passes the bomb by mentioning another player. The fuse keeps running. */
async function passBomb(sock, message, chat) {
  const game = bombs.get(chat);
  const mentioned = getContextInfo(message.message)?.mentionedJid || [];
  if (!game?.started || !mentioned.length) return;
  const ctx = await playerContext(sock, message, chat);
  if (!ctx || ctx.me.jid !== game.holder || bombs.get(chat) !== game) return;
  const ids = mentioned.map(m => findParticipant(ctx.metadata, m)?.id || normalizeJid(m));
  const next = game.players.find(p => p !== game.holder && ids.includes(p));
  if (!next) return;
  game.holder = next;
  const left = Math.max(1, Math.ceil((game.endsAt - Date.now()) / 1000));
  await sendBomb(chat, "💣 القمبلة", [`القمبلة راحت لـ ${tagOf(next)} 💣`, `فاضل ${left} ثانية!`], [next], message);
}

async function newBomb(chat, game) {
  game.holder = game.players[rand(0, game.players.length - 1)];
  game.endsAt = Date.now() + BOMB_FUSE_MS;
  game.timer = setTimeout(async () => {
    try {
      const out = game.holder;
      game.players = game.players.filter(p => p !== out);
      await sendBomb(chat, "💥 بووم", [`انفجرت في ${tagOf(out)} وخرج من اللعبة`], [out]);
      if (bombs.get(chat) !== game) return;
      if (game.players.length > 2) return await newBomb(chat, game);
      bombs.delete(chat);
      for (const p of game.players) {
        await rewardGold(currentSock, { key: { remoteJid: chat, participant: p } }, chat, BOMB_REWARD);
      }
      await sendBomb(chat, "🏆 الكسبانين", [game.players.map(tagOf).join(" و "), `كل واحد خد ${BOMB_REWARD} فلوس`], game.players);
    } catch (error) {
      bombs.delete(chat);
      console.error("Bomb error:", error?.message || error);
    }
  }, BOMB_FUSE_MS);
  await sendBomb(chat, "💣 القمبلة", [`معاك يا ${tagOf(game.holder)}!`, "اعمل منشن للاعب تاني قبل ما الوقت يخلص (30 ثانية)"], [game.holder]);
}

/* ───────────────────────── ⚔️ Battle animation ───────────────────────── */

const FRAME_MS = 1200;

function battleFrame(n) {
  const W = 22;
  const H = 11;
  const grid = Array.from({ length: H }, () => Array(W).fill(" "));
  const scatter = (count, top, bottom) => {
    while (count) {
      const y = rand(top, bottom);
      const x = rand(0, W - 1);
      if (grid[y][x] === " ") {
        grid[y][x] = "•";
        count--;
      }
    }
  };
  if (n === 3) scatter(40, 3, 7);
  else {
    scatter(20, n - 1, n + 1);
    scatter(20, H - n - 2, H - n);
  }
  return "```\n" + grid.map(r => r.join("")).join("\n") + "\n```";
}

async function animateBattle(sock, chat) {
  try {
    const head = box(sock, "⚔️ المعركة");
    const sent = await sock.sendMessage(chat, { text: head + "\n" + battleFrame(1) });
    for (const n of [2, 3]) {
      await new Promise(r => setTimeout(r, FRAME_MS));
      await sock.sendMessage(chat, { text: head + "\n" + battleFrame(n), edit: sent.key });
    }
    await new Promise(r => setTimeout(r, FRAME_MS));
  } catch (error) {
    console.error("Animation failed:", error?.message || error);
  }
}

/* ───────────────────────── Quiz games (كتابة / تفكيك / اعلام) ─────────────────────────
   One running quiz per chat. First correct answer wins gold.
   After a round ends, sending ..  starts the same kind of round again.
──────────────────────────────────────────────────────────────── */

const SINGLE_WORDS = [
  // Naruto
  "ناروتو", "ساسكي", "ساكورا", "كاكاشي", "إيتاتشي", "ميناتو", "جيرايا", "أوروتشيمارو", "تسونادي", "هيناتا",
  "غارا", "نيجي", "شيكامارو", "كيبا", "ناجاتو", "كونان", "أوبيتو", "مادارا", "هاشيراما", "توبيراما",
  "هوكاجي", "شينوبي", "تشاكرا", "شارينغان", "رازينغان", "تشيدوري", "كاموي", "أكاتسكي", "كونوها", "كيوبي",
  // One Piece
  "لوفي", "زورو", "سانجي", "نامي", "أوسوب", "تشوبر", "روبين", "فرانكي", "بروك", "جينبي",
  "إيس", "سابو", "شانكس", "ترافالغار", "وايتبيرد", "بلاكبيرد", "كروكودايل", "دوفلامينغو", "كايدو", "أكاينو",
  "كيزارو", "فوجيتورا", "غارب", "سموكر", "روجر", "هاكي", "ساني", "ثاوزند",
  // Dragon Ball
  "غوكو", "فيجيتا", "غوهان", "غوتين", "تراكس", "بيكولو", "كريلين", "فريزا", "سيل", "بولما",
  "تيان", "يامتشا", "بروليه", "بيروس", "ويس", "شنرون", "ناميك", "سايان", "كاميهاميها", "بو",
  // Attack on Titan
  "إيرين", "ميكاسا", "أرمين", "ليفاي", "إروين", "هانجي", "رينر", "بيرتولت", "زيك", "يميير",
  "تيتان", "ريس", "كولوسال", "سينا", "ماريا", "ليبيريو",
  // Death Note
  "ريوك", "لايت", "ميسا", "ميلو", "نير", "ياغامي", "شينيغامي", "كيرا", "واتاري",
  // Demon Slayer
  "تانجيرو", "نيزوكو", "زينيتسو", "إينوسكي", "جيو", "شينوبو", "رينغوكو", "أكازا", "موزان", "دوما",
  "كوكوشيبو", "تينغن", "ميتسوري", "موشيرو", "ساكونجي", "نيشيرين",
  // Jujutsu Kaisen
  "يوجي", "غوجو", "ميغومي", "نوبارا", "سوكونا", "نانامي", "ماكي", "غيتو", "إيتادوري", "مهيتو",
  "ياغا", "توجي", "كاسومي", "لعنة",
  // My Hero Academia
  "ديكو", "كاتسوكي", "تودوروكي", "أوراراكا", "إيدا", "هوكس", "شيغاراكي", "دابي", "توغا", "ميريو",
  "أومينوشي",
  // Bleach
  "إيتشيغو", "روكيا", "أورهايم", "رينجي", "بياكويا", "غريمجو", "أيزن", "كيسوكي", "زانباكتو", "بانكاي",
  "هولو", "كوينسي", "يورويتشي", "كوبوري",
  // Hunter x Hunter
  "غون", "كيلوا", "كورابيكا", "ليوريو", "هيسوكا", "كايتو", "نيتيرو", "إيلومي", "نين", "ميروم",
  // Fullmetal Alchemist, Fairy Tail, Black Clover, SAO
  "إدوارد", "ألفونس", "موستانغ", "هومونكولوس", "ناتسو", "لوسي", "غراي", "إيرزا", "هابي", "ويندي",
  "أستا", "يونو", "نوئيل", "كيريتو", "أسونا", "سينون",
  // Others
  "كانيكي", "توكا", "دينجي", "باور", "ماكيما", "أنيا", "لويد", "يور", "سايتاما", "جينوس",
  "سبايك", "جينتوكي", "ساكوراغي", "كاغياما", "دوريمون", "نوبيتا", "شيزوكا", "جايان", "سونيو", "شينيتشي",
  "بيكاتشو", "تشاريزارد", "ميوتو", "بوكيمون", "ديجيمون", "توتورو", "تشيهيرو", "هاول", "نوسيكا", "أسوكا",
  "شينجي", "ريي", "سابر", "كايبا", "يوغي", "ليلوش", "سوزاكو", "كيريا", "سينكو", "أوكاريم",
  // Terms
  "أنمي", "مانغا", "أوتاكو", "كوسبلاي", "سينباي", "سينسي", "ساما", "كاواي", "ساموراي", "نينجا",
  "كاتانا", "شونين", "سينين", "شوجو", "إيسيكاي", "فيلر", "أوبننغ", "جوتسو", "ماكا", "كيمونو",
  "بينتو", "رامن", "موتشي", "تاكوياكي", "أونيغيري", "ياكوزا", "ميكا", "تشيبي", "ياندير", "تسونديري"
];

const ANIME_TITLES = [
  "هجوم العمالقة", "قاتل الشياطين", "ون بيس", "دراغون بول", "ون بنش مان", "ماي هيرو أكاديميا",
  "جوجوتسو كايسن", "سورد آرت أونلاين", "فيري تيل", "بلاك كلوفر", "دكتور ستون", "سباي فاميلي",
  "الرجل المنشار", "طوكيو غول", "دفتر الموت", "هانتر هانتر", "كاوبوي بيبوب", "كود جياس",
  "شتاينز غيت", "فل ميتال ألكيميست", "غراند لاين", "فاكهة الشيطان", "سوبر سايان", "كرات التنين",
  "نينجا كونوها", "عين الشارينغان", "أول مايت", "مدرسة الجوجوتسو", "فرقة القبعات القش", "سيف النيتشيرين",
  "الأكاديمية الكبرى", "مملكة الأشباح", "قاتل الأقزام", "فتى الأنمي", "ملك القراصنة", "ظل الحاكم"
];

const MAX_SPLIT_LETTERS = 8;
const SPLIT_WORDS = SINGLE_WORDS.filter(w => {
  const letters = Array.from(normalizeWord(w)).length;
  return !w.includes(" ") && letters >= 3 && letters <= MAX_SPLIT_LETTERS;
});

/* Flags: ISO code | Arabic name | English name | other accepted spellings */
const COUNTRY_TABLE = `
EG|مصر|egypt
SA|السعودية|saudi arabia|saudi|السعودية العربية
AE|الإمارات|uae|united arab emirates|emirates
KW|الكويت|kuwait
QA|قطر|qatar
BH|البحرين|bahrain
OM|عمان|oman
IQ|العراق|iraq
SY|سوريا|syria
LB|لبنان|lebanon
JO|الأردن|jordan
PS|فلسطين|palestine
YE|اليمن|yemen
LY|ليبيا|libya
TN|تونس|tunisia
DZ|الجزائر|algeria
MA|المغرب|morocco
SD|السودان|sudan
MR|موريتانيا|mauritania
SO|الصومال|somalia
DJ|جيبوتي|djibouti
KM|جزر القمر|comoros
ET|إثيوبيا|ethiopia
KE|كينيا|kenya
TZ|تنزانيا|tanzania
UG|أوغندا|uganda
RW|رواندا|rwanda
NG|نيجيريا|nigeria
GH|غانا|ghana
SN|السنغال|senegal
CI|ساحل العاج|ivory coast|cote d ivoire|كوت ديفوار
CM|الكاميرون|cameroon
ZA|جنوب أفريقيا|south africa
ZW|زيمبابوي|zimbabwe
ZM|زامبيا|zambia
AO|أنغولا|angola
MZ|موزمبيق|mozambique
MG|مدغشقر|madagascar
ML|مالي|mali
NE|النيجر|niger
TD|تشاد|chad
CD|الكونغو الديمقراطية|dr congo|democratic republic of the congo
CG|الكونغو|congo|republic of the congo
ER|إريتريا|eritrea
GA|الغابون|gabon
BW|بوتسوانا|botswana
NA|ناميبيا|namibia
MU|موريشيوس|mauritius
LR|ليبيريا|liberia
SL|سيراليون|sierra leone
GN|غينيا|guinea
BF|بوركينا فاسو|burkina faso
BJ|بنين|benin
TG|توغو|togo
MW|ملاوي|malawi
GB|بريطانيا|uk|united kingdom|england|انجلترا|المملكة المتحدة|great britain
FR|فرنسا|france
DE|ألمانيا|germany
IT|إيطاليا|italy
ES|إسبانيا|spain
PT|البرتغال|portugal
NL|هولندا|netherlands|holland
BE|بلجيكا|belgium
CH|سويسرا|switzerland
AT|النمسا|austria
SE|السويد|sweden
NO|النرويج|norway
DK|الدنمارك|denmark
FI|فنلندا|finland
IS|آيسلندا|iceland|ايسلندا
IE|أيرلندا|ireland
PL|بولندا|poland
CZ|التشيك|czech republic|czechia
SK|سلوفاكيا|slovakia
HU|المجر|hungary
RO|رومانيا|romania
BG|بلغاريا|bulgaria
GR|اليونان|greece
RS|صربيا|serbia
HR|كرواتيا|croatia
BA|البوسنة والهرسك|bosnia|bosnia and herzegovina|البوسنة
SI|سلوفينيا|slovenia
AL|ألبانيا|albania
MK|مقدونيا الشمالية|north macedonia|macedonia|مقدونيا
UA|أوكرانيا|ukraine
BY|بيلاروسيا|belarus
RU|روسيا|russia
LT|ليتوانيا|lithuania
LV|لاتفيا|latvia
EE|إستونيا|estonia
MT|مالطا|malta
CY|قبرص|cyprus
LU|لوكسمبورغ|luxembourg
MC|موناكو|monaco
MD|مولدوفا|moldova
ME|الجبل الأسود|montenegro
TR|تركيا|turkey|turkiye
IR|إيران|iran
AF|أفغانستان|afghanistan
PK|باكستان|pakistan
IN|الهند|india
BD|بنغلاديش|bangladesh
LK|سريلانكا|sri lanka
NP|نيبال|nepal
BT|بوتان|bhutan
MV|المالديف|maldives
CN|الصين|china
JP|اليابان|japan
KR|كوريا الجنوبية|south korea|korea
KP|كوريا الشمالية|north korea
MN|منغوليا|mongolia
TH|تايلاند|thailand
VN|فيتنام|vietnam
LA|لاوس|laos
KH|كمبوديا|cambodia
MM|ميانمار|myanmar|burma
MY|ماليزيا|malaysia
SG|سنغافورة|singapore
ID|إندونيسيا|indonesia
PH|الفلبين|philippines
BN|بروناي|brunei
TW|تايوان|taiwan
KZ|كازاخستان|kazakhstan
UZ|أوزبكستان|uzbekistan
TM|تركمانستان|turkmenistan
KG|قيرغيزستان|kyrgyzstan
TJ|طاجيكستان|tajikistan
AZ|أذربيجان|azerbaijan
AM|أرمينيا|armenia
GE|جورجيا|georgia
US|أمريكا|usa|united states|الولايات المتحدة|us|america
CA|كندا|canada
MX|المكسيك|mexico
BR|البرازيل|brazil
AR|الأرجنتين|argentina
CL|تشيلي|chile
CO|كولومبيا|colombia
PE|بيرو|peru
VE|فنزويلا|venezuela
EC|الإكوادور|ecuador
BO|بوليفيا|bolivia
PY|باراغواي|paraguay
UY|أوروغواي|uruguay
CU|كوبا|cuba
DO|جمهورية الدومينيكان|dominican republic|الدومينيكان
JM|جامايكا|jamaica
HT|هايتي|haiti
PA|بنما|panama
CR|كوستاريكا|costa rica
GT|غواتيمالا|guatemala
HN|هندوراس|honduras
NI|نيكاراغوا|nicaragua
SV|السلفادور|el salvador
BS|البهاما|bahamas
AU|أستراليا|australia
NZ|نيوزيلندا|new zealand
FJ|فيجي|fiji
PG|بابوا غينيا الجديدة|papua new guinea
`;

const COUNTRIES = COUNTRY_TABLE.trim()
  .split("\n")
  .map(line => {
    const [code, ar, ...rest] = line.split("|").map(s => s.trim());
    const flag = String.fromCodePoint(...[...code].map(c => 0x1f1e6 + c.charCodeAt(0) - 65));
    return { code, ar, names: [ar, ...rest], flag };
  });

const FLAG_FILLER = new Set(["علم", "دوله", "جمهوريه", "مملكه", "flag", "the", "of", "republic", "kingdom"]);

/** Easy matching for country names: no hamza, no "ال", no ة/ه difference, English ok. */
function normCountry(s) {
  return normalizeWord(s)
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .split(/\s+/)
    .filter(w => w && !FLAG_FILLER.has(w))
    .map(w => w.replace(/^ال(?=.{2,})/, ""))
    .join(" ")
    .trim();
}

const COUNTRY_KEYS = new Map(COUNTRIES.map(c => [c.code, new Set(c.names.map(normCountry))]));

const quizGames = new Map(); // chat -> running quiz
const QUIZ_TITLES = { type: "كتابة", split: "تفكيك", flag: "اعلام" };

function wordAnswerMatches(game, text) {
  const answer = normalizeWord(text);
  const target = normalizeWord(game.word);
  if (!answer) return false;
  if (game.kind === "type") return answer === target;
  // "split": one letter per token, e.g. "ن ا ر و ت"
  const tokens = answer.split(" ");
  return tokens.length === Array.from(target).length && tokens.join("") === target;
}

function quizAnswerMatches(game, text) {
  if (game.kind === "flag") return COUNTRY_KEYS.get(game.code).has(normCountry(text));
  return wordAnswerMatches(game, text);
}

function endQuiz(chat, game) {
  if (quizGames.get(chat) === game) quizGames.delete(chat);
  clearTimeout(game.timer);
}

async function startQuiz(sock, message, kind, chat) {
  const { jid } = senderTag(sock, message);
  if (onCooldown(`${jid}:quiz`)) return;
  const title = QUIZ_TITLES[kind];
  const say = lines => reply(sock, chat, message, box(sock, title, lines));

  let running = quizGames.get(chat);
  if (running && running.expires < Date.now()) {
    endQuiz(chat, running);
    running = null;
  }
  if (running) {
    await say(["في جولة شغالة دلوقتي.", "جاوب قبل ما الوقت يخلص."]);
    return;
  }

  const game = { kind, expires: Date.now() + QUIZ_TIME_MS };
  if (kind === "flag") {
    const country = pickFresh(`${chat}:flag`, COUNTRIES, c => c.code);
    game.code = country.code;
    game.display = country.ar;
    lastGameKind.set(chat, kind);
    quizGames.set(chat, game);
    await say(["دي علم أنهي دولة؟", "", country.flag, "", `الجايزة ${FLAG_REWARD} فلوس  ·  عندك دقيقة`, "اكتب الاسم عادي، من غير همزات."]);
  } else {
    const pool = kind === "split" ? SPLIT_WORDS : [...SINGLE_WORDS, ...SINGLE_WORDS, ...ANIME_TITLES];
    game.word = pickFresh(`${chat}:${kind}`, pool);
    game.display = game.word;
    lastGameKind.set(chat, kind);
    quizGames.set(chat, game);
    if (kind === "split") {
      await say(["فكّك الكلمة دي:", "", `*${game.word}*`, "", "اكتبها حرف حرف وبين كل حرف مسافة.", `الجايزة ${WORD_REWARD} فلوس  ·  عندك دقيقة`]);
    } else {
      await say(["اكتب الكلمة دي بأسرع ما تقدر:", "", `*${game.word}*`, "", `الجايزة ${WORD_REWARD} فلوس  ·  عندك دقيقة`]);
    }
  }

  game.timer = setTimeout(async () => {
    if (quizGames.get(chat) !== game) return;
    quizGames.delete(chat);
    try {
      await currentSock?.sendMessage(chat, {
        text: box(currentSock, title, ["الوقت خلص ومحدش جاوب.", `الإجابة: *${game.display}*`, "", `جولة تانية؟ اكتب ..`])
      });
    } catch (error) {
      console.error("Quiz timeout message failed:", error?.message || error);
    }
  }, QUIZ_TIME_MS + 500);
}

async function handleQuizAnswer(sock, message, text, chat) {
  const game = quizGames.get(chat);
  if (!game) return;
  if (game.expires < Date.now()) return; // the timer announces the end
  if (isChatDisabled(chat) || groupSettings[chat]?.games === false) return;
  if (!quizAnswerMatches(game, text)) return;

  endQuiz(chat, game); // first correct answer wins; closed before any await
  const { jid, tag } = senderTag(sock, message);
  const reward = game.kind === "flag" ? FLAG_REWARD : WORD_REWARD;
  const rewarded = await rewardGold(sock, message, chat, reward);
  const lines = [`${tag} كسب الجولة.`];
  if (game.kind === "flag") lines.push(`الإجابة: *${game.display}*`);
  if (rewarded) lines.push(`+${reward} فلوس لمملكتك`);
  lines.push("", "جولة تانية؟ اكتب ..");
  await reply(sock, chat, message, box(sock, QUIZ_TITLES[game.kind], lines), [jid]);
}

/** Sending  ..  starts the same kind of round that ended last. */
async function handleReplay(sock, message, chat) {
  if (isChatDisabled(chat) || groupSettings[chat]?.games === false) return;
  const { jid } = senderTag(sock, message);
  if (onCooldown(`${jid}:replay`)) return;
  const say = lines => reply(sock, chat, message, box(sock, "جولة جديدة", lines));

  const kind = lastGameKind.get(chat);
  if (!kind) {
    await say(["لسه مفيش لعبة اتلعبت هنا.", `جرّب ${ltr(PREFIX + "اعلام")} أو ${ltr(PREFIX + "كتابة")}`]);
    return;
  }

  let running = quizGames.get(chat);
  if (running && running.expires < Date.now()) {
    endQuiz(chat, running);
    running = null;
  }
  const guessRunning = guessGames.get(chat);
  if (running || (guessRunning && guessRunning.expires > Date.now())) return; // a round is already live

  if (kind === "guess") await handleGuess(sock, message, [], chat);
  else await startQuiz(sock, message, kind, chat);
}

/* ───────────────────────── Music (play / p) ─────────────────────────
   Search on YouTube, send the cover + title, then the audio.
     1) yt-dlp on the YouTube video
     2) yt-dlp on SoundCloud (works even when YouTube blocks the server)
   Server needs: Node 22+, yt-dlp installed as "yt-dlp[default]" (includes
   the EJS solver scripts) and ffmpeg.
──────────────────────────────────────────────────────────────── */

const yt = new Ytdl();
const PLAY_MAX_MINUTES = Math.max(1, Number(process.env.PLAY_MAX_MINUTES || 10));
const PLAY_COOLDOWN_MS = 15000;
const PLAY_OWNER_ONLY = process.env.PLAY_OWNER_ONLY === "1";
const YTDLP = process.env.YTDLP_PATH || "yt-dlp";
const FFMPEG_PATH = process.env.FFMPEG_PATH || ""; // optional: full path of the ffmpeg binary
const COOKIES_FILE = path.resolve("./cookies.txt"); // optional: browser cookies exported as cookies.txt
const TMP_DIR = path.join(os.tmpdir(), "kuro-play");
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

function runYtDlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr || "");
        reject(error);
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });
}

const AUDIO_TYPES = {
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg; codecs=opus",
  opus: "audio/ogg; codecs=opus"
};

let ffmpegCheck = null;
function hasFfmpeg() {
  ffmpegCheck ||= new Promise(resolve => {
    execFile(FFMPEG_PATH || "ffmpeg", ["-version"], error => resolve(!error));
  });
  return ffmpegCheck;
}

/** Options shared by every yt-dlp call. Uses the same Node binary that runs the bot (for EJS). */
function ytDlpBaseArgs() {
  const args = ["--ignore-config", "--no-warnings", "--js-runtimes", `node:${process.execPath}`, "--socket-timeout", "20"];
  if (existsSync(COOKIES_FILE)) args.push("--cookies", COOKIES_FILE);
  return args;
}

/** YouTube search: ytdl-core first, then yt-dlp's own search. */
async function searchYouTube(query) {
  try {
    const hits = await yt.search(query, { limit: 10 });
    if (hits?.length) return hits;
  } catch (error) {
    console.error("[play] ytdl-core search failed:", shortError(error));
  }
  const { stdout } = await runYtDlp([...ytDlpBaseArgs(), "--flat-playlist", "--dump-single-json", `ytsearch10:${query}`], 40000);
  return (JSON.parse(stdout).entries || []).map(e => ({
    id: e.id,
    title: e.title,
    lengthSeconds: e.duration,
    author: { name: e.channel || e.uploader },
    url: `https://www.youtube.com/watch?v=${e.id}`,
    thumbnails: e.thumbnails,
    isLive: e.live_status === "is_live",
    isUpcoming: e.live_status === "is_upcoming"
  }));
}

/* ── Matching: a result is used only if it really is the requested song ── */

const PLAY_MIN_SECONDS = Number(process.env.PLAY_MIN_SECONDS || 60); // shorter = preview / clip
const YT_BLOCK_MS = 10 * 60 * 1000;
let ytBlockedUntil = 0; // set when YouTube answers "confirm you're not a bot"

const QUERY_NOISE = new Set(["اغنيه", "اغاني", "song", "official", "audio", "video", "lyrics", "كلمات", "by", "ft", "feat"]);

/* Versions that are skipped unless the user asked for them */
const VARIANTS = [
  "remix|ريمكس|رمكس", "cover|كوفر", "live|concert|لايف|حفله", "sped|speed up|nightcore|مسرع", "slowed|reverb|مبطا",
  "instrumental|karaoke|كاريوكي", "8d|bass boosted", "preview|teaser|trailer|snippet|برومو", "shorts|tiktok|status|حالات",
  "mashup|megamix|mix|ميكس|ميدلي", "loop|1 hour|hour|ساعه", "reaction|tutorial", "acoustic", "edit"
].map(words => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.split("|").map(normalizeWord).join("|")})(?![\\p{L}\\p{N}])`, "u"));

const cleanName = s => normalizeWord(s).replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

/** Same word, or one typo apart for long words. */
function sameWord(a, b) {
  if (a === b) return true;
  if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const skipA = a.length >= b.length ? 1 : 0;
  const skipB = b.length >= a.length ? 1 : 0;
  return a.slice(i + skipA) === b.slice(i + skipB);
}

/** Returns a score, or null when the candidate is not the requested song. */
function matchScore(query, { title = "", artist = "" }) {
  const wanted = cleanName(query).split(" ").filter(w => w && !QUERY_NOISE.has(w));
  if (!wanted.length) return null;

  const q = cleanName(query);
  const name = cleanName(title).replace(/radio edit/g, "");
  if (VARIANTS.some(v => v.test(name) && !v.test(q))) return null;

  const titleWords = name.split(" ");
  const artistName = cleanName(artist);
  const allWords = [...titleWords, ...artistName.split(" ")];
  const squashedArtist = artistName.replace(/ /g, ""); // "ImagineDragonsVEVO"
  const has = w => allWords.some(x => sameWord(w, x)) || (w.length >= 4 && squashedArtist.includes(w));

  const found = wanted.filter(has).length;
  const needed = wanted.length >= 5 ? wanted.length - 1 : wanted.length;
  if (found < needed || !wanted.some(w => titleWords.some(x => sameWord(w, x)))) return null;

  const extra = titleWords.filter(x => !wanted.some(w => sameWord(w, x))).length;
  const official = /topic$|vevo$|official|الرسميه/.test(artistName) ? 3 : 0;
  return (found / wanted.length) * 100 + official - Math.min(extra, 10) * 0.5;
}

const goodLength = seconds => seconds >= PLAY_MIN_SECONDS && seconds <= PLAY_MAX_MINUTES * 60;
const closeLength = (a, b) => Math.abs(a - b) <= Math.max(15, b * 0.08);

function rankCandidates(query, list) {
  return list
    .map((c, i) => {
      const score = matchScore(query, c);
      return score === null || !goodLength(c.seconds) ? null : { ...c, score: score - i * 0.3 };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
}

async function youTubeCandidates(query) {
  const results = await searchYouTube(query);
  return rankCandidates(query, results.filter(v => !v.isLive && !v.isUpcoming).map(v => ({
    title: v.title,
    artist: v.author?.name || "",
    seconds: Number(v.lengthSeconds) || 0,
    url: v.url || `https://www.youtube.com/watch?v=${v.id}`,
    thumbnail: bestThumbnail(v)
  })));
}

async function soundCloudCandidates(query) {
  const { stdout } = await runYtDlp([...ytDlpBaseArgs(), "--flat-playlist", "--dump-single-json", `scsearch15:${query}`], 30000);
  return rankCandidates(query, (JSON.parse(stdout).entries || []).map(e => ({
    title: e.title || "",
    artist: e.uploader || "",
    seconds: Number(e.duration) || 0,
    url: e.webpage_url || e.url
  })));
}

/** Real length of a downloaded file, or null if ffprobe is not available. */
function probeSeconds(file) {
  const bin = FFMPEG_PATH ? FFMPEG_PATH.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1") : "ffprobe";
  return new Promise(resolve => {
    execFile(bin, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { timeout: 15000 }, (error, stdout) => {
      const seconds = parseFloat(stdout);
      resolve(!error && Number.isFinite(seconds) ? seconds : null);
    });
  });
}

/** Downloads one chosen result with yt-dlp and checks its real length. Returns { buffer, ext }. */
async function ytDlpAudio(candidate, tag, timeoutMs) {
  await fs.mkdir(TMP_DIR, { recursive: true });
  const base = `${tag}-${Date.now()}`;
  const args = [
    ...ytDlpBaseArgs(),
    "--no-playlist",
    "--max-filesize", "45M",
    "--retries", "2",
    "--extractor-retries", "1",
    // SoundCloud offers 30-second "preview" formats for paid tracks
    "-f", "bestaudio[ext=m4a][format_id!*=preview]/bestaudio[format_id!*=preview]/best[format_id!*=preview]",
    "-o", path.join(TMP_DIR, `${base}.%(ext)s`)
  ];
  if (await hasFfmpeg()) {
    args.push("-x", "--audio-format", "m4a");
    if (FFMPEG_PATH) args.push("--ffmpeg-location", FFMPEG_PATH);
  }

  try {
    await runYtDlp([...args, "--", candidate.url], timeoutMs);
    const file = (await fs.readdir(TMP_DIR)).find(f => f.startsWith(base + ".") && !/\.(part|ytdl)$/.test(f));
    if (!file) throw new Error("yt-dlp finished but no file was created");
    const full = path.join(TMP_DIR, file);
    const real = await probeSeconds(full);
    if (real !== null && (real < PLAY_MIN_SECONDS || !closeLength(real, candidate.seconds))) {
      throw new Error(`wrong length (${Math.round(real)}s, expected ${Math.round(candidate.seconds)}s)`);
    }
    return { buffer: await fs.readFile(full), ext: path.extname(file).slice(1).toLowerCase() };
  } finally {
    // clean up, also after a failed run
    try {
      for (const f of await fs.readdir(TMP_DIR)) if (f.startsWith(base + ".")) await fs.unlink(path.join(TMP_DIR, f));
    } catch {}
  }
}

const shortError = error => String(error?.stderr || error?.message || error).trim().split("\n").slice(-3).join(" | ").slice(0, 400);
const isBotCheck = error => /not a bot|HTTP Error 429/i.test(String(error?.stderr || error?.message || error));

/** YouTube first; SoundCloud only with a real match of name and length. */
async function fetchAudio(query, youTube, soundCloudSearch) {
  if (Date.now() >= ytBlockedUntil) {
    for (const candidate of youTube.slice(0, 2)) {
      try {
        return { ...(await ytDlpAudio(candidate, "yt", 90000)), candidate, source: "YouTube" };
      } catch (error) {
        console.error("[play] YouTube failed:", shortError(error));
        if (isBotCheck(error)) {
          ytBlockedUntil = Date.now() + YT_BLOCK_MS;
          console.error("[play] YouTube bot check: add cookies.txt / a PO token provider. Using SoundCloud for 10 minutes.");
          break;
        }
      }
    }
  }

  const reference = youTube[0]?.seconds;
  const soundCloud = (await soundCloudSearch).filter(c => !reference || closeLength(c.seconds, reference));
  for (const candidate of soundCloud.slice(0, 3)) {
    try {
      return { ...(await ytDlpAudio(candidate, "sc", 60000)), candidate, source: "SoundCloud" };
    } catch (error) {
      console.error("[play] SoundCloud failed:", shortError(error));
    }
  }
  return null;
}

async function handlePlay(sock, message, args, groupJid) {
  const say = lines => reply(sock, groupJid, message, box(sock, "Music · الموسيقى", lines));
  const query = args.join(" ").trim();

  if (!query) {
    return say([`اكتب اسم الأغنية والفنان بعد الأمر:`, ltr(`${PREFIX}play Believer Imagine Dragons`)]);
  }

  const { jid } = senderTag(sock, message);
  if (!message.key.fromMe && onCooldown(`${jid}:play`, PLAY_COOLDOWN_MS)) {
    return say(["استنى كام ثانية قبل الأغنية اللي بعدها."]);
  }
  if (playBusy) return say(["لسه بجهّز أغنية تانية، جرّب كمان شوية."]);

  playBusy = true;
  try {
    await say([`بدوّر على: ${query}`]);

    // both searches run together, so switching to SoundCloud costs no extra wait
    const failed = name => error => {
      console.error(`[play] ${name} search failed:`, shortError(error));
      return [];
    };
    const soundCloudSearch = soundCloudCandidates(query).catch(failed("SoundCloud"));
    const youTube = await youTubeCandidates(query).catch(failed("YouTube"));

    const audio = await fetchAudio(query, youTube, soundCloudSearch);
    if (!audio) {
      await say(["ملقتش نسخة كاملة ومطابقة أقدر أبعتها.", "اكتب اسم الأغنية مع اسم الفنان وجرّب تاني.", youTube[0]?.url || ""].filter(Boolean));
      return;
    }

    const found = audio.candidate;
    const caption = box(sock, "Now Playing · أغنية", [
      `العنوان: ${found.title}`,
      found.artist ? `الفنان / القناة: ${found.artist}` : "",
      `المدة: ${formatDuration(found.seconds)}`,
      `المصدر: ${audio.source}`
    ].filter(Boolean));
    try {
      if (found.thumbnail) await sock.sendMessage(groupJid, { image: { url: found.thumbnail }, caption }, { quoted: message });
      else await reply(sock, groupJid, message, caption);
    } catch (error) {
      console.error("[play] Cover failed:", shortError(error));
      await reply(sock, groupJid, message, caption);
    }

    const mimetype = AUDIO_TYPES[audio.ext];
    if (mimetype) {
      await sock.sendMessage(groupJid, { audio: audio.buffer, mimetype, ptt: false }, { quoted: message });
    } else {
      await sock.sendMessage(
        groupJid,
        { document: audio.buffer, mimetype: "application/octet-stream", fileName: `${query.slice(0, 40)}.${audio.ext || "audio"}` },
        { quoted: message }
      );
    }
    console.log(`[play] sent via ${audio.source}`);
  } catch (error) {
    console.error("[play] failed:", shortError(error));
    await say(["حصلت مشكلة وأنا بجهّز الأغنية.", "جرّب تاني بعد شوية."]);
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
  "دفاع": "defend",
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
  const groupOnly = () => note("الجروبات بس", "الأمر ده بيشتغل جوه الجروبات بس.");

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
        await note("التحويل", `اعمل منشن أو رد على رسالة العضو واكتب المبلغ:\n${ltr(PREFIX + "تحويل @عضو 100")}`);
      } else if (target.id === me.id) {
        await note("التحويل", "مينفعش تحوّل لنفسك.");
      } else if (!group[target.id]) {
        await note("التحويل", "العضو ده لسه ماعملش مملكة.");
      } else if (mine.gold < amount) {
        await note("التحويل", `فلوسك مش كفاية. معاك: ${K.fmt(mine.gold)}`);
      } else {
        mine.gold -= amount;
        group[target.id].gold += amount;
        await send(
          { title: "التحويل", lines: ["", `@${userPart(me.jid)} حوّل ${K.fmt(amount)} فلوس لـ @${userPart(target.jid)}`, `فاضل معاك: ${K.fmt(mine.gold)}`] },
          [me.jid, target.jid]
        );
      }
    }
  } else if (action === "attack") {
    if (priv) {
      await groupOnly();
    } else {
      const target = resolveTarget(sock, message, groupJid, metadata);
      const choice = args.map(toAsciiDigits).find(a => Object.hasOwn(K.TACTICS, a));
      if (!target || !choice) {
        await send({
          title: "الحرب",
          lines: [
            "",
            "اختار خطتك:",
            `${ltr(PREFIX + "هجوم @عضو 1")}  اقتحام: غنيمة كبيرة وخسائر كبيرة`,
            `${ltr(PREFIX + "هجوم @عضو 2")}  تسلل: غنيمة صغيرة وخسائر قليلة`,
            `${ltr(PREFIX + "هجوم @عضو 3")}  حصار: متوسط`,
            "",
            `وجهّز دفاعك بـ ${ltr(PREFIX + "دفاع")}`
          ]
        });
      } else if (target.id === me.id) {
        await note("الحرب", "مينفعش تهاجم نفسك.");
      } else if (!group[target.id]) {
        await note("الحرب", "العضو ده لسه ماعملش مملكة.");
      } else {
        const foe = group[target.id];
        K.collectIncome(foe, now);
        const r = K.attackKingdom(mine, foe, choice, now);
        if (r.ok) {
          r.lines.splice(1, 0, `@${userPart(me.jid)} ضد @${userPart(target.jid)}`);
          await saveKingdoms(); // النتيجة تتحفظ قبل الأنيميشن
          await animateBattle(sock, groupJid);
          await send(r, [me.jid, target.jid]);
        } else {
          await send(r);
        }
      }
    }
  } else if (action === "defend") {
    const stance = Number(toAsciiDigits(args[0] || ""));
    if (!K.STANCES[stance]) {
      await send({
        title: "🛡️ الدفاع",
        lines: ["", `${ltr(PREFIX + "دفاع 1")}  أسوار (تصد الاقتحام)`, `${ltr(PREFIX + "دفاع 2")}  حراسة ليلية (تكشف التسلل)`, `${ltr(PREFIX + "دفاع 3")}  كمين (يكسر الحصار)`]
      });
    } else {
      mine.stance = stance;
      // نمسح الرسالة عشان المهاجم ميشوفش الخطة (لو البوت مشرف)
      if (!priv && isBotAdmin(sock, metadata)) await deleteMessage(sock, groupJid, message.key);
      await reply(sock, groupJid, undefined, box(sock, "🛡️ الدفاع", ["", "خطة الدفاع اتحفظت 🤫"]));
    }
  }

  await saveKingdoms();
}

/**
 * Owner only:  .add coin <amount> [@member | number | reply]
 * No target = the owner's own kingdom. A minus amount (-500) removes coins.
 */
async function handleAddCoin(sock, message, rest, groupJid) {
  const say = (lines, mentions) => reply(sock, groupJid, message, box(sock, "زيادة الفلوس", lines), mentions);
  const usage = () =>
    say([
      ltr(`${PREFIX}add coin 500 @member`),
      ltr(`${PREFIX}add coin 500 201012345678`),
      "أو رد على رسالة العضو واكتب المبلغ.",
      "من غير تحديد عضو الفلوس بتتضاف لمملكتك.",
      "اكتب -500 لو عايز تخصم."
    ]);

  const tokens = rest.map(toAsciiDigits);
  const amountIndex = tokens.findIndex(t => /^[+-]?\d{1,7}$/.test(t));
  if (amountIndex === -1) return usage();
  const amount = Number(tokens[amountIndex]);
  if (!amount) return usage();

  const ctx = await playerContext(sock, message, groupJid);
  if (!ctx) {
    await say(["معرفتش أقرا بيانات الشات، جرّب تاني."]);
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
        await say(["العضو ده مش في الجروب.", "لو كتبت رقم جرّب تعمل منشن بدله."]);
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
    [
      `${amount > 0 ? "اتضاف" : "اتخصم"} ${K.fmt(Math.abs(amount))} فلوس ${amount > 0 ? "لـ" : "من"} @${userPart(targetJid)}`,
      `الرصيد دلوقتي: ${K.fmt(target.gold)}`
    ],
    [targetJid]
  );
}

/* ───────────────────── Messages counter (msg24) ─────────────────────
   Counts what the bot sees, in 10-minute buckets, kept for 24 hours.
──────────────────────────────────────────────────────────────── */

const BUCKET_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
let statsDirty = false;

function recordMessage(groupJid, senderJid, ts = Date.now()) {
  if (!senderJid) return;
  const group = (msgStats[groupJid] ||= {});
  const bucket = (group[Math.floor(ts / BUCKET_MS)] ||= { t: 0, u: {} });
  bucket.t += 1;
  bucket.u[senderJid] = (bucket.u[senderJid] || 0) + 1;
  statsDirty = true;
}

function pruneStats(now = Date.now()) {
  const min = Math.floor((now - DAY_MS - BUCKET_MS) / BUCKET_MS);
  for (const [groupJid, group] of Object.entries(msgStats)) {
    for (const key of Object.keys(group)) if (Number(key) < min) delete group[key];
    if (!Object.keys(group).length) delete msgStats[groupJid];
  }
}

async function flushStats() {
  if (!statsDirty) return;
  statsDirty = false;
  pruneStats();
  try {
    const tmp = `${MSGSTATS_FILE}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(msgStats));
    await fs.rename(tmp, MSGSTATS_FILE);
  } catch (error) {
    statsDirty = true;
    console.error("Could not save message stats:", error?.message || error);
  }
}

function summarizeStats(groupJid, now = Date.now()) {
  const group = msgStats[groupJid] || {};
  const from = Math.floor((now - DAY_MS) / BUCKET_MS);
  let total = 0;
  const users = {};
  const hours = {};
  for (const [key, bucket] of Object.entries(group)) {
    const idx = Number(key);
    if (idx < from) continue;
    total += bucket.t;
    for (const [u, n] of Object.entries(bucket.u)) users[u] = (users[u] || 0) + n;
    const hourKey = Math.floor((idx * BUCKET_MS) / 3600000);
    hours[hourKey] = (hours[hourKey] || 0) + bucket.t;
  }
  const top = Object.entries(users).sort((a, b) => b[1] - a[1]);
  const peak = Object.entries(hours).sort((a, b) => b[1] - a[1])[0] || null;
  return { total, members: top.length, top, peak };
}

function hourLabel(hourKey) {
  const date = new Date(hourKey * 3600000);
  try {
    return new Intl.DateTimeFormat("ar-EG", { hour: "numeric", hour12: true, timeZone: "Africa/Cairo" }).format(date);
  } catch {
    return `${date.getUTCHours()}:00 UTC`;
  }
}

async function handleMsg24(sock, message, chat) {
  const { jid } = senderTag(sock, message);
  if (onCooldown(`${chat}:msg24`, 20000)) return;
  const stats = summarizeStats(chat);
  const lines = [];
  if (!stats.total) {
    lines.push("لسه مفيش رسايل اتسجلت. البوت بيعد من وقت ما اتشغّل.");
    await reply(sock, chat, message, box(sock, "رسايل آخر 24 ساعة", lines));
    return;
  }
  lines.push(`إجمالي الرسايل: ${stats.total}`);
  lines.push(`عدد المتفاعلين: ${stats.members}`);
  if (stats.peak) lines.push(`أنشط ساعة: ${hourLabel(Number(stats.peak[0]))}  (${stats.peak[1]} رسالة)`);
  lines.push("", "*الأكتر تفاعل*");
  const topFive = stats.top.slice(0, 5);
  topFive.forEach(([u, n], i) => lines.push(`${i + 1}. @${userPart(u)}  ·  ${n} رسالة`));
  lines.push("", "البوت بيحسب الرسايل اللي شافها من وقت ما اتشغّل.");
  await reply(sock, chat, message, box(sock, "رسايل آخر 24 ساعة", lines), topFive.map(([u]) => u));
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
  if (reason) lines.push(`السبب: ${reason}`);
  lines.push(`الإنذار: ${count} من ${STRIKE_LIMIT}`);
  if (deleteKey) {
    lines.push(
      botAdmin
        ? deleted ? "الرسالة اتمسحت." : "معرفتش أمسح الرسالة."
        : "أنا مش مشرف، فمعرفتش أمسح الرسالة."
    );
  }
  if (admins.length) lines.push(admins.map(id => "@" + userPart(id)).join(" "));

  await sock.sendMessage(groupJid, {
    text: box(sock, "إنذار", lines),
    mentions: [targetId, ...admins]
  });

  if (count < STRIKE_LIMIT) return count;

  if (!botAdmin) {
    await sock.sendMessage(groupJid, {
      text: box(sock, "إنذار", ["", `وصل ${STRIKE_LIMIT} إنذارات بس أنا مش مشرف فمقدرش أطرده.`])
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
      text: box(sock, "طرد", ["", ok ? `اتطرد بعد ${STRIKE_LIMIT} إنذارات.` : "واتساب رفض الطرد."])
    });
  } catch (error) {
    console.error("Could not remove member:", error?.message || error);
    await sock.sendMessage(groupJid, {
      text: box(sock, "طرد", ["", "معرفتش أطرد العضو. اتأكد إني مشرف."])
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
    headline: kind === "contact" ? "اتبعتت جهة اتصال من {user}." : "{user} عمل منشن للجروب في الستوري.",
    deleteKey: message.key,
    tagAdmins: true
  });
}

/** Admin or owner check for .s / .us / .mu / .unmu. Replies once if the sender isn't allowed. */
async function requireAdmin(sock, message, chat, title) {
  const metadata = await getMetadata(sock, chat);
  if (!metadata) return null;
  const author = senderParticipant(message, metadata);
  if (!isOwnerSender(message, metadata) && !author?.admin) {
    await reply(sock, chat, message, box(sock, title, ["", "الأمر ده للمشرفين بس."]));
    return null;
  }
  return metadata;
}

/** .s  — warns a member (reply, mention or number). The owner may warn admins; admins may not. */
async function handleWarnCommand(sock, message, args, groupJid) {
  const say = lines => reply(sock, groupJid, message, box(sock, "إنذار", ["", ...lines]));

  const metadata = await requireAdmin(sock, message, groupJid, "إنذار");
  if (!metadata) return;

  const found = resolveMember(sock, message, groupJid, metadata, args);
  if (found.error === "none") {
    await say(["رد على رسالة العضو أو اعمل منشن أو اكتب رقمه:", ltr(`${PREFIX}s`), ltr(`${PREFIX}s @عضو السبب`), ltr(`${PREFIX}s 201012345678`)]);
    return;
  }
  if (found.error === "missing") {
    await say(["العضو ده مش في الجروب.", "لو كتبت رقم جرّب تعمل منشن بدله."]);
    return;
  }

  const target = found.participant;
  if (isBotParticipant(sock, target) || isOwnerParticipant(target) || (target.admin && !isOwnerSender(message, metadata))) {
    await say(["مقدرش أدّي إنذار للبوت أو للمالك، والمشرف مينفعش يتحذر غير من المالك."]);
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
    headline: target.admin ? "{user} خد إنذار من المالك." : "{user} خد إنذار من مشرف.",
    reason,
    deleteKey
  });
}

/** .us  — removes one warning (or all with "كله"). Only the owner can touch an admin's warnings. */
async function handleUnwarnCommand(sock, message, args, groupJid) {
  const say = (lines, mentions) => reply(sock, groupJid, message, box(sock, "شيل إنذار", ["", ...lines]), mentions);

  const metadata = await requireAdmin(sock, message, groupJid, "شيل إنذار");
  if (!metadata) return;

  const found = resolveMember(sock, message, groupJid, metadata, args);
  if (found.error === "none") {
    await say(["رد على رسالة العضو أو اعمل منشن أو اكتب رقمه:", ltr(`${PREFIX}us @عضو`), ltr(`${PREFIX}us @عضو كله`)]);
    return;
  }
  if (found.error === "missing") {
    await say(["العضو ده مش في الجروب."]);
    return;
  }

  const target = found.participant;
  if (target.admin && !isOwnerSender(message, metadata)) {
    await say(["إنذارات المشرفين يشيلها المالك بس."]);
    return;
  }
  const key = strikeKeyFor(groupJid, target.id);
  const current = strikes[key] || 0;
  if (!current) {
    await say([`@${userPart(target.id)} معندوش إنذارات.`], [target.id]);
    return;
  }

  const all = args.some(a => ["all", "كله", "الكل", "كل"].includes(a.toLowerCase()));
  const left = all ? 0 : current - 1;
  if (left > 0) strikes[key] = left;
  else delete strikes[key];
  await writeJson(STRIKES_FILE, strikes);

  await say([`اتشال ${all ? "كل الإنذارات" : "إنذار"} من @${userPart(target.id)}.`, `الإنذارات دلوقتي: ${left} من ${STRIKE_LIMIT}`], [target.id]);
}

/** .انذارات @member  /  .انذاراتي */
async function handleWarningsView(sock, message, args, groupJid, own) {
  const say = (lines, mentions) => reply(sock, groupJid, message, box(sock, "الإنذارات", ["", ...lines]), mentions);

  const metadata = await getMetadata(sock, groupJid);
  if (!metadata) return;

  let target;
  if (own) {
    target = senderParticipant(message, metadata);
    if (!target) {
      await say(["معرفتش أحدد مين إنت في الجروب."]);
      return;
    }
  } else {
    const found = resolveMember(sock, message, groupJid, metadata, args);
    if (found.error === "none") {
      await say(["اعمل منشن للعضو أو رد على رسالته أو اكتب رقمه:", ltr(`${PREFIX}انذارات @عضو`), ltr(`${PREFIX}انذارات 201012345678`)]);
      return;
    }
    if (found.error === "missing") {
      await say(["العضو ده مش في الجروب."]);
      return;
    }
    target = found.participant;
  }

  const count = strikes[strikeKeyFor(groupJid, target.id)] || 0;
  await say([`@${userPart(target.id)}`, `الإنذارات: ${count} من ${STRIKE_LIMIT}`], [target.id]);
}

/* ───────────────────────── Mute (mu / unmu) ─────────────────────────
   Saved inside group-settings.json as: mutes = [ [all known ids of a member], ... ]
──────────────────────────────────────────────────────────────── */

const isMutedIds = (groupJid, ids) => (groupSettings[groupJid]?.mutes || []).some(entry => entry.some(id => ids.includes(id)));

/** Deletes a muted member's message. Returns true if the message must be ignored. */
async function enforceMute(sock, message, groupJid) {
  if (message.key.fromMe || isChatDisabled(groupJid)) return false;
  const ids = senderIds(message);
  if (!isMutedIds(groupJid, ids) || ids.includes(ownerJid)) return false;
  const silent = /^(protocolMessage|reactionMessage|encReactionMessage|senderKeyDistributionMessage|messageContextInfo|pollUpdateMessage|pinInChatMessage|keepInChatMessage)$/;
  if (!Object.keys(unwrapMessage(message.message)).some(k => !silent.test(k))) return false;
  await deleteMessage(sock, groupJid, message.key);
  return true;
}

async function handleMuteCommand(sock, message, args, groupJid, mute) {
  const title = mute ? "كتم" : "فك الكتم";
  const say = (lines, mentions) => reply(sock, groupJid, message, box(sock, title, ["", ...lines]), mentions);

  const metadata = await requireAdmin(sock, message, groupJid, title);
  if (!metadata) return;

  const found = resolveMember(sock, message, groupJid, metadata, args);
  if (found.error === "none") {
    await say(["رد على رسالة العضو أو اعمل منشن أو اكتب رقمه:", ltr(`${PREFIX}${mute ? "mu" : "unmu"} @عضو`)]);
    return;
  }
  // unmu also works for a number that already left the group
  const gone = !mute && found.error === "missing" ? numberFromArgs(args) : null;
  if (found.error && !gone) {
    await say(["العضو ده مش في الجروب."]);
    return;
  }

  const target = found.participant;
  const ids = target ? participantIds(target) : [normalizeJid(gone)];
  const shown = target?.id || ids[0];
  const tag = "@" + userPart(shown);

  if (target && (isBotParticipant(sock, target) || isOwnerParticipant(target) || (target.admin && !isOwnerSender(message, metadata)))) {
    await say(["مقدرش أنفّذ ده على البوت أو المالك، والمشرف مينفعش يتحكم فيه غير المالك."]);
    return;
  }
  if (mute && !isBotAdmin(sock, metadata)) {
    await say(["لازم أكون مشرف عشان أمسح رسايل المكتوم."]);
    return;
  }

  if (mute === isMutedIds(groupJid, ids)) {
    await say([mute ? `${tag} مكتوم أصلاً.` : `${tag} مش مكتوم.`], [shown]);
    return;
  }

  const current = groupSettings[groupJid]?.mutes || [];
  const next = mute ? [...current, ids] : current.filter(entry => !entry.some(id => ids.includes(id)));
  await updateSettings(groupJid, { mutes: next });
  await say([mute ? `${tag} اتكتم. أي رسالة منه هتتمسح.` : `${tag} اتفك عنه الكتم.`], [shown]);
}

/* ───────────────────────── Chat control (ch / chl) ───────────────────────── */

async function handleChatLock(sock, message, groupJid, lock) {
  const title = "Chat Control · الشات";
  const say = text => reply(sock, groupJid, message, box(sock, title, ["", text]));

  const metadata = await requireAdmin(sock, message, groupJid, title);
  if (!metadata) return;
  if (!isBotAdmin(sock, metadata)) return say("لازم أكون مشرف عشان أغيّر إعدادات الشات.");
  if (Boolean(metadata.announce) === lock) return say(lock ? "الشات مقفول أصلاً." : "الشات مفتوح أصلاً.");

  try {
    // "announcement" = only admins can send messages
    await sock.groupSettingUpdate(groupJid, lock ? "announcement" : "not_announcement");
    metaCache.delete(groupJid);
    await say(lock ? "الشات اتقفل. المشرفين بس يقدروا يبعتوا رسايل." : "الشات اتفتح. كل الأعضاء يقدروا يتكلموا.");
  } catch (error) {
    console.error("Chat setting change failed:", error?.message || error);
    await say("واتساب رفض الطلب، جرّب تاني.");
  }
}

/* ───────────────────────── Commands ───────────────────────── */

const OWNER_COMMANDS = new Set(["k", "a", "an", "add", "addcoin", "d", "منع_جهات", "games", "بوت", "bot"]);
const COIN_WORDS = new Set(["coin", "coins", "عملة", "عملات", "فلوس"]);


/**
 * NovaUltra - كشف الصور والفيديوهات المخفية (View Once)
 */
const NovaUltra = async ({ sock, message, groupJid }) => {
    // الحصول على الرسالة المستشهد بها
    const quotedMsg = message.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    
    if (!quotedMsg) {
        await sock.sendMessage(groupJid, { 
            text: box(sock, 'تنبيه', ['🍷 *رد على فيديو أو صورة تم تعيينها للمشاهدة مرة واحدة فقط.*']) 
        }, { quoted: message });
        return false;
    }

    try {
        let mediaType = null;
        let mediaMessage = null;
        let quotedKey = null; // متغير جديد لحفظ مفتاح الرسالة الأصلية

        // محاولة استخراج الوسائط والمفتاح
        if (quotedMsg.imageMessage) {
            mediaType = 'image';
            mediaMessage = quotedMsg.imageMessage;
            quotedKey = message.message.extendedTextMessage.contextInfo.stanzaId || message.key.id;
        } else if (quotedMsg.videoMessage) {
            mediaType = 'video';
            mediaMessage = quotedMsg.videoMessage;
            quotedKey = message.message.extendedTextMessage.contextInfo.stanzaId || message.key.id;
        } else if (quotedMsg.viewOnceMessage) {
            const innerMsg = quotedMsg.viewOnceMessage.message;
            if (innerMsg.imageMessage) {
                mediaType = 'image';
                mediaMessage = innerMsg.imageMessage;
                quotedKey = quotedMsg.viewOnceMessage.message?.senderKeyDistributionMessage?.groupId || message.key.id;
            } else if (innerMsg.videoMessage) {
                mediaType = 'video';
                mediaMessage = innerMsg.videoMessage;
                quotedKey = quotedMsg.viewOnceMessage.message?.senderKeyDistributionMessage?.groupId || message.key.id;
            }
        } else if (quotedMsg.viewOnceMessageV2) {
            const innerMsg = quotedMsg.viewOnceMessageV2.message;
            if (innerMsg.imageMessage) {
                mediaType = 'image';
                mediaMessage = innerMsg.imageMessage;
                quotedKey = quotedMsg.viewOnceMessageV2.message?.senderKeyDistributionMessage?.groupId || message.key.id;
            } else if (innerMsg.videoMessage) {
                mediaType = 'video';
                mediaMessage = innerMsg.videoMessage;
                quotedKey = quotedMsg.viewOnceMessageV2.message?.senderKeyDistributionMessage?.groupId || message.key.id;
            }
        }

        if (!mediaType || !mediaMessage) {
            await sock.sendMessage(groupJid, { 
                text: box(sock, 'تنبيه', ['🍷 *الرجاء الرد على صورة أو فيديو تم تعيينه للمشاهدة مرة واحدة.*']) 
            }, { quoted: message });
            return false;
        }

        // تحميل الوسائط باستخدام المفتاح المستخرج
        const buffer = await sock.downloadMediaMessage({
            key: { ...message.key, id: quotedKey }, // استخدام المفتاح الدقيق للرسالة الأصلية
            fromMe: message.key.fromMe,
            remoteJid: message.key.remoteJid,
            participant: message.key.participant
        }, mediaType);

        // التسمية التوضيحية
        let caption = mediaMessage.caption || '';
        caption += '\n\n🍷 لا يسمح لك بإخفاء شيء هنا! هااا 🤫';

        // إرسال الوسائط
        await sock.sendMessage(groupJid, {
            [mediaType]: buffer,
            caption: caption
        }, { quoted: message });

        return true;

    } catch (e) {
        console.error('خطأ في فحص الوسائط:', e);
        await sock.sendMessage(groupJid, { 
            text: box(sock, 'خطأ', ['🍷 حدث خطأ أثناء محاولة فحص الوسائط. تأكد أن الصورة لم تنتهِ وقتها.']) 
        }, { quoted: message });
        return false;
    }
};

/** body = the message text with the prefix already removed. */
async function handleCommand(sock, message, body, groupJid) {
    // أمر مين أجمل بنت في الكون
  const beautyQuestion = normalizeWord(body)
    .replace(/[؟?!.,،]/g, "")
    .trim();

  if (/^مين اجمل بنت (?:في\s+الكون|ف(?:ي)?\s*(?:ال|ل)?كون|بالكون)$/.test(beautyQuestion)) {
    await reply(
      sock,
      groupJid,
      message,
      "𝓢𝓾𝓷 𝓴𝓲𝓼𝓼_𝓟𝓮𝓬𝓴 🫦🕷 بيك المزهه 💋"
    );
    return;
  }
  const [rawCommand, ...args] = body.trim().split(/\s+/);
  let command = (rawCommand || "").toLowerCase().replace(/[أإآ]/g, "ا");
  if (!command) return;
  if (command === "انذار") command = "s";

  const say = text => reply(sock, groupJid, message, text);
  const inGroup = isGroupChat(groupJid);
  const groupOnly = () => say(box(sock, "جروبات بس", ["", "الأمر ده بيشتغل جوه الجروبات بس."]));

  // When the bot is switched off in this chat, only the on/off command still works.
  if (isChatDisabled(groupJid) && command !== "بوت" && command !== "bot") return;

  // ريأكت على المنيو والمملكة
  if (["m", "menu", "مملكة", "مملكه"].includes(command)) {
    await sock.sendMessage(groupJid, { react: { text: Math.random() < 0.5 ? "🍷" : "🥃", key: message.key } });
  }

  if (command === "save") {
      await NovaUltra({ sock, message, groupJid });
      return;
  }

  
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

  // التخمين: .guess أو .g أو .25
  const bareNumber = /^\d{1,2}$/.test(toAsciiDigits(command)) && guessGames.has(groupJid);
  if (command === "guess" || command === "g" || bareNumber) {
    if (groupSettings[groupJid]?.games === false) return;
    await handleGuess(sock, message, bareNumber ? [command] : args, groupJid);
    return;
  }

  if (command === "جيفت" || command === "gift" || command === "هدية" || command === "هديه") {
    if (!inGroup) return groupOnly();
    if (groupSettings[groupJid]?.games === false) return;
    await handleGift(sock, message, args, groupJid);
    return;
  }

  if (BOMB_WORDS.has(command)) {
    if (!inGroup) return groupOnly();
    if (groupSettings[groupJid]?.games === false) return;
    await handleBomb(sock, message, command, groupJid);
    return;
  }

  if (command === "كتابة" || command === "كتابه" || command === "تفكيك") {
    if (groupSettings[groupJid]?.games === false) return;
    await startQuiz(sock, message, command === "تفكيك" ? "split" : "type", groupJid);
    return;
  }

  if (command === "اعلام" || command === "flag" || command === "flags") {
    if (groupSettings[groupJid]?.games === false) return;
    await startQuiz(sock, message, "flag", groupJid);
    return;
  }

  if (KINGDOM_ALIASES[command]) {
    if (groupSettings[groupJid]?.games === false) return;
    await handleKingdom(sock, message, KINGDOM_ALIASES[command], args, groupJid);
    return;
  }

  if (command === "msg24") {
    if (!inGroup) return groupOnly();
    await handleMsg24(sock, message, groupJid);
    return;
  }

  // Warnings
  if (command === "s" || command === "us" || command === "انذارات" || command === "انذاراتي") {
    if (!inGroup) return groupOnly();
    if (command === "s") await handleWarnCommand(sock, message, args, groupJid);
    else if (command === "us") await handleUnwarnCommand(sock, message, args, groupJid);
    else await handleWarningsView(sock, message, args, groupJid, command === "انذاراتي");
    return;
  }

  // Open / close the group chat (owner and admins)
  if (command === "ch" || command === "chl") {
    if (!inGroup) return groupOnly();
    await handleChatLock(sock, message, groupJid, command === "chl");
    return;
  }

  // Mute (owner and admins)
  if (command === "mu" || command === "unmu") {
    if (!inGroup) return groupOnly();
    await handleMuteCommand(sock, message, args, groupJid, command === "mu");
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
  if (!inGroup && !["games", "بوت", "bot"].includes(command) && !isCoinCommand) return groupOnly();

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
    const stateOf = isOff => (isOff ? "مقفول" : "شغال");

    if (!off && !on) {
      await say(box(sock, "التحكم في البوت", [
        "",
        `هنا: ${stateOf(isChatDisabled(groupJid))}`,
        `كل الجروبات: ${stateOf(g.groupsOff)}`,
        `كل الشاتات الخاصة: ${stateOf(g.privateOff)}`,
        "",
        `${ltr(p + "بوت قفل")}  الشات ده بس`,
        `${ltr(p + "بوت قفل الجروبات")}  كل الجروبات`,
        `${ltr(p + "بوت قفل الخاص")}  كل الشاتات الخاصة`,
        `${ltr(p + "بوت قفل كله")}  كل حاجة`,
        "وبـ «فتح» بدل «قفل» عشان يرجع."
      ]));
      return;
    }

    // Which scope? Words after the mode: الجروبات / الخاص / كله. Nothing = this chat only.
    const words = args.slice(1).map(w => w.replace(/^ال/, "")).filter(Boolean);
    const wantsGroups = words.some(w => ["جروبات", "groups"].includes(w));
    const wantsPrivate = words.some(w => ["خاص", "خاصه", "خاصة", "private", "dm"].includes(w));
    const wantsAll = !wantsGroups && !wantsPrivate && words.some(w => ["كل", "كله", "كلها", "all"].includes(w));

    if (words.length && !wantsGroups && !wantsPrivate && !wantsAll) {
      await say(box(sock, "التحكم في البوت", ["", "مفهمتش المقصود.", `جرّب: ${ltr(p + "بوت " + (off ? "قفل" : "فتح") + " الجروبات")} أو الخاص أو كله`]));
      return;
    }

    const verb = off ? "اتقفل" : "اشتغل";
    const undo = ltr(`${p}بوت ${off ? "فتح" : "قفل"}`);

    if (wantsAll) {
      await setBotState("all", off);
      await say(box(sock, "التحكم في البوت", ["", `البوت ${verb} في كل الجروبات وكل الشاتات الخاصة.`, `للعكس: ${undo} كله`]));
    } else if (wantsGroups) {
      await setBotState("groups", off);
      await say(box(sock, "التحكم في البوت", ["", `البوت ${verb} في كل الجروبات.`, `للعكس: ${undo} الجروبات`]));
    } else if (wantsPrivate) {
      await setBotState("private", off);
      await say(box(sock, "التحكم في البوت", ["", `البوت ${verb} في كل الشاتات الخاصة.`, `للعكس: ${undo} الخاص`]));
    } else {
      await updateSettings(groupJid, { disabled: off });
      await say(box(sock, "التحكم في البوت", ["", `البوت ${verb} في ${inGroup ? "الجروب" : "الشات"} ده.`, `للعكس: ${undo}`]));
    }
    return;
  }

  if (command === "منع_جهات") {
    const turnOff = (args[0] || "") === "قفل";
    await updateSettings(groupJid, { contactProtection: !turnOff });
    const lines = ["", turnOff ? "الحالة: متوقفة" : "الحالة: شغالة"];
    if (!turnOff) {
      lines.push("بتحمي من: جهات الاتصال ومنشن الجروب في الستوري.");
      lines.push(`${STRIKE_LIMIT} إنذارات وبيتطرد.`);
      if (!botAdmin) lines.push("أنا لسه مش مشرف، فمش هقدر أمسح أو أطرد.");
    }
    await say(box(sock, "حماية الجروب", lines));
    return;
  }

  if (command === "games") {
    const mode = (args[0] || "").toLowerCase();
    if (mode !== "on" && mode !== "off") {
      await say(box(sock, "الألعاب", ["", `الاستخدام: ${ltr(PREFIX + "games on")} أو ${ltr(PREFIX + "games off")}`]));
      return;
    }
    await updateSettings(groupJid, { games: mode === "on" });
    await say(box(sock, "الألعاب", ["", mode === "on" ? "الحالة: شغالة" : "الحالة: متوقفة"]));
    return;
  }

  const quoted = getQuoted(sock, message, groupJid);

  if (command === "a" || command === "an") {
    const promote = command === "a";
    const title = promote ? "رفع مشرف" : "خفض مشرف";
    const mentioned = getContextInfo(message.message)?.mentionedJid || [];
    const targetJid = mentioned[0] || quoted?.participant || numberFromJoinedArgs(args);

    if (!targetJid) {
      await say(box(sock, title, ["", "اعمل منشن للعضو أو رد على رسالته أو اكتب رقمه:", ltr(`${PREFIX}${command} @عضو`), ltr(`${PREFIX}${command} 201012345678`)]));
      return;
    }

    const target = findParticipant(metadata, targetJid);
    if (!target) {
      await say(box(sock, title, ["", "العضو ده مش في الجروب.", "لو كتبت رقم جرّب تعمل منشن بدله."]));
      return;
    }
    if (promote && target.admin) {
      await say(box(sock, title, ["", "هو أصلاً مشرف."]));
      return;
    }
    if (!promote && !target.admin) {
      await say(box(sock, title, ["", "هو مش مشرف أصلاً."]));
      return;
    }
    if (!promote && (isBotParticipant(sock, target) || isOwnerParticipant(target))) {
      await say(box(sock, title, ["", "مقدرش أخفض الحساب ده."]));
      return;
    }
    if (!botAdmin) {
      await say(box(sock, title, ["", "لازم أكون مشرف عشان أعدّل صلاحيات الأعضاء."]));
      return;
    }
    try {
      const ok = await changeAdminRole(sock, groupJid, target.id, promote ? "promote" : "demote");
      await reply(
        sock,
        groupJid,
        message,
        box(sock, title, ["", ok ? `@${userPart(target.id)} ${promote ? "بقى مشرف." : "اتشالت منه الإشراف."}` : "واتساب رفض الطلب."]),
        ok ? [target.id] : undefined
      );
    } catch (error) {
      console.error("Admin role change failed:", error?.message || error);
      await say(box(sock, title, ["", "معرفتش أنفّذ الطلب."]));
    }
    return;
  }

  if (command === "d") {
    if (!quoted) {
      await say(box(sock, "مسح رسالة", ["", "رد على الرسالة اللي عايز تمسحها."]));
      return;
    }
    if (!quoted.key.fromMe && !botAdmin) {
      await say(box(sock, "مسح رسالة", ["", "لازم أكون مشرف عشان أمسح رسايل الأعضاء."]));
      return;
    }
    const ok = await deleteMessage(sock, groupJid, quoted.key);
    if (!ok) await say(box(sock, "مسح رسالة", ["", "معرفتش أمسح الرسالة دي."]));
    return;
  }

  if (command === "k") {
    const mentioned = getContextInfo(message.message)?.mentionedJid || [];
    const targetJid = mentioned[0] || quoted?.participant;
    if (!targetJid) {
      await say(box(sock, "طرد", ["", `اعمل منشن للعضو (${ltr(PREFIX + "k @عضو")}) أو رد على رسالته.`]));
      return;
    }
    const target = findParticipant(metadata, targetJid);
    if (!target) {
      await say(box(sock, "طرد", ["", "العضو ده مش في الجروب."]));
      return;
    }
    if (isBotParticipant(sock, target) || isOwnerParticipant(target)) {
      await say(box(sock, "طرد", ["", "مقدرش أطرد الحساب ده."]));
      return;
    }
    if (!botAdmin) {
      await say(box(sock, "طرد", ["", "لازم أكون مشرف عشان أطرد."]));
      return;
    }
    try {
      const ok = await removeMember(sock, groupJid, target.id);
      await say(box(sock, "طرد", ["", ok ? "اتطرد." : "واتساب رفض الطلب (ممكن يكون صاحب الجروب)."]));
    } catch (error) {
      console.error("Kick failed:", error?.message || error);
      await say(box(sock, "طرد", ["", "معرفتش أطرد العضو."]));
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
  currentSock = sock;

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

        // Muted members: delete the message and ignore it completely.
        if (inGroup && (await enforceMute(sock, message, groupJid))) continue;

        if (process.env.DEBUG_MSG === "1") {
          console.log("MSG types:", Object.keys(unwrapMessage(message.message)).join(", "));
        }

        const text = getText(message.message);

        // Count group messages for msg24 (the bot's own replies are skipped).
        if (inGroup && isCountableMessage(message.message)) {
          const mine = message.key.fromMe;
          const isBotOutput = mine && (!text || text.includes(MARK));
          if (!isBotOutput && (type === "notify" || mine)) {
            const who = message.key.participant || (mine ? sock.user?.id : "");
            if (who) recordMessage(groupJid, normalizeJid(who));
          }
        }

        const usedPrefix = text ? PREFIXES.find(p => text.startsWith(p)) : null;
        if (text === "..") {
          await handleReplay(sock, message, groupJid);
        } else if (usedPrefix) {
          await handleCommand(sock, message, text.slice(usedPrefix.length), groupJid);
        } else if (text && quizGames.has(groupJid)) {
          await handleQuizAnswer(sock, message, text, groupJid);
        }

        if (inGroup && !usedPrefix && text !== ".." && !isChatDisabled(groupJid) && groupSettings[groupJid]?.games !== false) {
          await passBomb(sock, message, groupJid);
          await countGift(sock, message, groupJid);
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

/* Save pending data when the process is asked to stop (pm2 restart / stop). */
async function shutdown() {
  try {
    await flushStats();
    for (const [chat, gift] of gifts) await refundGift(chat, gift);
    await saveKingdoms();
  } finally {
    process.exit(0);
  }
}

if (process.env.KURO_TEST !== "1") {
  setInterval(flushStats, 60_000).unref();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  startBot().catch(error => {
    console.error("Bot failed to start:", error);
    process.exit(1);
  });
}

// Exposed only so the logic can be tested without a WhatsApp connection.
export const __test = {
  box, menuText, handleCommand, handleQuizAnswer, handleReplay, handleGuess, startQuiz,
  recordMessage, summarizeStats, strikes, groupSettings, kingdoms, quizGames, lastGameKind,
  SINGLE_WORDS, SPLIT_WORDS, ANIME_TITLES, COUNTRIES, COUNTRY_KEYS, normCountry, normalizeWord,
  wordAnswerMatches, isGroupStatusMention, isCountableMessage, ltr, PREFIXES, enforceMute,
  matchScore, rankCandidates, fetchAudio
};
