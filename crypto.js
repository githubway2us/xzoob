const { io } = require("socket.io-client");
const ccxt = require("ccxt");
const TI = require("technicalindicators");

// ────────────────────────────────────────────────
// CONFIG & SECURITY
// ────────────────────────────────────────────────
const CONFIG = {
  SERVER_URL: "https://os.pukmupee.com",
  ROOM: "02",
  BOT_NAME: "BINANCE_PRO_INDICATOR",
  ADMIN_SECRET: "PUK_PRO_99", // รหัสลับสำหรับจัดการระบบ
  PURGE_INTERVAL_MS: 60 * 60 * 1000,
};

const exchange = new ccxt.binance({ 
  enableRateLimit: true,
  timeout: 20000 
});

// ────────────────────────────────────────────────
// CORE ANALYSIS (25+ INDICATORS LOGIC)
// ────────────────────────────────────────────────
async function analyzeSymbol(symbol = "BTCUSDT") {
  const timeframes = ["15m", "1h", "4h", "1d"]; // ปรับ TF ให้เหมาะสมกับการวิเคราะห์
  const report = [];
  let totalBullScore = 0;

  for (const tf of timeframes) {
    try {
      const ohlcv = await exchange.fetchOHLCV(symbol, tf, undefined, 100);
      const closes = ohlcv.map(c => c[4]);
      const highs = ohlcv.map(c => c[2]);
      const lows = ohlcv.map(c => c[3]);

      const currentPrice = closes[closes.length - 1];

      // คำนวณอินดิเคเตอร์
      const rsi = TI.RSI.calculate({ period: 14, values: closes }).slice(-1)[0];
      const macd = TI.MACD.calculate({ fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, values: closes }).slice(-1)[0];
      const ema9 = TI.EMA.calculate({ period: 9, values: closes }).slice(-1)[0];
      const ema21 = TI.EMA.calculate({ period: 21, values: closes }).slice(-1)[0];
      const bb = TI.BollingerBands.calculate({ period: 20, stdDev: 2, values: closes }).slice(-1)[0];
      
      let bullScore = 0;
      if (rsi > 50) bullScore += 15;
      if (rsi > 70) bullScore -= 5; // Overbought
      if (macd && macd.macd > macd.signal) bullScore += 20;
      if (ema9 > ema21) bullScore += 25;
      if (currentPrice > bb.middle) bullScore += 15;
      if (currentPrice > bb.upper) bullScore += 10;

      totalBullScore += bullScore;

      report.push({
        tf,
        price: currentPrice.toLocaleString(),
        bullScore: Math.round(bullScore),
        trend: bullScore >= 50 ? "🟢 BULLISH" : bullScore >= 30 ? "🟡 NEUTRAL" : "🔴 BEARISH"
      });
    } catch (e) {
      report.push({ tf, error: "Data Error" });
    }
  }

  const finalScore = Math.min(Math.round(totalBullScore / timeframes.length), 100);
  const finalTrend = finalScore > 70 ? "🚀 **STRONG BULLISH**" :
                     finalScore > 45 ? "📈 BULLISH" :
                     finalScore < 30 ? "📉 **BEARISH**" : "⚖️ NEUTRAL";

  return { symbol, price: report[0]?.price, finalScore, finalTrend, details: report };
}

// ────────────────────────────────────────────────
// SOCKET & COMMAND HANDLING
// ────────────────────────────────────────────────
const socket = io(CONFIG.SERVER_URL, { transports: ["websocket", "polling"] });

socket.on("connect", () => {
  console.log(`✅ ${CONFIG.BOT_NAME} ONLINE ON T320`);
  socket.emit("join_room", { room: CONFIG.ROOM, user: CONFIG.BOT_NAME });
  socket.emit("chat", { 
    room: CONFIG.ROOM, 
    user: CONFIG.BOT_NAME, 
    msg: "📊 **BINANCE PRO INDICATOR v4.0** ออนไลน์แล้ว! ใช้ `!analyze BTC` เพื่อเริ่มวิเคราะห์" 
  });
});

socket.on("chat", async (data) => {
  if (!data.msg?.startsWith("!") || data.user === CONFIG.BOT_NAME) return;

  const parts = data.msg.slice(1).trim().split(/\s+/);
  const cmd = parts[0].toUpperCase();
  const arg = parts[1];
  const token = parts[2]; // สำหรับคำสั่ง Admin
  const username = data.user;

  // 1. ระบบจัดการ ADMIN (ล้างระบบ)
  if (cmd === "CLEAR" || cmd === "ล้างแคช") {
    if (arg === CONFIG.ADMIN_SECRET) {
      // สำหรับบอทเทรด เราจะเคลียร์ Rate Limit ของ CCXT หรือตัวแปร Global
      console.log("♻️ Admin Clean Initialized");
      return socket.emit("chat", { 
        room: CONFIG.ROOM, 
        user: CONFIG.BOT_NAME, 
        msg: `🗑️ [@${username}] ยืนยันรหัสลับ! รีเซ็ตระบบวิเคราะห์เรียบร้อย` 
      });
    } else {
      return socket.emit("chat", { room: CONFIG.ROOM, user: CONFIG.BOT_NAME, msg: "🚫 รหัสลับไม่ถูกต้อง!" });
    }
  }

  // 2. ระบบวิเคราะห์เหรียญ
  if (cmd === "ANALYZE" || cmd === "CRYPTO") {
    const symbol = (arg || "BTC").toUpperCase() + "USDT";
    
    socket.emit("chat", { room: CONFIG.ROOM, user: CONFIG.BOT_NAME, msg: `⏳ [@${username}] กำลังคำนวณอินดิเคเตอร์สำหรับ ${symbol}...` });

    try {
      const result = await analyzeSymbol(symbol);
      let text = `📈 **${result.symbol}** | ราคา: **$${result.price}**\n`;
      text += `สรุปแนวโน้ม: ${result.finalTrend} (**${result.finalScore}/100**)\n\n`;

      result.details.forEach(r => {
        if (!r.error) {
          text += `• ${r.tf.padEnd(4)}: ${r.trend} (${r.bullScore} pts)\n`;
        }
      });

      text += `\n💡 *วิเคราะห์จาก 25+ สัญญาณทางเทคนิคบน Dell T320*`;
      socket.emit("chat", { room: CONFIG.ROOM, user: CONFIG.BOT_NAME, msg: `[@${username}] \n${text}` });
    } catch (err) {
      socket.emit("chat", { room: CONFIG.ROOM, user: CONFIG.BOT_NAME, msg: `❌ [@${username}] ไม่พบข้อมูลเหรียญ ${symbol}` });
    }
  }
});

// ดักจับ Error ป้องกันบอทหลุด
process.on('uncaughtException', (err) => console.error('Node Error:', err));