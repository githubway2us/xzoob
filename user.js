const { io } = require("socket.io-client");

// ────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────
const CONFIG = {
  SERVER_URL: "https://os.pukmupee.com",
  ROOMS: ["1", "2", "b4c25cf5","b6e03a45","6c2f45d4"], // รายชื่อห้องที่จะให้สุ่มกระจายกันไป
  TOTAL_BOTS: 50,
  SPAWN_INTERVAL: 100,       // หน่วงเวลาเกิดต่อตัว (ms)
};

const activeSockets = [];

/**
 * ฟังก์ชันสร้างชื่อ UIN แบบสุ่มเลข 6 หลัก
 */
function getRandomUIN() {
  const num = Math.floor(100000 + Math.random() * 900000);
  return `UIN_${num}`;
}

/**
 * ฟังก์ชันสร้าง Bot และส่งเข้าห้องแบบสุ่มแยกกัน
 */
function spawnBot(id) {
  const uin = getRandomUIN();
  // สุ่มห้องแยกกันตัวต่อตัว
  const targetRoom = CONFIG.ROOMS[Math.floor(Math.random() * CONFIG.ROOMS.length)];

  const socket = io(CONFIG.SERVER_URL, {
    transports: ["websocket"],
    forceNew: true // สำคัญมาก: เพื่อให้แยก Session กันชัดเจน
  });

  socket.on("connect", () => {
    console.log(`🤖 [Bot ${id}] ${uin} -> Joined Room: ${targetRoom}`);
    
    // ยิงคำสั่งเข้าห้อง
    socket.emit("join_room", { 
      room: targetRoom, 
      user: uin 
    });
  });

  socket.on("disconnect", () => {
    console.log(`🔌 [${uin}] Offline`);
  });

  socket.on("connect_error", (err) => {
    console.log(`⚠️ Connection Error (${uin}): ${err.message}`);
  });

  return socket;
}

/**
 * เริ่มกระบวนการส่งบอทเข้าสู่ระบบ
 */
async function runSwarm() {
  console.log("========================================");
  console.log("🚀 STARTING UIN SWARM DEPLOYMENT");
  console.log(`📍 TARGET: ${CONFIG.SERVER_URL}`);
  console.log("========================================");

  for (let i = 1; i <= CONFIG.TOTAL_BOTS; i++) {
    const s = spawnBot(i);
    activeSockets.push(s);
    
    // ค่อยๆ ปล่อยบอทเข้าทีละนิดเพื่อความสมจริง
    await new Promise(resolve => setTimeout(resolve, CONFIG.SPAWN_INTERVAL));
  }

  console.log(`\n✅ Deployment Complete: 50 Bots active across rooms.`);
}

// รันระบบ
runSwarm();

// ดักจับ Error ป้องกันโปรแกรมดับ
process.on('uncaughtException', (err) => {
  console.error('Critical Error:', err.message);
});