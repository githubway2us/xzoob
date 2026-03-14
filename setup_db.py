import sqlite3
import time

def init():
    conn = sqlite3.connect('chat_system.db')
    c = conn.cursor()
    
    # 1. ลบตารางเก่า (ถ้ามี) เพื่อล้างค่าเริ่มต้นใหม่ (Optional: เอาออกถ้ามีข้อมูลสำคัญแล้ว)
    c.execute("DROP TABLE IF EXISTS rooms")
    c.execute("DROP TABLE IF EXISTS messages")
    
    # 2. สร้างตารางห้อง (ใช้ TEXT สำหรับ ID เพื่อรองรับทั้งตัวเลขและ UUID)
    c.execute('''CREATE TABLE IF NOT EXISTS rooms 
                 (id TEXT PRIMARY KEY, name TEXT, category TEXT)''')
    
    # 3. สร้างตารางข้อความ (แก้ timestamp เป็น DATETIME เพื่อให้อ่านง่ายขึ้น)
    c.execute('''CREATE TABLE IF NOT EXISTS messages 
                 (id INTEGER PRIMARY KEY AUTOINCREMENT, 
                  room_id TEXT, 
                  user TEXT, 
                  msg TEXT, 
                  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)''')
    
    # 4. เพิ่มห้องเริ่มต้น (ใส่ ID แบบกำหนดเองไปก่อน)
    initial_rooms = [
        ('1', 'Pukchain Hub', 'Coding'),
        ('2', 'Trading Floor', 'Trading'),
        ('3', 'Chill Zone', 'Chill')
    ]
    c.executemany("INSERT INTO rooms (id, name, category) VALUES (?, ?, ?)", initial_rooms)
    
    conn.commit()
    conn.close()
    print("✅ Database chat_system.db created and seeded successfully!")

if __name__ == "__main__":
    init()