import eventlet
eventlet.monkey_patch()
import random  # เพิ่มบรรทัดนี้ด้านบนสุด (ใกล้ ๆ import อื่นๆ)
from flask import Flask, render_template, request
from flask_socketio import SocketIO, emit, join_room
import uuid
import sqlite3
import os
import sqlite3

# --- DATABASE SETUP FUNCTION ---
def init_db():
    # ตรวจสอบว่าไฟล์ db มีอยู่หรือยัง
    db_exists = os.path.exists('chat_system.db')
    
    conn = sqlite3.connect('chat_system.db')
    c = conn.cursor()
    
    # สร้างตารางถ้ายังไม่มี
    c.execute('''CREATE TABLE IF NOT EXISTS rooms 
                 (id TEXT PRIMARY KEY, name TEXT, category TEXT)''')
    
    c.execute('''CREATE TABLE IF NOT EXISTS messages 
                 (id INTEGER PRIMARY KEY AUTOINCREMENT, 
                  room_id TEXT, user TEXT, msg TEXT, 
                  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)''')
    # เพิ่มตารางเก็บคะแนน (ถ้ายังไม่มี)
    c.execute('''CREATE TABLE IF NOT EXISTS user_scores 
                 (username TEXT PRIMARY KEY, score INTEGER DEFAULT 0)''')
    # ตรวจสอบว่ามีห้องอยู่หรือยัง (ถ้ายังไม่มีค่อย Insert ห้องเริ่มต้น)
    c.execute("SELECT COUNT(*) FROM rooms")
    if c.fetchone()[0] == 0:
        print(" seeding initial rooms...")
        initial_rooms = [
            ('1', 'Pukchain Hub', 'Coding'),
            ('2', 'Trading Floor', 'Trading')
        ]
        c.executemany("INSERT INTO rooms (id, name, category) VALUES (?, ?, ?)", initial_rooms)
        conn.commit()
        print("✅ Database initialized with default rooms.")
    else:
        print("✅ Database already exists. Skipping initialization.")
        
    conn.close()
    
app = Flask(__name__)
socketio = SocketIO(app, cors_allowed_origins="*")




# --- DATABASE SETUP ---
def get_db_connection():
    conn = sqlite3.connect('chat_system.db')
    conn.row_factory = sqlite3.Row
    return conn

# ข้อมูลผู้ใช้ในห้อง { room_id: { sid: username } }
room_users = {}

@app.route("/")
def home():
    conn = get_db_connection()
    rooms_data = conn.execute("SELECT * FROM rooms").fetchall()
    conn.close()
    
    # แปลงข้อมูลห้อง และใส่จำนวนคนปัจจุบันเข้าไปด้วย
    rooms_with_counts = []
    for r in rooms_data:
        room_dict = dict(r)
        room_dict['current_people'] = len(room_users.get(r['id'], {}))
        rooms_with_counts.append(room_dict)
        
    return render_template("index.html", rooms=rooms_with_counts)

@app.route("/room/<room_id>")
def room_page(room_id):
    conn = get_db_connection()
    room = conn.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
    history = conn.execute("SELECT user, msg FROM messages WHERE room_id = ? ORDER BY timestamp ASC LIMIT 50", (room_id,)).fetchall()
    conn.close()
    if not room: return "Room not found", 404
    return render_template("room.html", room_id=room_id, history=history)

# --- SOCKET EVENTS ---
@socketio.on("create_room")
def handle_create_room(data):
    name = data.get("name")
    category = data.get("category")
    room_id = str(uuid.uuid4())[:8]

    conn = get_db_connection()
    conn.execute("INSERT INTO rooms (id, name, category) VALUES (?, ?, ?)", (room_id, name, category))
    conn.commit()
    conn.close()

    room_data = {
        "id": room_id,
        "name": name,
        "category": category,
        "people": 0
    }
    
    # สำคัญ: ส่งหาทุกคน (Broadcast) เพื่อให้ห้องปรากฏบนหน้าจอของทุกคนที่เปิดหน้า Directory อยู่
    emit("new_room", room_data, broadcast=True)
    # ส่งยืนยันกลับหาเจ้าของห้อง
    emit("room_created", room_data, to=request.sid)

# เพิ่มเติม: ส่งจำนวนคนออนไลน์ปัจจุบันเมื่อเข้าหน้า Directory
@socketio.on("get_initial_counts")
def handle_initial_counts():
    counts = {rid: len(users) for rid, users in room_users.items()}
    emit("initial_counts", counts)
    
# เพิ่มตัวแปรเก็บคะแนน (ในฐานข้อมูลจริงควรสร้าง Table เพิ่ม)
user_scores = {} # { username: score }

# --- SOCKET EVENTS ---


# --- เก็บสถานะเกมแยกตามห้อง (สำคัญมาก) ---
game_states = {}   # { room_id: { 'active': bool, 'target': int } }

# --- SOCKET EVENTS ---

@socketio.on("join_room")
def handle_join(data):
    room_id = str(data.get("room"))
    username = data.get("user")
    
    # ตรวจสอบว่า User นี้เคยมี SID อื่นค้างอยู่ในห้องไหม (ป้องกันบอทผี)
    if room_id in room_users:
        old_sid = None
        for sid, name in room_users[room_id].items():
            if name == username:
                old_sid = sid
                break
        if old_sid:
            del room_users[room_id][old_sid] # ลบ SID เก่าทิ้งก่อนเก็บอันใหม่

    join_room(room_id)
    if room_id not in room_users:
        room_users[room_id] = {}
    
    room_users[room_id][request.sid] = username
    print(f"✅ {username} joined {room_id} | SID: {request.sid}")
    
    emit("update_people", {
        "room": room_id,
        "users": room_users[room_id],
        "scores": get_all_scores()
    }, to=room_id)

@socketio.on("disconnect")
def handle_disconnect():
    sid = request.sid
    for room_id, users in list(room_users.items()):
        if sid in users:
            username = users.pop(sid)
            print(f"🏃 [DEBUG] User {username} left room {room_id}")
            
            # ส่งอัปเดตให้คนในห้องเห็นว่าคนนี้ออกไปแล้ว
            emit("update_people", {
                "room": room_id, 
                "users": users,
                "scores": get_all_scores(),
                "game_status": game_states.get(room_id, {"active": False})
            }, to=room_id)
            
            # ถ้าห้องว่างจริงๆ ค่อยล้างสถานะเกม
            if not users:
                if room_id in game_states:
                    del game_states[room_id]
            break

def get_all_scores():
    conn = get_db_connection()
    scores = conn.execute("SELECT username, score FROM user_scores").fetchall()
    conn.close()
    return {row['username']: row['score'] for row in scores}

def update_db_score(username):
    conn = get_db_connection()
    # ใช้คำสั่ง INSERT OR REPLACE เพื่ออัปเดตถ้ามีชื่ออยู่แล้ว หรือสร้างใหม่ถ้ายังไม่มี
    conn.execute("""
        INSERT INTO user_scores (username, score) 
        VALUES (?, 1) 
        ON CONFLICT(username) DO UPDATE SET score = score + 1
    """, (username,))
    conn.commit()
    conn.close()
    
@socketio.on("chat")
def handle_chat(data):
    room_id = data.get("room")
    user = data.get("user")
    msg = data.get("msg")
    if not room_id or not msg: return

    lower_msg = msg.strip().lower()

    # ==================== ระบบเกมทายตัวเลข (รองรับหลายห้อง) ====================
    if lower_msg == "start game":
        if room_id not in game_states or not game_states[room_id].get("active", False):
            target = random.randint(1, 50)
            game_states[room_id] = {
                "active": True,
                "target": target
            }
            emit("chat", {
                "user": "SYSTEM",
                "msg": f"🎮 {user} เริ่มเกมแล้ว! ทายเลข 1-50 มาเลย ใครเร็วที่สุดชนะ 🏆"
            }, to=room_id)
        else:
            emit("chat", {
                "user": "SYSTEM",
                "msg": "⚠️ มีเกมกำลังเล่นอยู่ในห้องนี้แล้ว รอให้จบก่อนนะครับ"
            }, to=room_id)
        return

    # ตรวจสอบการทายเลข (เฉพาะห้องที่กำลังเล่นเกม)
    if (room_id in game_states and 
        game_states[room_id].get("active") and 
        msg.strip().isdigit()):
        
        guess = int(msg.strip())
        target = game_states[room_id]["target"]
        
        if guess == target:
                    # บันทึกลง Database ทันที
                    update_db_score(user) 
                    
                    # ดึงคะแนนล่าสุดทั้งหมดมาแสดง
                    current_scores = get_all_scores()
                    
                    emit("chat", {
                        "user": "SYSTEM",
                        "msg": f"🎉 {user} ทายถูกแล้ว! เลขลับคือ {target} 🏆 +1 คะแนน"
                    }, to=room_id)
                    
                    game_states[room_id]["active"] = False
                    
                    # ส่งคะแนนที่ดึงจาก DB ให้ทุกคน
                    emit("update_people", {
                        "room": room_id,
                        "users": room_users.get(room_id, {}),
                        "scores": current_scores,
                        "game_status": {"active": False}
                    }, to=room_id)
            
        else:
            hint = "🔼 สูงเกินไป" if guess > target else "🔽 ต่ำเกินไป"
            emit("chat", {
                "user": "SYSTEM",
                "msg": f"{user} ทาย {guess} → {hint}"
            }, to=room_id)

    # ====================== บันทึกข้อความปกติ ======================
    conn = get_db_connection()
    conn.execute("INSERT INTO messages (room_id, user, msg) VALUES (?, ?, ?)", 
                 (room_id, user, msg))
    conn.commit()
    conn.close()

    emit("chat", {"user": user, "msg": msg, "sender_sid": request.sid}, to=room_id)


@socketio.on("update_score")
def handle_score(data):
    pass  # ไม่ต้องใช้แล้ว เพราะเราเพิ่มคะแนนใน handle_chat


@socketio.on("private_chat")
def handle_private_chat(data):
    target_sid = data.get("target_sid")
    emit("private_chat", {
        "msg": data.get("msg"),
        "user": data.get("user"),
        "sender_sid": request.sid
    }, to=target_sid)

@app.route("/dashboard")
def admin_dashboard():
    # หน้านี้จะเรียกใช้ iframe เพื่อดึงหน้า /room/<id> มาแสดงพร้อมกัน
    return render_template("dashboard.html")
# --- RUN SERVER ---
if __name__ == "__main__":
    init_db()
    print("🚀 PUCHAIN OS Server + Multi-Room Guessing Game running on port 7172")
    socketio.run(app, host="0.0.0.0", port=7172, debug=True)