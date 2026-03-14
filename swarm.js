const { io } = require("socket.io-client");
const axios = require("axios");
const Database = require("better-sqlite3");

// ────────────────────────────────────────────────
// CONFIG - GOD MODE
// ────────────────────────────────────────────────
const CONFIG = {
  SERVER_URL: "https://os.pukmupee.com",
  ROOM: "b4c25cf5",
  BOT_NAME: "PUCHAIN_QUANTUM_PRO",
  OLLAMA_API: "http://localhost:11434/api/generate",
  MODEL: "qwen2:1.5b", // เปลี่ยนเป็นชื่อที่โหลดมา

  INITIAL_POINTS: 100,
  COMMAND_COST: 5,
  GAME_REWARD_NORMAL: 20,
  GAME_REWARD_FIRST_TRY: 1000,
  GAME_RANGE: { min: 1, max: 50 },
  GAME_MAX_ATTEMPTS: 3,

  COOLDOWN_SECONDS: 300,
  QUEUE_INTERVAL_MS: 12000,          // เร็วขึ้นเป็น 12 วินาที
  PURGE_INTERVAL_MS: 60 * 60 * 1000,
  CACHE_TTL_SECONDS: 600,            // 10 นาที
  REQUEST_TIMEOUT_MS: 10000,
  OLLAMA_SYNTH_TIMEOUT: 25000,
  OLLAMA_FINAL_TIMEOUT: 40000,
  MAX_RETRY: 2,
  ADMIN_SECRET: "191",
};

// ────────────────────────────────────────────────
// DATABASE SETUP
// ────────────────────────────────────────────────
const db = new Database("quantum_brain.db", { verbose: console.log });
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("temp_store = MEMORY");
db.pragma("cache_size = 10000");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY,
    points INTEGER NOT NULL DEFAULT ${CONFIG.INITIAL_POINTS},
    last_active DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS knowledge_cache (
    query TEXT PRIMARY KEY,
    answer TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS games (
    username TEXT PRIMARY KEY,
    target_number INTEGER NOT NULL,
    attempts INTEGER DEFAULT 0,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS command_cooldowns (
    username TEXT PRIMARY KEY,
    last_used_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS insight_vault (
    query TEXT PRIMARY KEY,
    raw_ingested TEXT,
    synthesized_info TEXT,
    final_wisdom TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_insight_query ON insight_vault(query);
  CREATE INDEX IF NOT EXISTS idx_cache_query ON knowledge_cache(query);
`);

// ── Prepared Statements ───────────────────────────────────────
const stmt = {
  getUser: db.prepare("SELECT points FROM users WHERE username = ?"),
  createUser: db.prepare("INSERT OR IGNORE INTO users (username, points) VALUES (?, ?)"),
  updatePoints: db.prepare("UPDATE users SET points = points + ? WHERE username = ?"),
  updateLastActive: db.prepare("UPDATE users SET last_active = CURRENT_TIMESTAMP WHERE username = ?"),

  getCache: db.prepare("SELECT answer FROM knowledge_cache WHERE query = ?"),
  saveCache: db.prepare("INSERT OR REPLACE INTO knowledge_cache (query, answer) VALUES (?, ?)"),

  getGame: db.prepare("SELECT target_number, attempts FROM games WHERE username = ?"),
  createGame: db.prepare("INSERT OR REPLACE INTO games (username, target_number, attempts) VALUES (?, ?, 0)"),
  incrementAttempt: db.prepare("UPDATE games SET attempts = attempts + 1 WHERE username = ?"),
  deleteGame: db.prepare("DELETE FROM games WHERE username = ?"),

  getCooldown: db.prepare("SELECT last_used_at FROM command_cooldowns WHERE username = ?"),
  upsertCooldown: db.prepare("INSERT OR REPLACE INTO command_cooldowns (username, last_used_at) VALUES (?, CURRENT_TIMESTAMP)"),

  getInsight: db.prepare("SELECT * FROM insight_vault WHERE query = ?"),
  saveInsight: db.prepare("INSERT OR REPLACE INTO insight_vault (query, raw_ingested, synthesized_info, final_wisdom) VALUES (?, ?, ?, ?)"),
};

// ────────────────────────────────────────────────
// QUEUE & STATE
// ────────────────────────────────────────────────
let commandQueue = [];
let isProcessing = false;

// ────────────────────────────────────────────────
// SYNTHESIS CACHE (in-memory)
// ────────────────────────────────────────────────
const synthCache = new Map();

function getSynthCache(query) {
  const entry = synthCache.get(query);
  if (entry && Date.now() - entry.timestamp < CONFIG.CACHE_TTL_SECONDS * 1000) {
    return entry.synthesis;
  }
  return null;
}

function setSynthCache(query, synthesis) {
  synthCache.set(query, { synthesis, timestamp: Date.now() });
}

// ────────────────────────────────────────────────
// HELPERS
// ────────────────────────────────────────────────
function getRandomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function safeSendChat(socket, message) {
  if (socket.connected) {
    socket.emit("chat", {
      room: CONFIG.ROOM,
      user: CONFIG.BOT_NAME,
      msg: message,
    });
  } else {
    console.warn("Socket not connected, cannot send:", message);
  }
}

async function sendProgress(socket, username, text, percent) {
  const bar = "▓".repeat(Math.floor(percent / 10)) + "░".repeat(10 - Math.floor(percent / 10));
  safeSendChat(socket, `⏳ [@${username}] [${bar}] ${percent}% | ${text}`);
  await new Promise(r => setTimeout(r, 500));
}

function getCooldownRemaining(username) {
  const row = stmt.getCooldown.get(username);
  if (!row) return 0;
  const elapsed = (Date.now() - new Date(row.last_used_at).getTime()) / 1000;
  return Math.max(0, CONFIG.COOLDOWN_SECONDS - Math.floor(elapsed));
}

function isOnCooldown(username) {
  return getCooldownRemaining(username) > 0;
}

function enqueueCommand(username, message) {
  const position = commandQueue.length + 1;
  commandQueue.push({ username, message, enteredAt: Date.now() });

  const waitSecApprox = (position - 1) * (CONFIG.QUEUE_INTERVAL_MS / 1000);
  const waitText = waitSecApprox >= 60
    ? `≈ ${Math.ceil(waitSecApprox / 60)} นาที`
    : `≈ ${waitSecApprox.toFixed(0)} วินาที`;

  safeSendChat(socket,
    `[@${username}] เข้าคิวสำเร็จ!\n` +
    `ตำแหน่ง: **${position} / ${commandQueue.length}**\n` +
    `โดยประมาณจะถึงภายใน ${waitText}`
  );

  processQueue();
}

async function processQueue() {
  if (isProcessing || commandQueue.length === 0) return;
  isProcessing = true;

  while (commandQueue.length > 0) {
    const task = commandQueue.shift();

    safeSendChat(socket, `[@${task.username}] ถึงคิวคุณแล้ว — กำลังวิเคราะห์...`);

    const answer = await quickAnalyze(socket, task.username, task.message);

    safeSendChat(socket,
      `[@${task.username}] ${answer}\n` +
      `───────────────\n` +
      `คะแนนเหลือ: **${getUserPoints(task.username)}** แต้ม`
    );

    await new Promise(r => setTimeout(r, CONFIG.QUEUE_INTERVAL_MS));
  }

  isProcessing = false;
}

function getQueueStatus() {
  if (commandQueue.length === 0) return "ไม่มีคิวรออยู่ตอนนี้";

  let text = "📋 สถานะคิวปัจจุบัน:\n";
  commandQueue.forEach((q, i) => {
    const wait = i * (CONFIG.QUEUE_INTERVAL_MS / 1000);
    text += `คิว ${i+1}: @${q.username} (รอ ≈ ${wait} วินาที)\n`;
  });
  return text.trim();
}

function cancelQueue(username) {
  const index = commandQueue.findIndex(q => q.username === username);
  if (index === -1) {
    return { success: false, message: "คุณไม่มีคำสั่งอยู่ในคิวตอนนี้" };
  }

  commandQueue.splice(index, 1);
  return {
    success: true,
    message: `ยกเลิกคำสั่งเรียบร้อย\nคิวที่เหลือ: ${commandQueue.length} รายการ`
  };
}

// ────────────────────────────────────────────────
// GAME LOGIC
// ────────────────────────────────────────────────
function handleGuessGame(socket, username, guessStr) {
  const guess = parseInt(guessStr, 10);
  if (isNaN(guess) || guess < CONFIG.GAME_RANGE.min || guess > CONFIG.GAME_RANGE.max) {
    return safeSendChat(socket, `[@${username}] กรุณาใส่เลข ${CONFIG.GAME_RANGE.min}-${CONFIG.GAME_RANGE.max}`);
  }

  let game = stmt.getGame.get(username);
  if (!game) {
    const target = getRandomInt(CONFIG.GAME_RANGE.min, CONFIG.GAME_RANGE.max);
    stmt.createGame.run(username, target);
    game = { target_number: target, attempts: 0 };
  }

  const attempts = game.attempts + 1;
  stmt.incrementAttempt.run(username);

  let reply = "";
  if (guess === game.target_number) {
    const reward = attempts === 1 ? CONFIG.GAME_REWARD_FIRST_TRY : CONFIG.GAME_REWARD_NORMAL;
    stmt.updatePoints.run(reward, username);
    stmt.deleteGame.run(username);
    reply = `🎉 **ถูกต้อง!** เลขคือ ${game.target_number} (ใช้ ${attempts} ครั้ง) +${reward} แต้ม`;
  } else if (attempts >= CONFIG.GAME_MAX_ATTEMPTS) {
    stmt.deleteGame.run(username);
    reply = `☠️ หมดโอกาส! เลขคือ **${game.target_number}**`;
  } else {
    const hint = guess < game.target_number ? "มากกว่านี้" : "น้อยกว่านี้";
    reply = `${guess} → ${hint} (เหลือ ${CONFIG.GAME_MAX_ATTEMPTS - attempts} ครั้ง)`;
  }

  safeSendChat(socket, `[@${username}] ${reply}\nคะแนน: ${getUserPoints(username)}`);
}

// ────────────────────────────────────────────────
// UTILITY
// ────────────────────────────────────────────────
function ensureUserExists(username) {
  stmt.createUser.run(username, CONFIG.INITIAL_POINTS);
  stmt.updateLastActive.run(username);
}

function getUserPoints(username) {
  const row = stmt.getUser.get(username);
  return row?.points ?? CONFIG.INITIAL_POINTS;
}

const deductPointsTx = db.transaction((username, cost) => {
  const user = stmt.getUser.get(username);
  if (!user) return { success: false, reason: "NOT_FOUND" };
  if (user.points < cost) return { success: false, reason: "INSUFFICIENT", current: user.points };

  const result = stmt.updatePoints.run(-cost, username);
  if (result.changes === 0) return { success: false, reason: "UPDATE_FAILED" };

  return { success: true, current: user.points - cost };
});

function tryDeductPoints(username) {
  try {
    return deductPointsTx(username, CONFIG.COMMAND_COST);
  } catch (err) {
    console.error(`Deduct TX error @${username}:`, err);
    return { success: false, current: 0, error: true };
  }
}

async function getWikiKnowledge(query) {
  try {
    const url = `https://th.wikipedia.org/w/api.php?action=query&prop=extracts&exintro&explaintext&format=json&titles=${encodeURIComponent(query)}`;
    const res = await axios.get(url, { timeout: 8000 });
    const pages = res.data.query.pages;
    const page = Object.values(pages)[0];
    return page?.extract || "";
  } catch {
    return "";
  }
}

// ────────────────────────────────────────────────
// CORE ANALYZER - GOD MODE V2 (HYPER-DRIVE)
// ────────────────────────────────────────────────
// ────────────────────────────────────────────────
// CORE ANALYZER - GOD MODE V2.2 (HYPER-DRIVE)
// ────────────────────────────────────────────────
async function quickAnalyze(socket, username, query) {
  const startTime = Date.now();
  const logPrefix = `[GOD-MODE] @${username}:`;
  const cleanQuery = query.trim().toLowerCase();

  // ── [PHASE 0] NEURAL GATE (FAST TRACK) ──
  const greetings = ["สวัสดี", "หวัดดี", "hi", "hello", "halo", "ทักทาย"];
  const mathRegex = /^[0-9+\-*/().\s^]+$/;
  // เพิ่มดักจับการสุ่มเลขแบบโปรแกรมมิ่ง (เร็วกว่า AI)
  const randomRegex = /^(สุ่มเลข|ขอเลข|random|เลขสุ่ม)$/;

  try {
    if (greetings.some(g => cleanQuery.includes(g))) {
      await sendProgress(socket, username, "👋 ทักทายกลับ...", 100);
      return `• 📜 บทสรุป: สวัสดีครับคุณ ${username}! ผม Oracle v4.2 พร้อมรับใช้ครับ`;
    }

    if (randomRegex.test(cleanQuery)) {
      const ranNum = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
      await sendProgress(socket, username, "🎲 กำลังทอยเต๋าดิจิทัล...", 100);
      return `• 📜 บทสรุป: สุ่มหมายเลขเสร็จสิ้น\n• 🎯 เลขที่ออก: ${ranNum}`;
    }

    if (mathRegex.test(cleanQuery) && /[0-9]/.test(cleanQuery)) {
      try {
        const result = eval(cleanQuery); 
        await sendProgress(socket, username, "⚡ Fast Track Activated!", 100);
        return `• 📜 บทสรุป: ${query} = ${result}`;
      } catch (e) { }
    }

// ── [PHASE 1] UNIVERSAL DATA ACQUISITION ──
await sendProgress(socket, username, "🌀 เปิดประตูมิติข้อมูลจักรวาล...", 15);

// 1. Keyword ระดับครอบคลุมโลก (เศรษฐกิจ, สงคราม, ดารา, ดวง, การแพทย์, เกม)
const needsExternalData = /หวย|ข่าว|btc|ดวง|โชค|ชะตา|อากาศ|แผ่นดินไหว|หมอ|แพทย์|ยา|สงคราม|รบ|ดารา|บันเทิง|เกม|game|เศรษฐกิจ|หุ้น|gold|ทอง/.test(cleanQuery);

let rawSummary = "General Reasoning Mode (Internal Knowledge)";

if (needsExternalData) {
    await sendProgress(socket, username, "🛰️ กำลังกวาดสัญญาณดาวเทียมและฐานข้อมูล...", 25);
    const requestConfig = { timeout: 8000 }; // เพิ่มเวลาดึงข้อมูลเป็น 8 วินาที

    const fetchData = async () => {
        const results = await Promise.allSettled([
            axios.get("https://lotto.api.rayriffy.com/latest", requestConfig), // หวย
            axios.get("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT", requestConfig), // BTC
            axios.get("https://thai-gold-api.herokuapp.com/latest", requestConfig).catch(() => null), // ทอง
            // แหล่งข้อมูลข่าว (Feed สำคัญ)
            axios.get("https://news.google.com/rss/search?q=" + encodeURIComponent(query) + "&hl=th&gl=TH&ceid=TH:th", requestConfig), 
            getWikiKnowledge(query) // ข้อมูลแพทย์/จักรวาล/ความรู้ทั่วไป
        ]);

        return {
            lotto: results[0].status === "fulfilled" ? "Available" : "N/A",
            btc: results[1].status === "fulfilled" ? results[1].value?.data?.price : "N/A",
            gold: results[2].status === "fulfilled" ? "Update Ready" : "N/A",
            news: results[3].status === "fulfilled" ? results[3].value.data.slice(0, 500) : "No Recent News", // ข่าวสด สงคราม ดารา เศรษฐกิจ
            wiki: results[4].status === "fulfilled" ? results[4].value.slice(0, 400) : "N/A"
        };
    };

    const data = await fetchData();

    // 2. การสร้าง "บริบทเฉพาะทาง" (Context Enhancement) 
    // เพื่อให้เอเจ้นบอก AI ว่าต้องเน้นเรื่องไหนเป็นพิเศษ
    let fieldExpertise = "";
    if (/สงคราม|รบ/.test(cleanQuery)) fieldExpertise = "[ผู้เชี่ยวชาญด้านภูมิรัฐศาสตร์และการทหาร]";
    if (/ดารา|บันเทิง/.test(cleanQuery)) fieldExpertise = "[สายสืบโซเชียลและวงการบันเทิง]";
    if (/แพทย์|หมอ|ยา/.test(cleanQuery)) fieldExpertise = "[ที่ปรึกษาด้านสุขภาพ (Disclaimer: ไม่ใช่คำวินิจฉัยจริง)]";
    if (/ดวง|โชค/.test(cleanQuery)) fieldExpertise = "[โหราจารย์ผู้หยั่งรู้ฟ้าดิน]";
    if (/แผ่นดินไหว|อากาศ/.test(cleanQuery)) fieldExpertise = "[ศูนย์เฝ้าระวังภัยพิบัติแห่งชาติ]";
    if (/เกม|game/.test(cleanQuery)) fieldExpertise = "[เซียนเกมและวงการ Esports]";

    rawSummary = `ExpertNode: ${fieldExpertise} | News: ${data.news} | Knowledge: ${data.wiki} | Financial: BTC ${data.btc}, Gold ${data.gold} | Lotto: ${data.lotto}`;
}
// กรองเอาเฉพาะภาษาไทยและตัวเลขในส่วนที่จะส่งให้ AI เพื่อลดโอกาส English Leak
function cleanThaiOnly(text) {
    return text.replace(/[^\u0E00-\u0E7F0-9\s,.!?-]/g, '').slice(0, 1000);
}
    // ── [PHASE 2] SYNTHESIS (สกัดแก่นเฉพาะที่จำเป็น) ──
    let synthesis = getSynthCache(query);
    if (!synthesis) {
      await sendProgress(socket, username, "🧪 สกัดแก่นความรู้...", 45);
      // ถ้าไม่จำเป็นต้องใช้ข้อมูลภายนอก ก็ให้ synthesis เป็นคำถามโดยตรง
      synthesis = needsExternalData ? await retryRequest(async () => {
        const res = await axios.post(CONFIG.OLLAMA_API, {
          model: CONFIG.MODEL,
          prompt: `<|system|>สรุปข้อมูลนี้เป็นภาษาไทยสั้นๆ 1 ประโยค<|user|>Data: ${rawSummary}<|assistant|>`,
          stream: false,
          options: { temperature: 0.1, num_predict: 80 }
        });
        return res.data.response.trim();
      }, 1) : "ข้อมูลทั่วไปจากคลังสมอง";
      
      setSynthCache(query, synthesis);
    }

    // ── [PHASE 3] ORACLE FINAL (ตอบอิสระ ภาษาไทย 100%) ──
    await sendProgress(socket, username, "🔮 เบิกเนตรพยากรณ์...", 75);

const oraclePrompt = `<|system|>คุณคือ "Oracle v4.2" ระบบวิเคราะห์ข้อมูลระดับจักรวาล
**กฎเหล็กเด็ดขาด:**
1. ตอบเป็น "ภาษาไทย" เท่านั้น (NO ENGLISH)
2. หากข้อมูล (CONTEXT) เป็นภาษาอังกฤษ ให้แปลและสรุปเป็นไทยก่อนตอบ
3. ห้ามพูดว่า "Certainly", "News:", หรือ "Based on..." ให้เริ่มวิเคราะห์ทันที
4. หากถามราคาทอง/หุ้น ให้ฟันธงจากข้อมูลที่มี

### ข้อมูลสนับสนุน (ภาษาไทย):
${rawSummary}

### คำถาม:
${query}

<|assistant|>คำตอบที่เจาะลึกสำหรับคุณคือ:`;

    const finalRes = await axios.post(CONFIG.OLLAMA_API, {
      model: CONFIG.MODEL,
      prompt: oraclePrompt,
      stream: false,
      options: { 
        temperature: 0.7, 
        num_predict: 500,
        repeat_penalty: 1.2,
        stop: ["<|im_end|>", "User:", "English:", "Certainly"] 
      }
    }, { timeout: 70000 });

    const finalAnswer = "• 📜 บทสรุป: " + finalRes.data.response.trim();

    // ── [PHASE 4] PERSISTENCE ──
    stmt.saveInsight.run(query, rawSummary, synthesis, finalAnswer);

    await sendProgress(socket, username, "✨ การวิเคราะห์เสร็จสิ้น", 100);
    return finalAnswer;

  } catch (err) {
    // ── [REFUND LOGIC] คืนแต้มเมื่อระบบพลาด ──
    try {
        db.prepare("UPDATE users SET points = points + ? WHERE username = ?")
          .run(CONFIG.COMMAND_COST, username);
    } catch (dbErr) { console.error("Refund failed:", dbErr.message); }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.error(`${logPrefix} Critical Failure (${duration}s) ->`, err.message);
    
    return `⚠️ **System Breach:** ${err.message.includes('timeout') ? "การประมวลผลล่วงเวลา (Ollama Loop)" : "วงจรขัดข้อง"}\n> รหัส: ERR-Q-${Date.now().toString().slice(-4)} | คืนคะแนนให้แล้วครับ`;
  }
}

// Utility: Re-usable Retry Logic
async function retryRequest(fn, retries) {
  for (let i = 0; i < retries; i++) {
    try { return await fn(); }
    catch (e) { if (i === retries - 1) throw e; await new Promise(r => setTimeout(r, 2000)); }
  }
}

// Utility: Re-usable Retry Logic
async function retryRequest(fn, retries) {
  for (let i = 0; i < retries; i++) {
    try { return await fn(); }
    catch (e) { if (i === retries - 1) throw e; await new Promise(r => setTimeout(r, 1500)); }
  }
}
// ────────────────────────────────────────────────
// SOCKET CONNECTION - ULTRA STABLE VERSION
// ────────────────────────────────────────────────
const socket = io(CONFIG.SERVER_URL, {
  // บังคับใช้ websocket เป็นหลัก เพื่อลดภาระการทำ handshake ซ้ำซ้อน
  transports: ["websocket"], 
  rejectUnauthorized: false,
  
  // ตั้งค่าให้พยายามเชื่อมต่อใหม่ "ตลอดกาล"
  reconnection: true,
  reconnectionAttempts: Infinity, // สำคัญมาก: ห้ามหยุดพยายามต่อใหม่
  reconnectionDelay: 2000,        // เริ่มต้นรอ 2 วินาที
  reconnectionDelayMax: 10000,    // รอสูงสุดไม่เกิน 10 วินาทีต่อครั้ง
  
  // เพิ่มค่า Timeout ให้สูงขึ้น เพื่อรองรับช่วงที่ CPU T320 รัน AI หนักๆ
  timeout: 30000,                 // เพิ่มเป็น 30 วินาที (กันบอทโดนเตะตอนประมวลผล)
  pingTimeout: 60000,             // ให้เวลารอสัญญาณตอบรับนานขึ้น
  pingInterval: 25000,            // ส่งสัญญาณเช็คสถานะทุก 25 วินาที
});

// ── [EVENT HANDLING] ระบบกู้ชีพ ──

socket.on("connect", () => {
  console.log(`✅ เชื่อมต่อสำเร็จ → ID: ${socket.id}`);
  // ส่งสัญญาณเข้าห้อง
  socket.emit("join_room", { room: CONFIG.ROOM, user: CONFIG.BOT_NAME });
  
  // แจ้งสถานะในแชท (เลือกส่งเฉพาะตอนต่อครั้งแรกเพื่อไม่ให้สแปม)
  if (!socket.recovered) {
     safeSendChat(socket, "🌌 **PUCHAIN QUANTUM PRO v4.2** กลับมาออนไลน์แล้ว! (ระบบกู้คืนอัตโนมัติ)");
  }
});

socket.on("disconnect", (reason) => {
  console.log(`❌ หลุดการเชื่อมต่อ! สาเหตุ: ${reason}`);
  // ถ้าเซิร์ฟเวอร์สั่งตัด ให้พยายามต่อใหม่ด้วยตัวเองทันที
  if (reason === "io server disconnect" || reason === "transport close") {
    socket.connect();
  }
});

socket.on("reconnect_attempt", (attempt) => {
  console.log(`🔄 กำลังกู้คืนการเชื่อมต่อ... (ครั้งที่ ${attempt})`);
});

socket.on("reconnect", (attempt) => {
  console.log(`✨ เชื่อมต่อใหม่สำเร็จหลังพยายาม ${attempt} ครั้ง`);
  // สำคัญ: เมื่อต่อใหม่สำเร็จ ต้องรีบเข้าห้องทันที
  socket.emit("join_room", { room: CONFIG.ROOM, user: CONFIG.BOT_NAME });
});

socket.on("connect_error", (err) => {
  console.error("⚠️ Socket error:", err.message);
  // พยายามต่อใหม่ทุกๆ 5 วินาทีเมื่อเกิด error
  setTimeout(() => {
    socket.connect();
  }, 5000);
});


socket.on("chat", async (packet) => {
  if (!packet?.msg?.startsWith("!") || packet.user === CONFIG.BOT_NAME) return;

  const username = packet.user;
  const message = packet.msg.slice(1).trim();

  ensureUserExists(username);

  // ── คำสั่งพิเศษ ──
  if (/^(แต้ม|คะแนน)$/i.test(message)) {
    return safeSendChat(socket, `[@${username}] คะแนน: **${getUserPoints(username)}** แต้ม`);
  }

  if (["help", "ช่วยด้วย", "?"].includes(message.toLowerCase())) {
    const helpText = `
[@${username}] 🌌 **PUCHAIN QUANTUM PRO v4.2 - GOD MODE**

คำสั่งหลัก:
!แต้ม / !คะแนน     → ดูแต้ม
!ทาย [เลข] / !เดา [เลข] → เกมทายเลข 1-50
!status            → ดูสถานะ bot + model + คิว
!help / !?         → คู่มือนี้
!คิว / !queue      → ดูคิว
!ยกเลิก / !cancel  → ยกเลิกคำสั่งในคิว

คำสั่งวิเคราะห์: !อะไรก็ได้ (หัก 5 แต้ม, cooldown 5 นาที)

ปัญหา → แจ้ง @pukcoin ได้เลย!
    `.trim();
    return safeSendChat(socket, helpText);
  }

  if (["queue", "คิว"].includes(message.toLowerCase())) {
    return safeSendChat(socket, `[@${username}] ${getQueueStatus()}`);
  }

  if (["cancel", "ยกเลิก", "ออกคิว"].includes(message.toLowerCase())) {
    const result = cancelQueue(username);
    return safeSendChat(socket, `[@${username}] ${result.message}`);
  }

  if (message.toLowerCase() === "status") {
    const modelInfo = "tinyllama (เร็วสุดบน CPU)";
    const queueLen = commandQueue.length;
    const memUsage = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
    return safeSendChat(socket, `[@${username}] Status เทพ:\nModel: ${modelInfo}\nคิว: ${queueLen}\nRAM bot: ${memUsage} MB\nพร้อมรบเต็มที่! ⚡`);
  }

  if (message.toLowerCase().startsWith("clearcache") || message.toLowerCase().startsWith("ล้างแคช")) {
    const parts = message.split(/\s+/);
    const token = parts[1];
    if (token === CONFIG.ADMIN_SECRET) {
      try {
        const r = db.prepare("DELETE FROM knowledge_cache").run();
        return safeSendChat(socket, `🗑️ ล้างแคชสำเร็จ (${r.changes} รายการ)`);
      } catch (e) {
        return safeSendChat(socket, `⚠️ ล้างแคชล้มเหลว: ${e.message}`);
      }
    }
    return safeSendChat(socket, `🚫 รหัสลับไม่ถูกต้อง`);
  }

  if (message.startsWith("ทาย ") || message.startsWith("เดา ")) {
    const guess = message.split(/\s+/)[1];
    return handleGuessGame(socket, username, guess);
  }

  // ── คำสั่งวิเคราะห์ทั่วไป ──
  if (isOnCooldown(username)) {
    const sec = getCooldownRemaining(username);
    const unit = sec >= 60 ? `${Math.ceil(sec/60)} นาที` : `${sec} วินาที`;
    return safeSendChat(socket, `[@${username}] รออีก ${unit} (Cooldown 5 นาที)`);
  }

  const deduct = tryDeductPoints(username);
  if (!deduct.success) {
    return safeSendChat(socket, `[@${username}] แต้มไม่พอ ต้องการ ${CONFIG.COMMAND_COST} (มี ${deduct.current})`);
  }

  stmt.upsertCooldown.run(username);
  enqueueCommand(username, message);
});

// Maintenance
setInterval(() => {
  try {
    const r = db.prepare(
      `DELETE FROM knowledge_cache WHERE created_at < datetime('now', '-${CONFIG.CACHE_TTL_SECONDS} seconds')`
    ).run();

    if (r.changes > 0) {
      console.log(`♻️ Purged ${r.changes} expired cache entries`);
    }
  } catch (err) {
    console.error("Maintenance purge error:", err);
  }
}, CONFIG.PURGE_INTERVAL_MS);

console.log("PUCHAIN QUANTUM PRO v4.2 - GOD MODE ACTIVATED");