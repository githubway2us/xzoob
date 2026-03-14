FROM python:3.11-slim

WORKDIR /app

COPY . .

RUN pip install --no-cache-dir flask flask-socketio eventlet

EXPOSE 7172

CMD ["python", "server.py"]