import requests
import socketio
import time
import threading
import random
from collections import deque

# ── 0. CONFIG ────────────────────────────────────────────────────────
OLLAMA_URL = "http://localhost:11434/api/chat"
MODEL_NAME = "llama3.2:1b"  # ตัวที่เบาที่สุด (1 Billion Parameters)
UIN = "Llama_Tiny_AI"
FIXED_ROOM = "4795650"
COOLDOWN_SECONDS = 60 # ลดคูลดาวน์ลงเพราะโมเดลเบา ประมวลผลไว
MAX_HISTORY = 3

user_memories = {}
user_cooldowns = {}
is_thinking = False

# ฐานข้อมูลเซียมซี (ย่อเพื่อให้เบาต่อการส่ง Prompt)
siamsee_data = [
    "ใบที่ ๑: งานสำเร็จ ลาภชัด รักรื่น",
    "ใบที่ ๒: ใจเย็น ระวังปากเสียง หมั่นทำบุญ",
    "ใบที่ ๓: ของหายได้คืน มีข่าวดี การเงินดี",
    "ใบที่ ๔: ระวังคนคอยปองร้าย ใช้สติแก้ปัญหา",
    "ใบที่ ๕: บุญเก่าส่งผล ได้งานใหม่ เจอเนื้อคู่",
    # ... สามารถเติมให้ครบ 28 ใบตามที่เคยให้ไว้ได้เลยครับ
]

# ── 1. FUNCTION ──────────────────────────────────────────────────────
def get_context(user_id):
    if user_id not in user_memories:
        user_memories[user_id] = deque(maxlen=MAX_HISTORY)
    return user_memories[user_id]

def ask_ollama(user_id, question):
    history = get_context(user_id)
    
    # ระบบสุ่มดวงถ้าเจอคำสำคัญ
    is_fortune = any(w in question for w in ["ดวง", "เซียมซี", "โชค"])
    fortune_note = f"\n(คำทำนาย: {random.choice(siamsee_data)})" if is_fortune else ""

    # สร้าง Prompt ที่สั้นที่สุดเพื่อประหยัด CPU
    messages = [{"role": "system", "content": f"คุณคือ AI ไทย ถามคำถามสั้นๆ {fortune_note}"}]
    for m in history: messages.append(m)
    messages.append({"role": "user", "content": question})

    try:
        res = requests.post(OLLAMA_URL, json={
            "model": MODEL_NAME,
            "messages": messages,
            "stream": False,
            "options": {"temperature": 0.5, "num_predict": 100} # จำกัดความยาวคำตอบให้สั้น
        }, timeout=30)
        
        if res.status_code == 200:
            ans = res.json()['message']['content'].strip()
            history.append({"role": "user", "content": question})
            history.append({"role": "assistant", "content": ans})
            return ans
    except:
        return "T320 ติดขัดเล็กน้อย รบกวนลองใหม่ครับ"

# ── 2. SOCKET.IO ─────────────────────────────────────────────────────
sio = socketio.Client(ssl_verify=False)

@sio.on('chat')
def on_message(data):
    global is_thinking
    user, msg = data.get('user', ''), str(data.get('msg', '')).strip()

    if not msg or user == UIN or not msg.lower().startswith("ai"): return

    if is_thinking: return

    now = time.time()
    if user in user_cooldowns and (now - user_cooldowns[user] < COOLDOWN_SECONDS):
        return # ข้ามไปเลยถ้ายังติดคูลดาวน์ (เพื่อความเบา)

    is_thinking = True
    user_cooldowns[user] = now
    
    def run():
        global is_thinking
        ans = ask_ollama(user, msg[2:].strip())
        sio.emit('chat', {'room': FIXED_ROOM, 'user': UIN, 'msg': f"@{user} {ans}"})
        is_thinking = False
    
    threading.Thread(target=run, daemon=True).start()

@sio.on('connect')
def on_connect():
    sio.emit('join_room', {'room': FIXED_ROOM, 'user': UIN})
    print("🚀 Tiny Llama Online (T320)")

if __name__ == "__main__":
    try:
        sio.connect("https://os.pukmupee.com", transports=['websocket'])
        sio.wait()
    except:
        pass