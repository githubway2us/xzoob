from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.templating import Jinja2Templates
import docker
import uvicorn
import os
from datetime import datetime, timezone

app = FastAPI()

# ตั้งค่า Template Directory
templates = Jinja2Templates(directory="templates")

# เชื่อมต่อกับ Docker Socket
try:
    client = docker.from_env()
except Exception as e:
    print(f"CRITICAL ERROR: Could not connect to Docker: {e}")
    client = None

def calculate_uptime(started_at):
    """คำนวณระยะเวลาที่ Container รันอยู่"""
    if not started_at or started_at == "0001-01-01T00:00:00Z":
        return "-"
    try:
        # ตัดนาโนวินาทีออกเพื่อให้ datetime.fromisoformat อ่านได้ง่ายขึ้น
        clean_date = started_at.split('.')[0]
        if 'Z' in started_at:
            clean_date += '+00:00'
        
        start_time = datetime.fromisoformat(clean_date)
        now = datetime.now(timezone.utc)
        duration = now - start_time
        
        days = duration.days
        hours = duration.seconds // 3600
        minutes = (duration.seconds // 60) % 60
        
        if days > 0:
            return f"{days}d {hours}h"
        if hours > 0:
            return f"{hours}h {minutes}m"
        return f"{minutes}m"
    except:
        return "Unknown"

@app.get("/", response_class=HTMLResponse)
async def dashboard(request: Request):
    container_list = []
    if client:
        for container in client.containers.list(all=True):
            attrs = container.attrs
            
            # 1. ดึงพอร์ต (Host -> Container)
            ports_info = attrs['NetworkSettings']['Ports'] or {}
            port_mappings = []
            for c_port, h_ports in ports_info.items():
                if h_ports:
                    port_mappings.append(f"{h_ports[0]['HostPort']}→{c_port}")
                else:
                    port_mappings.append(c_port)

            # 2. ตรวจสอบว่าเป็น Cloudflare Tunnel หรือไม่ และหา Token
            image_tag = container.image.tags[0] if container.image.tags else "none"
            is_tunnel = "cloudflared" in image_tag
            
            env_vars = attrs['Config']['Env']
            tunnel_token = next((s.split('=')[1] for s in env_vars if "TUNNEL_TOKEN" in s), "N/A")

            container_list.append({
                "id": container.id,
                "name": container.name,
                "status": container.status,
                "uptime": calculate_uptime(attrs['State']['StartedAt']) if container.status == "running" else "Offline",
                "ports": ", ".join(port_mappings) if port_mappings else "None",
                "image": image_tag,
                "is_tunnel": is_tunnel,
                "token": tunnel_token
            })

    return templates.TemplateResponse("index.html", {
        "request": request, 
        "containers": container_list
    })

# --- ส่วนของการจัดการ Actions ---

@app.post("/action/{action}/{container_id}")
async def container_action(action: str, container_id: str):
    try:
        container = client.containers.get(container_id)
        if action == "restart":
            container.restart()
        elif action == "stop":
            container.stop()
        elif action == "remove":
            container.remove(force=True)
    except Exception as e:
        print(f"Action Error: {e}")
    
    # ส่งกลับไปหน้าแรก (Refresh)
    return RedirectResponse(url="/", status_code=303)

@app.post("/compose/{action}")
async def compose_action(action: str):
    """รันคำสั่ง Docker Compose (ต้องรันใน Folder ที่มีไฟล์ compose)"""
    try:
        if action == "up":
            os.system("docker compose up -d")
        elif action == "build":
            os.system("docker compose up -d --build")
    except Exception as e:
        print(f"Compose Error: {e}")
        
    return RedirectResponse(url="/", status_code=303)

if __name__ == "__main__":
    # รันบนพอร์ต 3501 ตามที่คุณระบุไว้ใน URL ก่อนหน้า
    print("Dashboard is running on http://0.0.0.0:3501")
    uvicorn.run(app, host="0.0.0.0", port=3501)