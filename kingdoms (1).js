/* ─────────────────────────────────────────────────────────────
   Kingdoms — game logic only (no WhatsApp code in here).
   Every function receives the kingdom object and mutates it;
   index.js is responsible for saving to disk and sending messages.
───────────────────────────────────────────────────────────────── */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const config = { prefix: "." };

/** Shows a command the way it is typed (dot on the left) even inside an Arabic sentence. */
export const cmd = text => "\u202A" + config.prefix + text + "\u202C";

export const MAX_LEVEL = 30;
const INCOME_CAP_HOURS = 10;
const MONSTER_COOLDOWN = 5 * MINUTE;
const ATTACK_COOLDOWN = 20 * MINUTE;
const NEWBIE_SHIELD = 60 * MINUTE;
const HIT_SHIELD = 30 * MINUTE;
const MIN_TARGET_GOLD = 100;

/* ───────────────────────── Shop catalogue ─────────────────────────
   growth = price multiplier per unit already owned, so spamming one item
   gets expensive and players naturally mix their purchases.
──────────────────────────────────────────────────────────────── */

export const ITEMS = [
  // Army
  { id: 1, cat: "soldier", name: "جندي", cost: 40, growth: 1.03, level: 1, atk: 3, def: 1, hp: 8 },
  { id: 2, cat: "soldier", name: "رامي", cost: 90, growth: 1.03, level: 2, atk: 7, def: 1, hp: 6 },
  { id: 3, cat: "soldier", name: "فارس", cost: 220, growth: 1.03, level: 4, atk: 9, def: 6, hp: 22 },
  // Weapons
  { id: 4, cat: "weapon", name: "سيف خشبي", cost: 140, growth: 1.18, level: 1, atk: 8 },
  { id: 5, cat: "weapon", name: "سيف حديد", cost: 450, growth: 1.18, level: 2, atk: 20 },
  { id: 6, cat: "weapon", name: "فأس حرب", cost: 1200, growth: 1.18, level: 3, atk: 45 },
  { id: 7, cat: "weapon", name: "نشاب ثقيل", cost: 3000, growth: 1.18, level: 5, atk: 95 },
  { id: 8, cat: "weapon", name: "قاتل التنين", cost: 8000, growth: 1.18, level: 7, atk: 200 },
  // Defenses
  { id: 9, cat: "defense", name: "سور خشبي", cost: 140, growth: 1.18, level: 1, def: 6 },
  { id: 10, cat: "defense", name: "سور حجري", cost: 450, growth: 1.18, level: 2, def: 16 },
  { id: 11, cat: "defense", name: "برج مراقبة", cost: 1200, growth: 1.18, level: 3, def: 36 },
  { id: 12, cat: "defense", name: "خندق مائي", cost: 3000, growth: 1.18, level: 5, def: 80 },
  { id: 13, cat: "defense", name: "بوابة حديدية", cost: 8000, growth: 1.18, level: 7, def: 170 },
  // Pets (limited amount each)
  { id: 14, cat: "pet", name: "ذئب الحرب", cost: 600, growth: 1.35, level: 2, max: 5, atk: 14 },
  { id: 15, cat: "pet", name: "دب حارس", cost: 600, growth: 1.35, level: 2, max: 5, def: 16, hp: 30 },
  { id: 16, cat: "pet", name: "أوزة ذهبية", cost: 900, growth: 1.35, level: 3, max: 5, income: 35 },
  { id: 17, cat: "pet", name: "صقر الغنائم", cost: 1500, growth: 1.35, level: 4, max: 5, lootBonus: 0.1 },
  { id: 18, cat: "pet", name: "فرخ تنين", cost: 9000, growth: 1.35, level: 7, max: 3, atk: 70, def: 40, hp: 80 },
  // مستويات أعلى
  { id: 19, cat: "soldier", name: "حارس ملكي", cost: 900, growth: 1.03, level: 9, atk: 30, def: 20, hp: 60 },
  { id: 20, cat: "soldier", name: "فيل حرب", cost: 5000, growth: 1.03, level: 15, atk: 150, def: 90, hp: 300 },
  { id: 21, cat: "soldier", name: "فارس التنين", cost: 30000, growth: 1.03, level: 23, atk: 800, def: 400, hp: 1200 },
  { id: 22, cat: "weapon", name: "منجنيق", cost: 20000, growth: 1.18, level: 9, atk: 420 },
  { id: 23, cat: "weapon", name: "مدفع", cost: 60000, growth: 1.18, level: 13, atk: 1100 },
  { id: 24, cat: "weapon", name: "رمح البرق", cost: 200000, growth: 1.18, level: 18, atk: 2800 },
  { id: 25, cat: "weapon", name: "سيف الأساطير", cost: 800000, growth: 1.18, level: 24, atk: 7500 },
  { id: 26, cat: "weapon", name: "شعلة العنقاء", cost: 3000000, growth: 1.18, level: 30, atk: 18000 },
  { id: 27, cat: "defense", name: "سور فولاذي", cost: 20000, growth: 1.18, level: 9, def: 350 },
  { id: 28, cat: "defense", name: "حصن داخلي", cost: 80000, growth: 1.18, level: 14, def: 1100 },
  { id: 29, cat: "defense", name: "درع سحري", cost: 400000, growth: 1.18, level: 20, def: 3600 },
  { id: 30, cat: "defense", name: "حارس العمالقة", cost: 2000000, growth: 1.18, level: 27, def: 11000 },
  { id: 31, cat: "building", name: "مزرعة", cost: 1000, growth: 1.35, level: 3, max: 10, income: 60 },
  { id: 32, cat: "building", name: "سوق", cost: 10000, growth: 1.35, level: 8, max: 10, income: 300 },
  { id: 33, cat: "building", name: "منجم دهب", cost: 80000, growth: 1.35, level: 14, max: 10, income: 1500 },
  { id: 34, cat: "building", name: "ميناء", cost: 500000, growth: 1.35, level: 21, max: 10, income: 6000 },
  { id: 35, cat: "building", name: "بنك ملكي", cost: 3000000, growth: 1.35, level: 28, max: 5, income: 25000 },
  { id: 36, cat: "pet", name: "عنقاء", cost: 250000, growth: 1.35, level: 20, max: 3, atk: 900, def: 600, hp: 1500 }
];

const ITEM_BY_ID = new Map(ITEMS.map(i => [i.id, i]));

const CATEGORIES = [
  ["soldier", "الجيش"],
  ["weapon", "الأسلحة"],
  ["defense", "الدفاعات"],
  ["building", "المباني"],
  ["pet", "الحيوانات"]
];

/* ───────────────────────── Helpers ───────────────────────── */

export const fmt = n => Math.round(n).toLocaleString("en-US");

export function fmtTime(ms) {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)} س ${Math.floor((s % 3600) / 60)} د`;
  if (s >= 60) return `${Math.floor(s / 60)} د ${s % 60} ث`;
  return `${s} ث`;
}

const result = (title, lines, ok = true) => ({ ok, title, lines: ["", ...lines] });
const fail = (title, ...lines) => result(title, lines, false);

const price = (item, owned) => Math.round(item.cost * item.growth ** owned);

function statLine(item) {
  const parts = [];
  if (item.atk) parts.push(`هجوم +${item.atk}`);
  if (item.def) parts.push(`دفاع +${item.def}`);
  if (item.income) parts.push(`دخل +${item.income}/س`);
  if (item.lootBonus) parts.push(`غنائم +${Math.round(item.lootBonus * 100)}%`);
  if (!parts.length && item.hp) parts.push(`صحة +${item.hp}`);
  return parts.join("، ");
}

/** Arabic-friendly normalisation so "سيف خشبى" / "سيف خشبي" both match. */
const normalizeAr = s =>
  String(s)
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .trim();

/** Finds an item by number or by (part of) its Arabic name. */
export function findItem(token) {
  const t = String(token).trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return ITEM_BY_ID.get(Number(t)) || null;
  const n = normalizeAr(t);
  const exact = ITEMS.find(i => normalizeAr(i.name) === n);
  if (exact) return exact;
  const matches = ITEMS.filter(i => normalizeAr(i.name).includes(n));
  return matches.length === 1 ? matches[0] : null;
}

/** Old saves were created in English; show them in Arabic. */
const kName = k =>
  k.name.replace(/^(.*)'s Kingdom$/, "مملكة $1").replace("Nameless Kingdom", "مملكة بلا اسم");

/* ───────────────────────── Kingdom state ───────────────────────── */

export function createKingdom(rulerName, now = Date.now()) {
  return {
    name: rulerName ? `مملكة ${rulerName}` : "مملكة بلا اسم",
    gold: 300,
    level: 1,
    inv: { 1: 5 }, // five starting soldiers
    stage: 1, // next monster to fight
    wins: 0,
    losses: 0,
    lastTick: now,
    monsterReadyAt: 0,
    attackReadyAt: 0,
    shieldUntil: now + NEWBIE_SHIELD,
    createdAt: now
  };
}

export function getStats(k) {
  const s = {
    atk: 0,
    def: 0,
    hp: 100 + 50 * k.level,
    income: 30 + 30 * k.level,
    lootBonus: 0,
    soldiers: 0,
    pets: []
  };
  for (const item of ITEMS) {
    const n = k.inv[item.id] || 0;
    if (!n) continue;
    s.atk += n * (item.atk || 0);
    s.def += n * (item.def || 0);
    s.hp += n * (item.hp || 0);
    s.income += n * (item.income || 0);
    s.lootBonus += n * (item.lootBonus || 0);
    if (item.cat === "soldier") s.soldiers += n;
    if (item.cat === "pet") s.pets.push(`${item.name} x${n}`);
  }
  s.power = Math.round(s.atk + s.def + s.hp / 5);
  return s;
}

/** Adds passive income earned since the last action. Returns gold gained. */
export function collectIncome(k, now = Date.now()) {
  const hours = Math.min((now - k.lastTick) / HOUR, INCOME_CAP_HOURS);
  k.lastTick = now;
  if (hours <= 0) return 0;
  const gain = Math.floor(getStats(k).income * hours);
  k.gold += gain;
  return gain;
}

/** Kills a percentage of the army (rounded up). Returns how many died. */
function applyCasualties(k, pct) {
  let lost = 0;
  for (const item of ITEMS) {
    if (item.cat !== "soldier") continue;
    const n = k.inv[item.id] || 0;
    if (!n) continue;
    const dead = Math.min(n, Math.ceil(n * pct));
    k.inv[item.id] = n - dead;
    lost += dead;
  }
  return lost;
}

/* ───────────────────────── Combat ───────────────────────── */

function simulate(a, d, rng) {
  const A = { ...a };
  const D = { ...d };
  const hit = (x, y) => Math.max(1, ((x.atk * x.atk) / (x.atk + y.def || 1)) * (0.85 + rng() * 0.3));
  let rounds = 0;
  while (rounds < 25 && A.hp > 0 && D.hp > 0) {
    rounds++;
    D.hp -= hit(A, D);
    if (D.hp <= 0) break;
    A.hp -= hit(D, A);
  }
  const aLeft = Math.max(0, A.hp) / a.hp;
  const dLeft = Math.max(0, D.hp) / d.hp;
  return { won: D.hp <= 0 ? true : A.hp <= 0 ? false : aLeft >= dLeft };
}

const MONSTERS = [
  "عفريت", "فأر عملاق", "قاطع طريق", "خنزير بري", "أورك شرس",
  "فارس هيكلي", "ساحرة الظلام", "غول", "تنين مجنّح", "سيّد الشياطين"
];
const TIER_SUFFIX = ["", " جبّار", " قديم", " أسطوري", " خالد"];

export function monsterFor(stage) {
  const base = MONSTERS[(stage - 1) % MONSTERS.length];
  const suffix = TIER_SUFFIX[Math.min(Math.floor((stage - 1) / MONSTERS.length), TIER_SUFFIX.length - 1)];
  const boss = stage % 5 === 0;
  return {
    name: `${base}${suffix}`,
    boss,
    hp: Math.round(70 * 1.27 ** (stage - 1) * (boss ? 1.4 : 1)),
    atk: Math.round(11 * 1.25 ** (stage - 1) * (boss ? 1.15 : 1)),
    def: Math.round(2 * 1.22 ** (stage - 1)),
    reward: Math.round(45 * 1.27 ** (stage - 1) * (boss ? 2 : 1))
  };
}

export function fightMonster(k, now = Date.now(), rng = Math.random) {
  const title = "صيد الوحوش";
  if (k.monsterReadyAt > now) {
    return fail(title, `جيشك بيرتاح، جاهز بعد ${fmtTime(k.monsterReadyAt - now)}`);
  }
  const me = getStats(k);
  if (me.soldiers === 0) {
    return fail(title, "معندكش جنود.", `جنّد الأول بـ ${cmd("متجر 1 5")}`);
  }

  const m = monsterFor(k.stage);
  const battle = simulate({ atk: me.atk, def: me.def, hp: me.hp }, { atk: m.atk, def: m.def, hp: m.hp }, rng);
  k.monsterReadyAt = now + MONSTER_COOLDOWN;

  const head = [
    `${m.boss ? "زعيم  ·  " : ""}مرحلة ${k.stage}: ${m.name}`,
    `صحة ${fmt(m.hp)}  ·  هجوم ${fmt(m.atk)}  ·  دفاع ${fmt(m.def)}`,
    ""
  ];

  if (battle.won) {
    let reward = m.reward * (1 + me.lootBonus);
    const lucky = rng() < 0.12;
    if (lucky) reward *= 2;
    reward = Math.round(reward);
    k.gold += reward;
    k.stage += 1;
    return result(m.boss ? "معركة الزعيم" : title, [...head, "كسبت المعركة", `+${fmt(reward)} فلوس${lucky ? "  (لقيت كنز، الضعف)" : ""}`]);
  }

  const lost = applyCasualties(k, 0.08);
  const scraps = Math.round(m.reward * 0.15); // loot scavenged from the battlefield
  k.gold += scraps;
  return result(
    m.boss ? "معركة الزعيم" : title,
    [...head, "خسرت المعركة", `فقدت ${lost} جندي`, `لقيت ${fmt(scraps)} فلوس على الأرض`, "قوّي جيشك وارجع تاني"],
    false
  );
}

/* كل خطة هجوم ليها دفاع بنفس الرقم بيكسرها */
export const TACTICS = {
  1: { name: "اقتحام", loot: 0.18, loss: 0.14 },
  2: { name: "تسلل", loot: 0.1, loss: 0.05 },
  3: { name: "حصار", loot: 0.14, loss: 0.09 }
};
export const STANCES = { 1: "أسوار", 2: "حراسة ليلية", 3: "كمين برّه القلعة" };

export function attackKingdom(k, target, choice, now = Date.now(), rng = Math.random) {
  const title = "الحرب";
  if (k.attackReadyAt > now) return fail(title, `جيشك بيرتاح، جاهز بعد ${fmtTime(k.attackReadyAt - now)}`);

  const me = getStats(k);
  if (me.soldiers === 0) return fail(title, "معندكش جنود تهاجم بيهم.");
  if (target.shieldUntil > now) return fail(title, `المملكة دي محمية لمدة ${fmtTime(target.shieldUntil - now)}`);
  if (target.gold < MIN_TARGET_GOLD) return fail(title, "المملكة دي معاهاش فلوس تستاهل النهب.");

  const foe = getStats(target);
  const tactic = TACTICS[choice];
  const stance = target.stance || 1 + Math.floor(rng() * 3);
  const blocked = stance === Number(choice);
  const luck = () => 0.85 + rng() * 0.3;
  const attack = (me.atk + me.hp / 5) * (blocked ? 0.65 : 1.25) * luck();
  const defense = (foe.def * 1.15 + foe.atk * 0.5 + foe.hp / 5) * luck();
  const won = attack > defense;

  k.attackReadyAt = now + ATTACK_COOLDOWN;
  k.shieldUntil = 0; // attacking drops your own protection

  let loot = 0;
  if (won) {
    loot = Math.floor(target.gold * tactic.loot);
    target.gold -= loot;
    k.gold += loot;
    k.wins += 1;
    target.losses += 1;
    target.shieldUntil = now + HIT_SHIELD;
  } else {
    k.losses += 1;
    target.wins += 1;
  }
  const myLoss = applyCasualties(k, won ? tactic.loss / 2 : tactic.loss);
  const theirLoss = applyCasualties(target, won ? 0.08 : 0.03);

  return result(title, [
    `الهجوم: ${tactic.name}  ·  الدفاع: ${STANCES[stance]}`,
    blocked ? "🛡️ الدفاع كشف الخطة!" : "🎯 الخطة فاجأت الدفاع!",
    "",
    won ? `🏆 انتصار! نهبت ${fmt(loot)} فلوس` : "💀 الدفاع صمد وهزمك",
    `خسائرك: ${myLoss}  ·  خسائرهم: ${theirLoss}`
  ]);
}

/* ───────────────────────── Shop & upgrades ───────────────────────── */

export function shopView(k) {
  const lines = ["", `ليفل ${k.level}  ·  الفلوس: ${fmt(k.gold)}`];
  for (const [cat, label] of CATEGORIES) {
    const open = ITEMS.filter(i => i.cat === cat && i.level <= k.level);
    if (!open.length) continue;
    lines.push("", `*${label}*`);
    for (const item of open) {
      const owned = k.inv[item.id] || 0;
      const cost = item.max && owned >= item.max ? "أقصى حد" : `${fmt(price(item, owned))} فلوس`;
      lines.push(`${item.id}. ${item.name}  (${statLine(item)})  ·  ${cost}${owned ? `  ·  عندك ${owned}` : ""}`);
    }
  }
  const nextUnlock = ITEMS.filter(i => i.level > k.level).map(i => i.level);
  if (nextUnlock.length) lines.push("", `قطع جديدة بتفتح في ليفل ${Math.min(...nextUnlock)} (${cmd("طور")})`);
  lines.push("", `للشراء: ${cmd("متجر 4")}  أو  ${cmd("متجر جندي 5")}`);
  return result("المتجر", lines);
}

export function buy(k, token, qty = 1) {
  const title = "المتجر";
  const item = findItem(token);
  if (!item) return fail(title, "مش لاقي الصنف ده.", `شوف الأرقام من ${cmd("متجر")} واكتب الرقم`);
  if (k.level < item.level) return fail(title, `${item.name} بيفتح في ليفل ${item.level}`);

  qty = Math.min(50, Math.max(1, Math.floor(qty) || 1));
  const owned = k.inv[item.id] || 0;
  if (item.max) {
    if (owned >= item.max) return fail(title, `وصلت للحد الأقصى من ${item.name} (${item.max})`);
    qty = Math.min(qty, item.max - owned);
  }

  let total = 0;
  for (let i = 0; i < qty; i++) total += price(item, owned + i);
  if (k.gold < total) return fail(title, `فلوسك مش كفاية لـ ${qty} × ${item.name}`, `السعر: ${fmt(total)}  ·  معاك: ${fmt(k.gold)}`);

  k.gold -= total;
  k.inv[item.id] = owned + qty;
  return result(title, [`اشتريت ${qty} × ${item.name}`, `دفعت ${fmt(total)}  ·  فاضل ${fmt(k.gold)}`]);
}

export const upgradeCost = level => Math.round(400 * 1.45 ** (level - 1));

export function upgrade(k) {
  const title = "تطوير القلعة";
  if (k.level >= MAX_LEVEL) return fail(title, "قلعتك وصلت لأعلى ليفل.");

  const cost = upgradeCost(k.level);
  if (k.gold < cost) return fail(title, `🏰 محتاج *${fmt(cost)}* فلوس للتطوير`, `💰 معاك: *${fmt(k.gold)}*`);

  k.gold -= cost;
  k.level += 1;
  const unlocked = ITEMS.filter(i => i.level === k.level).map(i => i.name);
  const lines = [`🏰 قلعتك بقت ليفل *${k.level}*`, `💸 دفعت: *${fmt(cost)}*`, `📈 الدخل: *${fmt(getStats(k).income)}* في الساعة`];
  if (unlocked.length) lines.push(`🔓 اتفتح: *${unlocked.join("، ")}*`);
  if (k.level < MAX_LEVEL) lines.push(`⏭️ التطوير الجاي: *${fmt(upgradeCost(k.level))}* فلوس`);
  return result(title, lines);
}

/* ───────────────────────── البازار (هدايا ومقتنيات) ─────────────────────────
   بيفتح بالقوة (power) أو الدفاع (def) مش بالليفل. مفيش بيع، عشان الهدية يبقى ليها قيمة.
──────────────────────────────────────────────────────────────── */

export const LUXURY = [
  { id: 1, icon: "🥤", name: "كولا", cost: 5_000 },
  { id: 2, icon: "🍔", name: "برجر", cost: 12_000 },
  { id: 3, icon: "🍕", name: "بيتزا", cost: 25_000 },
  { id: 4, icon: "🍣", name: "سوشي", cost: 60_000, stat: "power", need: 500 },
  { id: 5, icon: "🎂", name: "تورتة", cost: 150_000, stat: "power", need: 1_500 },
  { id: 6, icon: "🌹", name: "بوكيه ورد", cost: 300_000, stat: "def", need: 500 },
  { id: 7, icon: "⌚", name: "ساعة فاخرة", cost: 800_000, stat: "power", need: 4_000 },
  { id: 8, icon: "💛", name: "خاتم دهب", cost: 1_500_000, stat: "def", need: 2_000 },
  { id: 9, icon: "💎", name: "ألماس", cost: 4_000_000, stat: "power", need: 10_000 },
  { id: 10, icon: "💍", name: "خاتم ماسي", cost: 9_000_000, stat: "def", need: 6_000 },
  { id: 11, icon: "👑", name: "تاج ملكي", cost: 25_000_000, stat: "power", need: 30_000 }
];

const STAT_LABEL = { power: "قوة", def: "دفاع" };

export function findLuxury(token) {
  const t = normalizeAr(token);
  return LUXURY.find(i => String(i.id) === t || normalizeAr(i.name) === t) || null;
}

const bagList = k => LUXURY.filter(i => k.bag?.[i.id]).map(i => `${i.id}. ${i.icon} ${i.name} × ${k.bag[i.id]}`);

export function bazaarView(k) {
  const s = getStats(k);
  const lines = [`💰 معاك: *${fmt(k.gold)}*`];
  for (const i of LUXURY) {
    const open = !i.stat || s[i.stat] >= i.need;
    lines.push(`${i.id}. ${i.icon} *${i.name}*  ·  ${open ? fmt(i.cost) : `🔒 ${STAT_LABEL[i.stat]} ${fmt(i.need)}`}`);
  }
  lines.push(`للشراء: ${cmd("بازار 3")}`, `للإهداء: ${cmd("اهدي @عضو 3")}`, `مقتنياتك: ${cmd("شنطتي")}`);
  return result("البازار", lines);
}

export function buyLuxury(k, token, qty = 1) {
  const title = "البازار";
  const item = findLuxury(token);
  if (!item) return fail(title, `مش لاقي الحاجة دي، شوف الأرقام من ${cmd("بازار")}`);
  if (item.stat && getStats(k)[item.stat] < item.need) {
    return fail(title, `🔒 ${item.name} محتاج ${STAT_LABEL[item.stat]} *${fmt(item.need)}*`);
  }
  qty = Math.min(20, Math.max(1, Math.floor(qty) || 1));
  const total = item.cost * qty;
  if (k.gold < total) return fail(title, "فلوسك مش كفاية.", `السعر: *${fmt(total)}*`, `معاك: *${fmt(k.gold)}*`);
  k.gold -= total;
  k.bag ||= {};
  k.bag[item.id] = (k.bag[item.id] || 0) + qty;
  return result(title, [`${item.icon} اشتريت *${qty} × ${item.name}*`, `💸 دفعت: *${fmt(total)}*`]);
}

export function bagView(k) {
  const list = bagList(k);
  return result("الشنطة", list.length ? list : [`شنطتك فاضية، شوف ${cmd("بازار")}`]);
}

export function giveLuxury(from, to, token) {
  const title = "اهداء";
  const item = findLuxury(token);
  if (!item) return fail(title, `اكتب رقم الحاجة من ${cmd("شنطتي")}`);
  if (!from.bag?.[item.id]) return fail(title, `معندكش ${item.name} في شنطتك.`);
  if (--from.bag[item.id] === 0) delete from.bag[item.id];
  to.bag ||= {};
  to.bag[item.id] = (to.bag[item.id] || 0) + 1;
  return result(title, [`${item.icon} *${item.name}*`]);
}

/* ───────────────────────── Betting ───────────────────────── */

const MIN_BET = 10;
const BET_COLORS = {
  red: { label: "🔴 *الأحمر*", words: ["احمر", "حمر", "red"] },
  blue: { label: "🔵 *الأزرق*", words: ["ازرق", "زرق", "blue"] }
};

/** Reads "100 احمر", "احمر 100" or "كله ازرق" into { amount, color }. */
function parseBet(args, gold) {
  let amount = null;
  let color = null;
  for (const raw of args) {
    const token = normalizeAr(String(raw).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d)));
    if (/^\d+$/.test(token)) amount = Number(token);
    else if (token === "كله" || token === "all") amount = gold;
    else for (const [key, c] of Object.entries(BET_COLORS)) if (c.words.includes(token)) color = key;
  }
  return { amount, color };
}

/** 50/50 coin-flip between red and blue: win = double your bet, lose = lose it. */
export function bet(k, args, rng = Math.random) {
  const title = "الرهان";
  const { amount, color } = parseBet(args, k.gold);

  if (!amount || !color) {
    return fail(title, "اكتب المبلغ واللون:", "🔴 " + cmd("رهان 100 احمر"), "🔵 " + cmd("رهان 100 ازرق"), "🔥 " + cmd("رهان كله احمر"));
  }
  if (amount < MIN_BET) return fail(title, `أقل رهان ${MIN_BET} فلوس`);
  if (amount > k.gold) return fail(title, "فلوسك مش كفاية.", `معاك: ${fmt(k.gold)}`);

  const outcome = rng() < 0.5 ? "red" : "blue";
  const picked = BET_COLORS[color];
  const landed = BET_COLORS[outcome];
  const head = [`اخترت ${picked.label}`, `وطلعت ${landed.label}`, ""];

  if (outcome === color) {
    k.gold += amount;
    return result(title, [...head, `🎉 مبروك! كسبت *${fmt(amount)}*`, `💰 رصيدك: *${fmt(k.gold)}*`]);
  }
  k.gold -= amount;
  return result(title, [...head, `💸 راحت منك *${fmt(amount)}*`, `💰 رصيدك: *${fmt(k.gold)}*`], false);
}

/* ───────────────────────── Views ───────────────────────── */

export function kingdomView(k, now = Date.now(), { gain = 0, fresh = false, own = true } = {}) {
  const s = getStats(k);
  const lines = ["", `*${kName(k)}*  ·  ليفل ${k.level}`, ""];
  lines.push(`الفلوس: ${fmt(k.gold)}`);
  lines.push(`الهجوم: ${fmt(s.atk)}  ·  الدفاع: ${fmt(s.def)}`);
  lines.push(`الجنود: ${fmt(s.soldiers)}  ·  القوة: ${fmt(s.power)}`);
  if (s.pets.length) lines.push(`الحيوانات: ${s.pets.join("، ")}`);
  lines.push(`الدخل: ${fmt(s.income)} في الساعة`);
  lines.push(`مرحلة الوحش: ${k.stage}`);
  lines.push(`الحروب: فوز ${k.wins}  ·  خسارة ${k.losses}`);
  if (k.shieldUntil > now) lines.push(`محمية لمدة ${fmtTime(k.shieldUntil - now)}`);
  const owned = LUXURY.filter(i => k.bag?.[i.id]).map(i => `${i.icon}×${k.bag[i.id]}`);
  if (owned.length) lines.push(`المقتنيات: ${owned.join("  ")}`);

  if (own) {
    lines.push("");
    if (gain > 0) lines.push(`اتجمّع لك +${fmt(gain)} فلوس`);
    lines.push(k.monsterReadyAt > now ? `الصيد بعد ${fmtTime(k.monsterReadyAt - now)}` : "الصيد: جاهز");
    lines.push(k.attackReadyAt > now ? `الحرب بعد ${fmtTime(k.attackReadyAt - now)}` : "الحرب: جاهزة");
  }
  if (fresh) {
    lines.push(
      "",
      "اتبنت مملكتك. ابدأ بـ:",
      `${cmd("متجر")}  اشتري جنود وأسلحة`,
      `${cmd("وحش")}  حارب وكسّب فلوس`,
      `${cmd("طور")}  طوّر قلعتك`,
      `${cmd("هجوم @عضو 1")}  غير على مملكة حد`
    );
  }
  return result("المملكة", lines);
}

export function leaderboardView(group) {
  const rows = Object.values(group)
    .map(k => ({ k, s: getStats(k) }))
    .sort((a, b) => b.s.power - a.s.power)
    .slice(0, 10);
  if (!rows.length) return fail("ترتيب الممالك", `مفيش ممالك لسه. ابدأ بـ ${cmd("مملكة")}`);
  return result("ترتيب الممالك", rows.map(({ k, s }, i) => `${i + 1}. ${kName(k)}  ·  ليفل ${k.level}  ·  قوة ${fmt(s.power)}`));
}
