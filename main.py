import json
import os
import sqlite3
import uuid
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import List, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

JST = timezone(timedelta(hours=9))
BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "roomstream.db"
UPLOAD_DIR = BASE_DIR / "uploads" / "videos"
STATIC_DIR = BASE_DIR / "static"

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
STATIC_DIR.mkdir(parents=True, exist_ok=True)

MAX_VIDEO_SIZE_BYTES = 500 * 1024 * 1024  # 500MB
ALLOWED_EXTENSIONS = {".webm", ".mp4", ".ogg", ".mov"}

app = FastAPI(title="RoomStream Pro API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class AppError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400, field: Optional[str] = None):
        self.code = code
        self.message = message
        self.status_code = status_code
        self.field = field


@app.exception_handler(AppError)
async def app_error_handler(request: Request, exc: AppError):
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "error": {
                "code": exc.code,
                "message": exc.message,
                "field": exc.field,
                "timestamp": datetime.now(JST).isoformat(),
            }
        },
    )


@app.exception_handler(Exception)
async def generic_error_handler(request: Request, exc: Exception):
    return JSONResponse(
        status_code=500,
        content={
            "error": {
                "code": "ERR_SYS_001",
                "message": "システムエラーが発生しました。しばらく経ってから再度お試しください。",
                "field": None,
                "timestamp": datetime.now(JST).isoformat(),
            }
        },
    )


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    conn = get_db()
    cur = conn.cursor()
    cur.executescript(
        """
        CREATE TABLE IF NOT EXISTS rooms (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            address TEXT NOT NULL,
            rent INTEGER NOT NULL,
            layout TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'vacant',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS room_videos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER NOT NULL,
            video_type TEXT NOT NULL,
            video_url TEXT NOT NULL,
            duration_sec INTEGER NOT NULL DEFAULT 0,
            is_locked INTEGER NOT NULL DEFAULT 0,
            recorded_at TEXT NOT NULL,
            FOREIGN KEY (room_id) REFERENCES rooms(id)
        );

        CREATE TABLE IF NOT EXISTS video_chapters (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            video_id INTEGER NOT NULL,
            timestamp_sec INTEGER NOT NULL,
            category TEXT NOT NULL,
            memo TEXT,
            FOREIGN KEY (video_id) REFERENCES room_videos(id)
        );

        CREATE TABLE IF NOT EXISTS reservations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER NOT NULL,
            guest_name TEXT NOT NULL,
            guest_email TEXT NOT NULL,
            preferred_date TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (room_id) REFERENCES rooms(id)
        );
        """
    )

    # Seed initial sample rooms if empty
    cur.execute("SELECT COUNT(*) as cnt FROM rooms")
    if cur.fetchone()["cnt"] == 0:
        now = datetime.now(JST).isoformat()
        sample_rooms = [
            ("サンハイツ豊島 302号室（南向き・日当たり良好）", "東京都豊島区東池袋 1-10-5", 89000, "1K", "vacant", now),
            ("メゾン目白テラス 201号室（防音二重サッシ）", "東京都豊島区目白 3-4-12", 128000, "1LDK", "live", now),
            ("グリーンパーク大塚 405号室", "東京都豊島区南大塚 2-15-8", 76000, "1R", "occupied", now),
        ]
        cur.executemany(
            "INSERT INTO rooms (title, address, rent, layout, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            sample_rooms,
        )
    conn.commit()
    conn.close()


@app.on_event("startup")
def startup_event():
    init_db()


class RoomCreate(BaseModel):
    title: str
    address: str
    rent: int
    layout: str


class StatusUpdate(BaseModel):
    status: str


class ReservationCreate(BaseModel):
    guest_name: str
    guest_email: str
    preferred_date: str


class ChapterCreate(BaseModel):
    timestamp_sec: int
    category: str
    memo: Optional[str] = ""


@app.get("/api/rooms")
def list_rooms(status: Optional[str] = None, keyword: Optional[str] = None):
    conn = get_db()
    cur = conn.cursor()
    query = "SELECT * FROM rooms WHERE 1=1"
    params = []
    if status and status != "all":
        query += " AND status = ?"
        params.append(status)
    if keyword:
        query += " AND (title LIKE ? OR address LIKE ?)"
        params.extend([f"%{keyword}%", f"%{keyword}%"])
    query += " ORDER BY id DESC"
    rooms = [dict(row) for row in cur.execute(query, params).fetchall()]

    for r in rooms:
        vids = cur.execute(
            "SELECT id, video_type, video_url, duration_sec, is_locked, recorded_at FROM room_videos WHERE room_id = ? ORDER BY id DESC",
            (r["id"],),
        ).fetchall()
        r["videos"] = [dict(v) for v in vids]
    conn.close()
    return {"rooms": rooms}


@app.post("/api/rooms", status_code=201)
def create_room(payload: RoomCreate):
    if not payload.title.strip():
        raise AppError("ERR_ROOM_001", "物件・部屋タイトルは必須です。", 400, "title")
    if not payload.address.strip():
        raise AppError("ERR_ROOM_001", "所在地は必須です。", 400, "address")
    if payload.rent <= 0:
        raise AppError("ERR_ROOM_001", "家賃は1円以上で入力してください。", 400, "rent")
    if not payload.layout.strip():
        raise AppError("ERR_ROOM_001", "間取りは必須です。", 400, "layout")

    conn = get_db()
    cur = conn.cursor()
    now = datetime.now(JST).isoformat()
    cur.execute(
        "INSERT INTO rooms (title, address, rent, layout, status, created_at) VALUES (?, ?, ?, ?, 'vacant', ?)",
        (payload.title.strip(), payload.address.strip(), payload.rent, payload.layout.strip(), now),
    )
    room_id = cur.lastrowid
    conn.commit()
    room = dict(cur.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone())
    room["videos"] = []
    conn.close()
    return {"room": room}


@app.get("/api/rooms/{room_id}")
def get_room_detail(room_id: int):
    conn = get_db()
    cur = conn.cursor()
    row = cur.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
    if not row:
        conn.close()
        raise AppError("ERR_ROOM_002", "お探しの物件は公開終了または削除されました。", 404)

    room = dict(row)
    vids = cur.execute(
        "SELECT * FROM room_videos WHERE room_id = ? ORDER BY id DESC", (room_id,)
    ).fetchall()
    video_list = []
    for v in vids:
        vd = dict(v)
        vd["is_locked"] = bool(vd["is_locked"])
        chaps = cur.execute(
            "SELECT * FROM video_chapters WHERE video_id = ? ORDER BY timestamp_sec ASC",
            (vd["id"],),
        ).fetchall()
        vd["chapters"] = [dict(c) for c in chaps]
        video_list.append(vd)
    room["videos"] = video_list
    conn.close()
    return {"room": room}


@app.patch("/api/rooms/{room_id}/status")
def update_room_status(room_id: int, payload: StatusUpdate):
    if payload.status not in {"vacant", "live", "negotiating", "occupied"}:
        raise AppError("ERR_ROOM_001", "不正なステータス値です。", 400, "status")
    conn = get_db()
    cur = conn.cursor()
    row = cur.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
    if not row:
        conn.close()
        raise AppError("ERR_ROOM_002", "指定された物件が見つかりません。", 404)
    cur.execute("UPDATE rooms SET status = ? WHERE id = ?", (payload.status, room_id))
    conn.commit()
    conn.close()
    return {"status": payload.status}


@app.post("/api/rooms/{room_id}/videos", status_code=201)
async def upload_room_video(
    room_id: int,
    video_file: UploadFile = File(...),
    video_type: str = Form("tour"),
    duration_sec: int = Form(0),
    chapters_json: str = Form("[]"),
):
    conn = get_db()
    cur = conn.cursor()
    room = cur.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
    if not room:
        conn.close()
        raise AppError("ERR_ROOM_002", "指定された物件が存在しません。", 404)

    if video_type not in {"tour", "move_in", "move_out"}:
        conn.close()
        raise AppError("ERR_ROOM_001", "動画種別が不正です。", 400, "video_type")

    # Check if locked move_in/move_out exists
    if video_type in {"move_in", "move_out"}:
        locked = cur.execute(
            "SELECT id FROM room_videos WHERE room_id = ? AND video_type = ? AND is_locked = 1",
            (room_id, video_type),
        ).fetchone()
        if locked:
            conn.close()
            raise AppError(
                "ERR_INSPECT_001",
                "この原状回復動画は双方同意済みのため、編集・上書きできません。",
                403,
            )

    ext = Path(video_file.filename or "recording.webm").suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        conn.close()
        raise AppError("ERR_VIDEO_003", "対応していない動画形式です（MP4 / WebMのみ対応）。", 415, "video_file")

    content = await video_file.read()
    if len(content) > MAX_VIDEO_SIZE_BYTES:
        conn.close()
        raise AppError("ERR_VIDEO_002", "動画ファイルのサイズが上限（500MB）を超えています。", 413, "video_file")

    try:
        chapters = json.loads(chapters_json)
        if not isinstance(chapters, list):
            chapters = []
    except Exception:
        chapters = []

    filename = f"room_{room_id}_{video_type}_{uuid.uuid4().hex[:8]}{ext}"
    save_path = UPLOAD_DIR / filename
    with open(save_path, "wb") as f:
        f.write(content)

    now = datetime.now(JST).isoformat()
    video_url = f"/uploads/videos/{filename}"
    cur.execute(
        "INSERT INTO room_videos (room_id, video_type, video_url, duration_sec, is_locked, recorded_at) VALUES (?, ?, ?, ?, 0, ?)",
        (room_id, video_type, video_url, max(0, int(duration_sec)), now),
    )
    video_id = cur.lastrowid

    for ch in chapters:
        ts = max(0, int(ch.get("timestamp_sec", 0)))
        cat = str(ch.get("category", "entrance"))
        memo = str(ch.get("memo", ""))[:255]
        cur.execute(
            "INSERT INTO video_chapters (video_id, timestamp_sec, category, memo) VALUES (?, ?, ?, ?)",
            (video_id, ts, cat, memo),
        )

    conn.commit()
    conn.close()
    return {
        "video": {
            "id": video_id,
            "room_id": room_id,
            "video_type": video_type,
            "video_url": video_url,
            "duration_sec": duration_sec,
            "is_locked": False,
            "recorded_at": now,
        }
    }


@app.post("/api/videos/{video_id}/lock")
def lock_inspection_video(video_id: int):
    conn = get_db()
    cur = conn.cursor()
    vid = cur.execute("SELECT * FROM room_videos WHERE id = ?", (video_id,)).fetchone()
    if not vid:
        conn.close()
        raise AppError("ERR_ROOM_002", "対象の動画が見つかりません。", 404)
    if vid["is_locked"]:
        conn.close()
        raise AppError("ERR_INSPECT_001", "すでに双方確認・ロック済みのデータです。", 403)

    cur.execute("UPDATE room_videos SET is_locked = 1 WHERE id = ?", (video_id,))
    conn.commit()
    conn.close()
    return {"locked": True, "video_id": video_id}


@app.post("/api/rooms/{room_id}/reservations", status_code=201)
def create_reservation(room_id: int, payload: ReservationCreate):
    conn = get_db()
    cur = conn.cursor()
    room = cur.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
    if not room:
        conn.close()
        raise AppError("ERR_ROOM_002", "指定された物件は存在しません。", 404)
    if room["status"] == "occupied":
        conn.close()
        raise AppError("ERR_ROOM_003", "申し訳ありません。このお部屋は成約済みのため内見予約を受け付けられません。", 409)
    if not payload.guest_name.strip() or not payload.guest_email.strip() or not payload.preferred_date.strip():
        conn.close()
        raise AppError("ERR_ROOM_001", "お名前・メールアドレス・希望日時をすべて入力してください。", 400)

    now = datetime.now(JST).isoformat()
    cur.execute(
        "INSERT INTO reservations (room_id, guest_name, guest_email, preferred_date, created_at) VALUES (?, ?, ?, ?, ?)",
        (room_id, payload.guest_name.strip(), payload.guest_email.strip(), payload.preferred_date.strip(), now),
    )
    conn.commit()
    conn.close()
    return {"message": "内見予約リクエストを受け付けました！"}


app.mount("/uploads", StaticFiles(directory=str(BASE_DIR / "uploads")), name="uploads")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def serve_index():
    return FileResponse(str(STATIC_DIR / "index.html"))
