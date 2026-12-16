import json
import os
import queue
import random
import secrets
import socket
import sqlite3
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DB_PATH = Path(os.environ.get("DB_PATH", str(BASE_DIR / "tournament.db")))

DB_LOCK = threading.RLock()
SSE_LOCK = threading.Lock()
SSE_CLIENTS: list[queue.Queue] = []

AUTH_LOCK = threading.Lock()
REFEREE_TOKENS: set[str] = set()
# token -> player_id
PLAYER_TOKENS: dict[str, int] = {}

DEFAULT_PLAYERS_64 = [
    "柯秉逸", "柯秉中", "張榮麟", "楊清順", "吳坤霖", "張玉龍", "傅哲偉", "郭柏成",
    "許凱綸", "謝佳臻", "劉政杰", "陳禾耘", "周婕妤", "魏子茜", "陳佳樺", "柳信美",
    "林沅君", "郭思廷", "江水淨", "王婉菱", "羅穗", "張舒涵", "蔡佩真", "洪夢霞",
    "鄭從華", "呂輝展", "趙豐邦", "夏揮凱", "張皓評", "羅立文", "陳英傑", "林宗翰",
    "黃哲偉", "李昆芳", "葉鎮維", "王華風", "高孟遠", "劉日騰", "徐睿廷", "蘇俊豪",
    "吳珈慶", "蔡志賢", "林柏宇", "陳冠宇", "黃建豪", "張家豪", "劉俊宏", "楊子逸",
    "許哲維", "賴柏諺", "簡銘佑", "沈威廷", "曾柏勳", "潘冠霖", "邱垂義", "范峻瑋",
    "杜建華", "鍾易霖", "蕭國華", "莊志偉", "余俊傑", "彭冠瑋", "何宗霖", "戴志明",
]


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA busy_timeout = 10000")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def broadcast_event(event_type: str = "state_updated", payload: dict | None = None) -> None:
    msg = json.dumps({"type": event_type, "ts": time.time(), **(payload or {})}, ensure_ascii=False)
    with SSE_LOCK:
        dead = []
        for q in SSE_CLIENTS:
            try:
                q.put_nowait(msg)
            except queue.Full:
                dead.append(q)
        for q in dead:
            if q in SSE_CLIENTS:
                SSE_CLIENTS.remove(q)


def fit_bracket_size(player_count: int) -> int:
    for size in (8, 16, 32, 64):
        if player_count <= size:
            return size
    return 64


def round_label(round_num: int, total_rounds: int, custom_count: int | None = None) -> str:
    remaining = 2 ** (total_rounds - round_num + 1)
    if remaining == 2:
        return "決賽"
    if remaining == 4:
        return "4強"
    if remaining == 8:
        return "8強"
    if round_num == 1 and custom_count and custom_count != remaining:
        return f"初賽 ({custom_count}強)"
    return f"{remaining}強"


def match_code_prefix(round_num: int, total_rounds: int) -> str:
    remaining = 2 ** (total_rounds - round_num + 1)
    if remaining == 2:
        return "F"
    if remaining == 4:
        return "SF"
    if remaining == 8:
        return "QF"
    return f"R{remaining}"


def standard_seed_order(size: int) -> list[int]:
    """Return 1-based seed order for standard single-elimination bracket."""
    order = [1, 2]
    while len(order) < size:
        next_sum = len(order) * 2 + 1
        expanded = []
        for idx, seed in enumerate(order):
            pair = [seed, next_sum - seed] if idx % 2 == 0 else [next_sum - seed, seed]
            expanded.extend(pair)
        order = expanded
    return order


def ensure_migrations(conn: sqlite3.Connection) -> None:
    m_cols = {r["name"] for r in conn.execute("PRAGMA table_info(matches)").fetchall()}
    if "result_proposer_id" not in m_cols:
        conn.execute("ALTER TABLE matches ADD COLUMN result_proposer_id INTEGER")
    if "dispute_notice" not in m_cols:
        conn.execute("ALTER TABLE matches ADD COLUMN dispute_notice TEXT NOT NULL DEFAULT ''")

    p_cols = {r["name"] for r in conn.execute("PRAGMA table_info(players)").fetchall()}
    if "player_pin" not in p_cols:
        conn.execute("ALTER TABLE players ADD COLUMN player_pin TEXT NOT NULL DEFAULT ''")


def init_db() -> None:
    with DB_LOCK:
        conn = get_conn()
        try:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS tournaments (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    name TEXT NOT NULL,
                    game_type TEXT NOT NULL,
                    bracket_size INTEGER NOT NULL,
                    table_count INTEGER NOT NULL,
                    default_race_to INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    referee_pin TEXT NOT NULL DEFAULT '8888',
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS players (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    seed INTEGER NOT NULL,
                    name TEXT NOT NULL,
                    club TEXT NOT NULL DEFAULT '',
                    player_pin TEXT NOT NULL DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS tables (
                    id INTEGER PRIMARY KEY,
                    table_number INTEGER NOT NULL UNIQUE,
                    label TEXT NOT NULL,
                    status TEXT NOT NULL,
                    current_match_id INTEGER
                );

                CREATE TABLE IF NOT EXISTS matches (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    round_num INTEGER NOT NULL,
                    match_index INTEGER NOT NULL,
                    code TEXT NOT NULL,
                    player1_id INTEGER,
                    player2_id INTEGER,
                    winner_id INTEGER,
                    score1 INTEGER NOT NULL DEFAULT 0,
                    score2 INTEGER NOT NULL DEFAULT 0,
                    race_to INTEGER NOT NULL DEFAULT 5,
                    table_id INTEGER,
                    status TEXT NOT NULL,
                    p1_confirmed INTEGER NOT NULL DEFAULT 0,
                    p2_confirmed INTEGER NOT NULL DEFAULT 0,
                    result_proposer_id INTEGER,
                    dispute_notice TEXT NOT NULL DEFAULT '',
                    submitted_by TEXT NOT NULL DEFAULT '',
                    submitted_at REAL,
                    next_match_id INTEGER,
                    next_slot INTEGER,
                    updated_at REAL NOT NULL
                );
                """
            )
            ensure_migrations(conn)
            row = conn.execute("SELECT id FROM tournaments WHERE id = 1").fetchone()
            if not row:
                now = time.time()
                conn.execute(
                    """
                    INSERT INTO tournaments (id, name, game_type, bracket_size, table_count, default_race_to, status, referee_pin, updated_at)
                    VALUES (1, '2026 全國撞球公開賽', '9號球', 64, 16, 5, 'setup', '8888', ?)
                    """,
                    (now,),
                )
                seed_tables(conn, 16)
                for idx, name in enumerate(DEFAULT_PLAYERS_64, start=1):
                    conn.execute(
                        "INSERT INTO players (seed, name, club, player_pin) VALUES (?, ?, ?, ?)",
                        (idx, name, "", str(1000 + idx)),
                    )
                conn.commit()
                generate_bracket_internal(conn, shuffle=False)
            conn.commit()
        finally:
            conn.close()


def seed_tables(conn: sqlite3.Connection, table_count: int) -> None:
    conn.execute("DELETE FROM tables")
    for num in range(1, table_count + 1):
        conn.execute(
            "INSERT INTO tables (id, table_number, label, status, current_match_id) VALUES (?, ?, ?, 'available', NULL)",
            (num, num, f"第 {num} 桌"),
        )


def resolve_match_readiness_internal(conn: sqlite3.Connection, match_id: int) -> None:
    """Check if a waiting_players match can advance or become pending_table."""
    now = time.time()
    m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
    if not m or m["status"] != "waiting_players":
        return

    if m["player1_id"] is not None and m["player2_id"] is not None:
        conn.execute(
            "UPDATE matches SET status = 'pending_table', updated_at = ? WHERE id = ?",
            (now, match_id),
        )
        return

    # If only one or zero slots filled, check if all feeders are already completed
    feeders = conn.execute("SELECT status FROM matches WHERE next_match_id = ?", (match_id,)).fetchall()
    if len(feeders) == 2 and all(f["status"] == "completed" for f in feeders):
        if m["player1_id"] is not None or m["player2_id"] is not None:
            w = m["player1_id"] if m["player1_id"] is not None else m["player2_id"]
            conn.execute(
                """
                UPDATE matches
                SET winner_id = ?, status = 'completed', p1_confirmed = 1, p2_confirmed = 1,
                    submitted_by = '輪空自動晉級', submitted_at = ?, updated_at = ?
                WHERE id = ?
                """,
                (w, now, now, match_id),
            )
            advance_winner_internal(conn, match_id)
        else:
            conn.execute(
                "UPDATE matches SET status = 'completed', submitted_by = '雙空席', updated_at = ? WHERE id = ?",
                (now, match_id),
            )
            if m["next_match_id"]:
                resolve_match_readiness_internal(conn, m["next_match_id"])


def advance_winner_internal(conn: sqlite3.Connection, match_id: int) -> None:
    now = time.time()
    m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
    if not m or not m["next_match_id"] or not m["winner_id"]:
        if m and m["next_match_id"] is None and m["winner_id"]:
            conn.execute("UPDATE tournaments SET status = 'completed', updated_at = ? WHERE id = 1", (now,))
        return

    slot_col = "player1_id" if m["next_slot"] == 1 else "player2_id"
    conn.execute(
        f"UPDATE matches SET {slot_col} = ?, updated_at = ? WHERE id = ?",
        (m["winner_id"], now, m["next_match_id"]),
    )
    resolve_match_readiness_internal(conn, m["next_match_id"])


def generate_bracket_internal(conn: sqlite3.Connection, shuffle: bool = False, auto_fit: bool = True) -> None:
    now = time.time()
    t = conn.execute("SELECT * FROM tournaments WHERE id = 1").fetchone()
    players = list(conn.execute("SELECT * FROM players ORDER BY seed ASC, id ASC").fetchall())
    if len(players) < 2:
        raise ValueError("至少需要 2 位參賽者才能產生賽程。")

    configured_size = int(t["bracket_size"])
    if auto_fit:
        tree_size = fit_bracket_size(len(players))
        display_size = len(players)
    else:
        tree_size = fit_bracket_size(configured_size)
        if len(players) > tree_size:
            raise ValueError(
                f"目前名單共有 {len(players)} 人，超過設定的 {configured_size} 人賽制，請減少選手或調大賽制人數。"
            )
        display_size = configured_size

    if shuffle:
        random.shuffle(players)
        for new_seed, p in enumerate(players, start=1):
            conn.execute("UPDATE players SET seed = ? WHERE id = ?", (new_seed, p["id"]))
        players = list(conn.execute("SELECT * FROM players ORDER BY seed ASC, id ASC").fetchall())

    conn.execute("DELETE FROM matches")
    conn.execute("UPDATE tables SET status = 'available', current_match_id = NULL WHERE status != 'maintenance'")

    total_rounds = tree_size.bit_length() - 1
    default_race = int(t["default_race_to"])

    round_match_ids: dict[int, list[int]] = {}
    for r in range(1, total_rounds + 1):
        count = tree_size // (2 ** r)
        prefix = match_code_prefix(r, total_rounds)
        round_match_ids[r] = []
        race_for_round = default_race
        if r == total_rounds and default_race < 7:
            race_for_round = default_race + 2
        elif r == total_rounds - 1 and total_rounds >= 4 and default_race < 6:
            race_for_round = default_race + 1

        for idx in range(count):
            code = prefix if count == 1 else f"{prefix}-{idx + 1:02d}"
            cur = conn.execute(
                """
                INSERT INTO matches (round_num, match_index, code, race_to, status, updated_at)
                VALUES (?, ?, ?, ?, 'waiting_players', ?)
                """,
                (r, idx, code, race_for_round, now),
            )
            round_match_ids[r].append(cur.lastrowid)

    for r in range(1, total_rounds):
        for idx, mid in enumerate(round_match_ids[r]):
            next_mid = round_match_ids[r + 1][idx // 2]
            next_slot = 1 if idx % 2 == 0 else 2
            conn.execute(
                "UPDATE matches SET next_match_id = ?, next_slot = ? WHERE id = ?",
                (next_mid, next_slot, mid),
            )

    seed_positions = standard_seed_order(tree_size)
    seed_to_player = {idx + 1: p["id"] for idx, p in enumerate(players)}

    for idx, mid in enumerate(round_match_ids[1]):
        s1 = seed_positions[idx * 2]
        s2 = seed_positions[idx * 2 + 1]
        p1 = seed_to_player.get(s1)
        p2 = seed_to_player.get(s2)

        if p1 is not None and p2 is not None:
            conn.execute(
                "UPDATE matches SET player1_id = ?, player2_id = ?, status = 'pending_table', updated_at = ? WHERE id = ?",
                (p1, p2, now, mid),
            )
        elif p1 is not None or p2 is not None:
            bye_winner = p1 if p1 is not None else p2
            conn.execute(
                """
                UPDATE matches
                SET player1_id = ?, player2_id = ?, winner_id = ?, status = 'completed',
                    p1_confirmed = 1, p2_confirmed = 1, submitted_by = 'BYE輪空自動晉級', updated_at = ?
                WHERE id = ?
                """,
                (p1, p2, bye_winner, now, mid),
            )
            advance_winner_internal(conn, mid)
        else:
            conn.execute(
                "UPDATE matches SET status = 'completed', submitted_by = '雙空席', updated_at = ? WHERE id = ?",
                (now, mid),
            )

    for r in range(2, total_rounds + 1):
        for mid in round_match_ids[r]:
            resolve_match_readiness_internal(conn, mid)

    conn.execute(
        "UPDATE tournaments SET status = 'active', bracket_size = ?, updated_at = ? WHERE id = 1",
        (display_size, now),
    )


def revoke_player_tokens(pid: int) -> None:
    with AUTH_LOCK:
        dead = [tok for tok, p in PLAYER_TOKENS.items() if p == pid]
        for tok in dead:
            PLAYER_TOKENS.pop(tok, None)


def clear_all_player_tokens() -> None:
    with AUTH_LOCK:
        PLAYER_TOKENS.clear()


def delete_player_anytime_internal(conn: sqlite3.Connection, pid: int) -> dict:
    now = time.time()
    player = conn.execute("SELECT * FROM players WHERE id = ?", (pid,)).fetchone()
    if not player:
        raise ValueError("找不到該選手")

    revoke_player_tokens(pid)

    affected_matches = list(
        conn.execute(
            """
            SELECT * FROM matches
            WHERE player1_id = ? OR player2_id = ? OR winner_id = ?
            ORDER BY round_num ASC, match_index ASC
            """,
            (pid, pid, pid),
        ).fetchall()
    )

    walkovers = 0
    for m in affected_matches:
        # Refresh row in case earlier round mutated it
        cur = conn.execute("SELECT * FROM matches WHERE id = ?", (m["id"],)).fetchone()
        if not cur:
            continue

        if cur["status"] == "completed":
            p1 = None if cur["player1_id"] == pid else cur["player1_id"]
            p2 = None if cur["player2_id"] == pid else cur["player2_id"]
            w = None if cur["winner_id"] == pid else cur["winner_id"]
            conn.execute(
                "UPDATE matches SET player1_id = ?, player2_id = ?, winner_id = ?, updated_at = ? WHERE id = ?",
                (p1, p2, w, now, cur["id"]),
            )
            continue

        # Active or pending match: free table if assigned
        if cur["table_id"] is not None:
            conn.execute(
                "UPDATE tables SET status = 'available', current_match_id = NULL WHERE id = ?",
                (cur["table_id"],),
            )

        new_p1 = None if cur["player1_id"] == pid else cur["player1_id"]
        new_p2 = None if cur["player2_id"] == pid else cur["player2_id"]
        remaining = new_p2 if cur["player1_id"] == pid else new_p1

        if remaining is not None:
            walkovers += 1
            conn.execute(
                """
                UPDATE matches
                SET player1_id = ?, player2_id = ?, winner_id = ?, table_id = NULL,
                    status = 'completed', p1_confirmed = 1, p2_confirmed = 1,
                    result_proposer_id = NULL, dispute_notice = '',
                    submitted_by = '對手遭裁判移除（自動晉級）', submitted_at = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_p1, new_p2, remaining, now, now, cur["id"]),
            )
            advance_winner_internal(conn, cur["id"])
        else:
            conn.execute(
                """
                UPDATE matches
                SET player1_id = NULL, player2_id = NULL, winner_id = NULL, table_id = NULL,
                    score1 = 0, score2 = 0, status = 'waiting_players',
                    p1_confirmed = 0, p2_confirmed = 0,
                    result_proposer_id = NULL, dispute_notice = '', updated_at = ?
                WHERE id = ?
                """,
                (now, cur["id"]),
            )
            if cur["round_num"] == 1:
                conn.execute(
                    "UPDATE matches SET status = 'completed', submitted_by = '雙空席', updated_at = ? WHERE id = ?",
                    (now, cur["id"]),
                )
                if cur["next_match_id"]:
                    resolve_match_readiness_internal(conn, cur["next_match_id"])
            else:
                resolve_match_readiness_internal(conn, cur["id"])

    conn.execute("DELETE FROM players WHERE id = ?", (pid,))
    return {"deleted_name": player["name"], "walkovers": walkovers}


def build_state_payload(conn: sqlite3.Connection, include_player_pins: bool = False) -> dict:
    # Intentionally omit referee_pin; include player student_id only for authenticated referees
    t = dict(
        conn.execute(
            """
            SELECT id, name, game_type, bracket_size, table_count, default_race_to, status, updated_at
            FROM tournaments WHERE id = 1
            """
        ).fetchone()
    )
    players = []
    for r in conn.execute("SELECT id, seed, name, club, player_pin FROM players ORDER BY seed ASC, id ASC").fetchall():
        item = {
            "id": r["id"],
            "seed": r["seed"],
            "name": r["name"],
            "club": r["club"],
            "has_pin": bool(r["player_pin"]),
        }
        if include_player_pins:
            item["student_id"] = r["player_pin"]
        players.append(item)
    tables = [dict(r) for r in conn.execute("SELECT * FROM tables ORDER BY table_number ASC").fetchall()]
    matches = [
        dict(r)
        for r in conn.execute("SELECT * FROM matches ORDER BY round_num ASC, match_index ASC").fetchall()
    ]
    max_round = max((int(m["round_num"]) for m in matches), default=0)
    tree_size = fit_bracket_size(int(t["bracket_size"]))
    total_rounds = max_round if max_round > 0 else (tree_size.bit_length() - 1)
    rounds = [
        {
            "round_num": r,
            "label": round_label(r, total_rounds, int(t["bracket_size"])),
            "prefix": match_code_prefix(r, total_rounds),
        }
        for r in range(1, total_rounds + 1)
    ]
    return {
        "tournament": t,
        "players": players,
        "tables": tables,
        "matches": matches,
        "rounds": rounds,
        "server_time": time.time(),
    }


def get_lan_ips() -> list[str]:
    ips = []
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and ip not in ips:
                ips.append(ip)
    except OSError:
        pass
    return ips


class PermissionDenied(Exception):
    pass


class TournamentHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        pass

    def _send_json(self, data: dict, status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, message: str, status: int = 400) -> None:
        self._send_json({"ok": False, "error": message}, status=status)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _is_referee_authed(self) -> bool:
        token = self.headers.get("X-Referee-Token", "").strip()
        if not token:
            return False
        with AUTH_LOCK:
            return token in REFEREE_TOKENS

    def _require_referee(self) -> None:
        if not self._is_referee_authed():
            raise PermissionDenied("需要裁判權限，請先輸入 4 位數裁判密碼解鎖。")

    def _get_authed_player_id(self) -> int | None:
        token = self.headers.get("X-Player-Token", "").strip()
        if not token:
            return None
        with AUTH_LOCK:
            return PLAYER_TOKENS.get(token)

    def _require_player(self, expected_player_id: int | None = None) -> int:
        pid = self._get_authed_player_id()
        if pid is None:
            raise PermissionDenied("請先輸入您的參賽姓名與個人密碼登入，不可未經驗證操作。")
        if expected_player_id is not None and pid != expected_player_id:
            raise PermissionDenied("您只能操作自己的賽程與比分，不可冒充其他參賽者。")
        return pid

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/referee/check":
            self._send_json({"ok": True, "authenticated": self._is_referee_authed()})
            return

        if path == "/api/player/me":
            pid = self._get_authed_player_id()
            if pid is None:
                self._send_json({"ok": True, "authenticated": False, "player": None})
                return
            with DB_LOCK:
                conn = get_conn()
                try:
                    row = conn.execute(
                        "SELECT id, seed, name, club FROM players WHERE id = ?", (pid,)
                    ).fetchone()
                finally:
                    conn.close()
            if not row:
                revoke_player_tokens(pid)
                self._send_json({"ok": True, "authenticated": False, "player": None})
                return
            self._send_json({"ok": True, "authenticated": True, "player": dict(row)})
            return

        if path == "/api/state":
            is_ref = self._is_referee_authed()
            with DB_LOCK:
                conn = get_conn()
                try:
                    payload = build_state_payload(conn, include_player_pins=is_ref)
                    payload["lan_ips"] = get_lan_ips()
                    payload["port"] = self.server.server_port
                finally:
                    conn.close()
            self._send_json(payload)
            return

        if path == "/api/events":
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            q: queue.Queue = queue.Queue(maxsize=256)
            with SSE_LOCK:
                SSE_CLIENTS.append(q)
            try:
                self.wfile.write(b"data: {\"type\":\"connected\"}\n\n")
                self.wfile.flush()
                while True:
                    try:
                        msg = q.get(timeout=15)
                        self.wfile.write(f"data: {msg}\n\n".encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                with SSE_LOCK:
                    if q in SSE_CLIENTS:
                        SSE_CLIENTS.remove(q)
            return

        if path == "/" or path == "":
            target = STATIC_DIR / "index.html"
        else:
            rel = path.lstrip("/")
            target = (STATIC_DIR / rel).resolve()
            if not str(target).startswith(str(STATIC_DIR.resolve())):
                self.send_error(HTTPStatus.FORBIDDEN)
                return

        if not target.exists() or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return

        ext = target.suffix.lower()
        content_types = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
        }
        ctype = content_types.get(ext, "application/octet-stream")
        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json()
        except Exception:
            self._send_error_json("無效的 JSON 格式", 400)
            return

        if path == "/api/referee/login":
            pin = str(body.get("pin", "")).strip()
            if len(pin) != 4 or not pin.isdigit():
                self._send_error_json("請輸入 4 位數字密碼", 400)
                return
            with DB_LOCK:
                conn = get_conn()
                try:
                    row = conn.execute("SELECT referee_pin FROM tournaments WHERE id = 1").fetchone()
                    expected = row["referee_pin"] if row else "8888"
                finally:
                    conn.close()
            if pin != expected:
                self._send_error_json("裁判密碼錯誤，請重新輸入", 401)
                return
            token = secrets.token_hex(24)
            with AUTH_LOCK:
                REFEREE_TOKENS.add(token)
            self._send_json({"ok": True, "token": token})
            return

        if path == "/api/referee/logout":
            token = self.headers.get("X-Referee-Token", "").strip()
            if token:
                with AUTH_LOCK:
                    REFEREE_TOKENS.discard(token)
            self._send_json({"ok": True})
            return

        if path == "/api/player/logout":
            token = self.headers.get("X-Player-Token", "").strip()
            if token:
                with AUTH_LOCK:
                    PLAYER_TOKENS.pop(token, None)
            self._send_json({"ok": True})
            return

        try:
            is_ref = self._is_referee_authed()
            with DB_LOCK:
                conn = get_conn()
                try:
                    result = self._route_post(conn, path, body)
                    conn.commit()
                    state = build_state_payload(conn, include_player_pins=is_ref)
                finally:
                    conn.close()
            broadcast_event("state_updated", {"action": path})
            self._send_json({"ok": True, **(result or {}), "state": state})
        except PermissionDenied as e:
            self._send_error_json(str(e), 401)
        except ValueError as e:
            self._send_error_json(str(e), 400)
        except Exception as e:
            self._send_error_json(f"伺服器錯誤: {e}", 500)

    def _route_post(self, conn: sqlite3.Connection, path: str, body: dict) -> dict | None:
        now = time.time()

        # Player login by referee-configured name + student ID (學號)
        if path == "/api/player/login":
            name = str(body.get("name", "")).strip()
            student_id = str(body.get("pin", body.get("student_id", ""))).strip()
            if not name:
                raise ValueError("請輸入您的參賽姓名")
            if not student_id:
                raise ValueError("請輸入學號")

            matches_by_name = list(
                conn.execute(
                    "SELECT * FROM players WHERE LOWER(TRIM(name)) = LOWER(?)", (name,)
                ).fetchall()
            )
            if not matches_by_name:
                raise ValueError(f"參賽名單中找不到「{name}」，請確認姓名或聯繫裁判。")
            if len(matches_by_name) > 1:
                raise ValueError(f"名單中有多位同名選手「{name}」，請聯繫裁判協助區分姓名。")

            p = matches_by_name[0]
            if not p["player_pin"]:
                raise PermissionDenied("裁判尚未為此選手設定學號，請聯繫裁判設定後再登入。")
            if p["player_pin"].strip().lower() != student_id.lower():
                raise PermissionDenied("姓名或學號錯誤，請確認後重試或聯繫裁判。")

            token = secrets.token_hex(24)
            with AUTH_LOCK:
                PLAYER_TOKENS[token] = p["id"]
            return {
                "token": token,
                "player": {"id": p["id"], "seed": p["seed"], "name": p["name"], "club": p["club"]},
                "message": f"歡迎登入，{p['name']}！",
            }

        # Referee-only endpoints
        if path == "/api/referee/change-pin":
            self._require_referee()
            old_pin = str(body.get("old_pin", "")).strip()
            new_pin = str(body.get("new_pin", "")).strip()
            if len(new_pin) != 4 or not new_pin.isdigit():
                raise ValueError("新密碼必須為 4 位數字")
            row = conn.execute("SELECT referee_pin FROM tournaments WHERE id = 1").fetchone()
            if not row or old_pin != row["referee_pin"]:
                raise ValueError("原密碼輸入錯誤")
            conn.execute(
                "UPDATE tournaments SET referee_pin = ?, updated_at = ? WHERE id = 1",
                (new_pin, now),
            )
            return {"message": "裁判 4 位數密碼已更新"}

        if path == "/api/players/update":
            self._require_referee()
            pid = int(body.get("player_id", 0))
            name = str(body.get("name", "")).strip()
            student_id = str(body.get("student_id", body.get("pin", ""))).strip()
            p = conn.execute("SELECT * FROM players WHERE id = ?", (pid,)).fetchone()
            if not p:
                raise ValueError("找不到該選手")
            if not name:
                raise ValueError("選手姓名不可為空")
            dup = conn.execute(
                "SELECT id FROM players WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ?", (name, pid)
            ).fetchone()
            if dup:
                raise ValueError(f"名單中已有「{name}」，請使用不重複的姓名。")
            if not student_id:
                raise ValueError("請設定選手學號（登入密碼）")
            conn.execute(
                "UPDATE players SET name = ?, player_pin = ? WHERE id = ?",
                (name, student_id, pid),
            )
            # If student_id changed, revoke old active tokens so old sessions must re-login
            if student_id != p["player_pin"]:
                revoke_player_tokens(pid)
            return {"message": f"已更新「{name}」的資料與學號"}

        if path == "/api/tournament/update":
            self._require_referee()
            name = str(body.get("name", "")).strip()
            game_type = str(body.get("game_type", "9號球")).strip()
            raw_size = int(body.get("bracket_size", 64))
            table_count = int(body.get("table_count", 16))
            default_race_to = int(body.get("default_race_to", 5))

            if not name:
                raise ValueError("比賽名稱不可為空")
            if raw_size < 2 or raw_size > 64:
                raise ValueError("賽制人數需介於 2 至 64 人之間")
            rounded_up = False
            if raw_size % 2 == 1:
                bracket_size = min(64, raw_size + 1)
                rounded_up = True
            else:
                bracket_size = raw_size
            if table_count < 1 or table_count > 64:
                raise ValueError("球桌數量需介於 1 至 64 桌之間")
            if default_race_to < 1 or default_race_to > 25:
                raise ValueError("搶局數需介於 1 至 25 局之間")

            old_t = conn.execute("SELECT * FROM tournaments WHERE id = 1").fetchone()
            conn.execute(
                """
                UPDATE tournaments
                SET name = ?, game_type = ?, bracket_size = ?, table_count = ?, default_race_to = ?, updated_at = ?
                WHERE id = 1
                """,
                (name, game_type, bracket_size, table_count, default_race_to, now),
            )
            if int(old_t["table_count"]) != table_count:
                existing = {
                    r["table_number"]: dict(r)
                    for r in conn.execute("SELECT * FROM tables").fetchall()
                }
                for num in range(1, table_count + 1):
                    if num not in existing:
                        conn.execute(
                            "INSERT INTO tables (id, table_number, label, status, current_match_id) VALUES (?, ?, ?, 'available', NULL)",
                            (num, num, f"第 {num} 桌"),
                        )
                extras = conn.execute(
                    "SELECT * FROM tables WHERE table_number > ?", (table_count,)
                ).fetchall()
                for ex in extras:
                    if ex["status"] == "occupied":
                        raise ValueError(f"第 {ex['table_number']} 桌目前有比賽進行中，無法縮減桌數。")
                conn.execute("DELETE FROM tables WHERE table_number > ?", (table_count,))
            msg = (
                f"賽事設定已更新（單數 {raw_size} 人已自動進位為 {bracket_size} 人賽制）"
                if rounded_up
                else "賽事設定已更新"
            )
            return {"message": msg, "bracket_size": bracket_size}

        if path == "/api/players/custom-count":
            self._require_referee()
            raw_count = int(body.get("count", 0))
            if raw_count < 2 or raw_count > 64:
                raise ValueError("自訂比賽人數需介於 2 至 64 人之間")
            rounded_up = False
            if raw_count % 2 == 1:
                target_count = min(64, raw_count + 1)
                rounded_up = True
            else:
                target_count = raw_count

            existing = list(conn.execute("SELECT * FROM players ORDER BY seed ASC, id ASC").fetchall())
            if len(existing) > target_count:
                for extra in existing[target_count:]:
                    revoke_player_tokens(extra["id"])
                    conn.execute("DELETE FROM players WHERE id = ?", (extra["id"],))
            elif len(existing) < target_count:
                used_names = {p["name"] for p in existing}
                max_seed = existing[-1]["seed"] if existing else 0
                demo_idx = 0
                while len(existing) < target_count:
                    max_seed += 1
                    candidate = None
                    while demo_idx < len(DEFAULT_PLAYERS_64):
                        nm = DEFAULT_PLAYERS_64[demo_idx]
                        demo_idx += 1
                        if nm not in used_names:
                            candidate = nm
                            break
                    if not candidate:
                        candidate = f"參賽者{max_seed}"
                    used_names.add(candidate)
                    cur = conn.execute(
                        "INSERT INTO players (seed, name, club, player_pin) VALUES (?, ?, '', ?)",
                        (max_seed, candidate, str(1000 + max_seed)),
                    )
                    existing.append({"id": cur.lastrowid, "seed": max_seed, "name": candidate})

            conn.execute(
                "UPDATE tournaments SET bracket_size = ?, updated_at = ? WHERE id = 1",
                (target_count, now),
            )
            shuffle = bool(body.get("shuffle", False))
            generate_bracket_internal(conn, shuffle=shuffle, auto_fit=True)
            msg = (
                f"輸入為單數 {raw_count} 人，已自動進位為 {target_count} 人並產生「{target_count}人賽程表」！"
                if rounded_up
                else f"已產生「{target_count}人賽程表」（共 {target_count} 名選手）！"
            )
            return {
                "requested_count": raw_count,
                "actual_count": target_count,
                "rounded_up": rounded_up,
                "bracket_size": target_count,
                "message": msg,
            }

        if path == "/api/players/import":
            self._require_referee()
            raw_names = body.get("names", [])
            replace = bool(body.get("replace", True))
            if isinstance(raw_names, str):
                raw_lines = [line.strip() for line in raw_names.splitlines() if line.strip()]
            else:
                raw_lines = [str(n).strip() for n in raw_names if str(n).strip()]

            entries: list[tuple[str, str]] = []
            for line in raw_lines:
                # Support "姓名,學號" or "姓名\t學號" or "姓名 學號"
                if "," in line:
                    parts = [x.strip() for x in line.split(",", 1)]
                elif "\t" in line:
                    parts = [x.strip() for x in line.split("\t", 1)]
                elif " " in line:
                    parts = [x.strip() for x in line.split(None, 1)]
                else:
                    parts = [line.strip(), ""]
                if parts[0]:
                    entries.append((parts[0], parts[1] if len(parts) > 1 else ""))

            if not entries:
                raise ValueError("請至少輸入一位選手姓名")
            if len(entries) > 64:
                entries = entries[:64]

            if replace:
                conn.execute("DELETE FROM players")
                clear_all_player_tokens()
                start_seed = 1
            else:
                max_seed = conn.execute("SELECT COALESCE(MAX(seed), 0) FROM players").fetchone()[0]
                start_seed = max_seed + 1

            for idx, (name, student_id) in enumerate(entries):
                if start_seed + idx > 64:
                    break
                conn.execute(
                    "INSERT INTO players (seed, name, club, player_pin) VALUES (?, ?, '', ?)",
                    (start_seed + idx, name, student_id),
                )

            total_players = conn.execute("SELECT COUNT(*) FROM players").fetchone()[0]
            new_bracket_size = fit_bracket_size(total_players)
            conn.execute(
                "UPDATE tournaments SET bracket_size = ?, updated_at = ? WHERE id = 1",
                (new_bracket_size, now),
            )
            if bool(body.get("generate_bracket", False)) and total_players >= 2:
                generate_bracket_internal(conn, shuffle=bool(body.get("shuffle", True)), auto_fit=True)
            return {"count": len(entries), "bracket_size": new_bracket_size}

        if path == "/api/players/fill-demo":
            self._require_referee()
            count = int(body.get("count", 64))
            count = max(2, min(64, count))
            conn.execute("DELETE FROM players")
            clear_all_player_tokens()
            for idx in range(count):
                conn.execute(
                    "INSERT INTO players (seed, name, club, player_pin) VALUES (?, ?, ?, ?)",
                    (idx + 1, DEFAULT_PLAYERS_64[idx], "", str(1001 + idx)),
                )
            new_bracket_size = fit_bracket_size(count)
            conn.execute(
                "UPDATE tournaments SET bracket_size = ?, updated_at = ? WHERE id = 1",
                (new_bracket_size, now),
            )
            if bool(body.get("generate_bracket", True)):
                shuffle = bool(body.get("shuffle", True))
                generate_bracket_internal(conn, shuffle=shuffle, auto_fit=True)
            return {"count": count, "bracket_size": new_bracket_size}

        if path == "/api/players/add":
            self._require_referee()
            name = str(body.get("name", "")).strip()
            student_id = str(body.get("student_id", body.get("pin", ""))).strip()
            club = str(body.get("club", "")).strip()
            if not name:
                raise ValueError("選手姓名不可為空")
            if not student_id:
                raise ValueError("請設定該選手的學號（登入密碼）")
            dup = conn.execute(
                "SELECT id FROM players WHERE LOWER(TRIM(name)) = LOWER(?)", (name,)
            ).fetchone()
            if dup:
                raise ValueError(f"名單中已有「{name}」，請使用不重複的姓名以供選手登入辨識。")
            total = conn.execute("SELECT COUNT(*) FROM players").fetchone()[0]
            if total >= 64:
                raise ValueError("目前最多支援 64 名選手")
            max_seed = conn.execute("SELECT COALESCE(MAX(seed), 0) FROM players").fetchone()[0]
            conn.execute(
                "INSERT INTO players (seed, name, club, player_pin) VALUES (?, ?, ?, ?)",
                (max_seed + 1, name, club, student_id),
            )
            return {"message": f"已新增選手「{name}」（學號：{student_id}）"}

        if path == "/api/players/delete":
            self._require_referee()
            pid = int(body.get("player_id", 0))
            res = delete_player_anytime_internal(conn, pid)
            msg = f"已從後台移除選手「{res['deleted_name']}」"
            if res["walkovers"]:
                msg += f"（{res['walkovers']} 場進行中/待戰對決已自動讓對手晉級）"
            return {"message": msg, **res}

        if path == "/api/bracket/generate":
            self._require_referee()
            shuffle = bool(body.get("shuffle", True))
            auto_fit = bool(body.get("auto_fit", True))
            generate_bracket_internal(conn, shuffle=shuffle, auto_fit=auto_fit)
            return {"message": "賽程已產生"}

        if path == "/api/matches/assign-table":
            self._require_referee()
            match_id = int(body.get("match_id", 0))
            table_id = body.get("table_id")
            m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
            if not m:
                raise ValueError("找不到該場次")
            if m["status"] in ("pending_opponent_confirm", "submitted", "completed"):
                raise ValueError("已進入結果確認或完賽之場次無法重新指派球桌")
            if m["player1_id"] is None or m["player2_id"] is None:
                raise ValueError("雙方選手尚未確定，無法派桌")

            if m["table_id"] is not None:
                conn.execute(
                    "UPDATE tables SET status = 'available', current_match_id = NULL WHERE id = ?",
                    (m["table_id"],),
                )

            if table_id is None or table_id == "":
                conn.execute(
                    """
                    UPDATE matches
                    SET table_id = NULL, status = 'pending_table', p1_confirmed = 0, p2_confirmed = 0, updated_at = ?
                    WHERE id = ?
                    """,
                    (now, match_id),
                )
                return {"message": "已取消派桌"}

            table_id = int(table_id)
            tbl = conn.execute("SELECT * FROM tables WHERE id = ?", (table_id,)).fetchone()
            if not tbl:
                raise ValueError("找不到指定球桌")
            if tbl["status"] == "occupied" and tbl["current_match_id"] != match_id:
                raise ValueError(f"{tbl['label']} 目前已有其他比賽正在進行")
            if tbl["status"] == "maintenance":
                raise ValueError(f"{tbl['label']} 目前維護中")

            conn.execute(
                "UPDATE tables SET status = 'occupied', current_match_id = ? WHERE id = ?",
                (match_id, table_id),
            )
            new_status = m["status"] if m["status"] == "in_progress" else "waiting_confirm"
            conn.execute(
                "UPDATE matches SET table_id = ?, status = ?, updated_at = ? WHERE id = ?",
                (table_id, new_status, now, match_id),
            )
            return {"message": f"已指派至 {tbl['label']}"}

        if path == "/api/tables/auto-assign":
            self._require_referee()
            avail_tables = list(
                conn.execute(
                    "SELECT * FROM tables WHERE status = 'available' ORDER BY table_number ASC"
                ).fetchall()
            )
            ready_matches = list(
                conn.execute(
                    """
                    SELECT * FROM matches
                    WHERE status = 'pending_table' AND player1_id IS NOT NULL AND player2_id IS NOT NULL
                    ORDER BY round_num ASC, match_index ASC
                    """
                ).fetchall()
            )
            assigned = 0
            for tbl, m in zip(avail_tables, ready_matches):
                conn.execute(
                    "UPDATE tables SET status = 'occupied', current_match_id = ? WHERE id = ?",
                    (m["id"], tbl["id"]),
                )
                conn.execute(
                    "UPDATE matches SET table_id = ?, status = 'waiting_confirm', updated_at = ? WHERE id = ?",
                    (tbl["id"], now, m["id"]),
                )
                assigned += 1
            return {"assigned": assigned}

        if path == "/api/tables/toggle-maintenance":
            self._require_referee()
            table_id = int(body.get("table_id", 0))
            tbl = conn.execute("SELECT * FROM tables WHERE id = ?", (table_id,)).fetchone()
            if not tbl:
                raise ValueError("找不到球桌")
            if tbl["status"] == "occupied":
                raise ValueError("使用中的球桌無法切換維護狀態")
            new_st = "maintenance" if tbl["status"] == "available" else "available"
            conn.execute("UPDATE tables SET status = ? WHERE id = ?", (new_st, table_id))
            return None

        if path == "/api/matches/referee-start":
            self._require_referee()
            match_id = int(body.get("match_id", 0))
            m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
            if not m:
                raise ValueError("找不到場次")
            if m["table_id"] is None:
                raise ValueError("請先為此場次指派球桌")
            conn.execute(
                """
                UPDATE matches
                SET p1_confirmed = 1, p2_confirmed = 1, status = 'in_progress', updated_at = ?
                WHERE id = ?
                """,
                (now, match_id),
            )
            return None

        if path == "/api/matches/verify":
            self._require_referee()
            match_id = int(body.get("match_id", 0))
            action = str(body.get("action", "approve"))
            m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
            if not m:
                raise ValueError("找不到場次")

            if action == "reject":
                if m["status"] != "submitted":
                    raise ValueError("只有待審核場次可退回")
                conn.execute(
                    """
                    UPDATE matches
                    SET status = 'in_progress', winner_id = NULL, result_proposer_id = NULL,
                        dispute_notice = '裁判已退回比分，請雙方重新核對。',
                        submitted_by = '', submitted_at = NULL, updated_at = ?
                    WHERE id = ?
                    """,
                    (now, match_id),
                )
                return {"message": "已退回雙方繼續比賽/修正比分"}

            if action in ("approve", "referee_complete"):
                s1 = int(body.get("score1", m["score1"]))
                s2 = int(body.get("score2", m["score2"]))
                if s1 == s2:
                    raise ValueError("比分不可平手，請指定明確勝方分數")
                if m["player1_id"] is None or m["player2_id"] is None:
                    raise ValueError("場次缺少參賽者")
                winner_id = m["player1_id"] if s1 > s2 else m["player2_id"]

                conn.execute(
                    """
                    UPDATE matches
                    SET score1 = ?, score2 = ?, winner_id = ?, status = 'completed',
                        p1_confirmed = 1, p2_confirmed = 1,
                        result_proposer_id = NULL, dispute_notice = '',
                        submitted_by = CASE WHEN submitted_by = '' THEN '裁判直接登錄' ELSE submitted_by END,
                        submitted_at = COALESCE(submitted_at, ?),
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (s1, s2, winner_id, now, now, match_id),
                )

                if m["table_id"] is not None:
                    conn.execute(
                        "UPDATE tables SET status = 'available', current_match_id = NULL WHERE id = ?",
                        (m["table_id"],),
                    )

                advance_winner_internal(conn, match_id)

                if m["next_match_id"] is None:
                    conn.execute(
                        "UPDATE tournaments SET status = 'completed', updated_at = ? WHERE id = 1",
                        (now,),
                    )
                return {"message": "已核准結果並讓勝者晉級"}

            raise ValueError("未知的審核動作")

        if path == "/api/matches/update-race":
            self._require_referee()
            match_id = int(body.get("match_id", 0))
            race_to = int(body.get("race_to", 5))
            if race_to < 1 or race_to > 25:
                raise ValueError("搶局數需介於 1 至 25 局之間")
            conn.execute(
                "UPDATE matches SET race_to = ?, updated_at = ? WHERE id = ?",
                (race_to, now, match_id),
            )
            return None

        # Authenticated player endpoints (verified via X-Player-Token!)
        if path == "/api/matches/confirm":
            match_id = int(body.get("match_id", 0))
            req_pid = int(body.get("player_id", 0))
            player_id = self._require_player(req_pid)
            m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
            if not m:
                raise ValueError("找不到場次")
            if m["status"] not in ("waiting_confirm", "in_progress"):
                raise ValueError("此場次尚未派桌或已結束")

            if m["player1_id"] == player_id:
                p1_conf = 1
                p2_conf = m["p2_confirmed"]
            elif m["player2_id"] == player_id:
                p1_conf = m["p1_confirmed"]
                p2_conf = 1
            else:
                raise ValueError("您不是本場次的參賽選手")

            new_status = "in_progress" if (p1_conf and p2_conf) else "waiting_confirm"
            conn.execute(
                """
                UPDATE matches
                SET p1_confirmed = ?, p2_confirmed = ?, status = ?, updated_at = ?
                WHERE id = ?
                """,
                (p1_conf, p2_conf, new_status, now, match_id),
            )
            return {"both_confirmed": bool(p1_conf and p2_conf)}

        if path == "/api/matches/score":
            match_id = int(body.get("match_id", 0))
            actor = str(body.get("actor", "player"))
            m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
            if not m:
                raise ValueError("找不到場次")

            if actor == "referee":
                self._require_referee()
            else:
                authed_pid = self._require_player()
                if authed_pid not in (m["player1_id"], m["player2_id"]):
                    raise PermissionDenied("您不是本場次的參賽選手，無權修改他人比賽比分！")
                if m["status"] != "in_progress":
                    raise ValueError("目前狀態無法調整比分（需在雙方開賽且未送出確認時計分）")

            if actor == "referee" and m["status"] == "completed":
                raise ValueError("已核准晉級的場次無法直接修改")

            race_to = int(m["race_to"])
            if "delta" in body and "slot" in body:
                slot = int(body["slot"])
                delta = int(body["delta"])
                s1 = m["score1"]
                s2 = m["score2"]
                if slot == 1:
                    s1 = max(0, min(race_to, s1 + delta))
                elif slot == 2:
                    s2 = max(0, min(race_to, s2 + delta))
                else:
                    raise ValueError("無效的選手欄位")
            else:
                s1 = max(0, min(99, int(body.get("score1", m["score1"]))))
                s2 = max(0, min(99, int(body.get("score2", m["score2"]))))

            conn.execute(
                "UPDATE matches SET score1 = ?, score2 = ?, dispute_notice = '', updated_at = ? WHERE id = ?",
                (s1, s2, now, match_id),
            )
            return {"score1": s1, "score2": s2}

        if path == "/api/matches/submit":
            match_id = int(body.get("match_id", 0))
            req_pid = int(body.get("player_id", 0))
            player_id = self._require_player(req_pid)
            m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
            if not m:
                raise ValueError("找不到場次")
            if player_id not in (m["player1_id"], m["player2_id"]):
                raise ValueError("您不是本場次的參賽選手")
            if m["status"] != "in_progress":
                raise ValueError("目前並非比賽進行中狀態，無法送出確認")
            if m["score1"] == m["score2"]:
                raise ValueError("比分平手無法決定勝方，請確認比分後再送出。")

            force_early = bool(body.get("force_early", False))
            if not force_early and max(m["score1"], m["score2"]) < int(m["race_to"]):
                raise ValueError(f"尚未有選手達到搶 {m['race_to']} 局門檻，若為棄賽或提前結束請勾選提前回傳。")

            conn.execute(
                """
                UPDATE matches
                SET status = 'pending_opponent_confirm', result_proposer_id = ?, dispute_notice = '', updated_at = ?
                WHERE id = ?
                """,
                (player_id, now, match_id),
            )
            return {
                "status": "pending_opponent_confirm",
                "message": "已送出結果給對手確認，需對手點擊「確認無誤」後才會回傳給裁判。",
            }

        if path == "/api/matches/respond-result":
            match_id = int(body.get("match_id", 0))
            req_pid = int(body.get("player_id", 0))
            player_id = self._require_player(req_pid)
            decision = str(body.get("decision", "")).strip()
            m = conn.execute("SELECT * FROM matches WHERE id = ?", (match_id,)).fetchone()
            if not m:
                raise ValueError("找不到場次")
            if m["status"] != "pending_opponent_confirm":
                raise ValueError("此場次目前不在等待對手確認結果的狀態")
            if player_id not in (m["player1_id"], m["player2_id"]):
                raise ValueError("您不是本場次的參賽選手")

            proposer_id = m["result_proposer_id"]
            if decision == "cancel":
                if player_id != proposer_id:
                    raise ValueError("只有送出方可以取消等待")
                conn.execute(
                    """
                    UPDATE matches
                    SET status = 'in_progress', result_proposer_id = NULL, updated_at = ?
                    WHERE id = ?
                    """,
                    (now, match_id),
                )
                return {"status": "in_progress", "message": "已取消送出，回到記分板"}

            if player_id == proposer_id:
                raise ValueError("請等待對手點選「確認無誤」或「比分有誤」")

            proposer = conn.execute("SELECT name FROM players WHERE id = ?", (proposer_id,)).fetchone()
            opponent = conn.execute("SELECT name FROM players WHERE id = ?", (player_id,)).fetchone()
            p_name = proposer["name"] if proposer else "選手"
            o_name = opponent["name"] if opponent else "對手"

            if decision == "accept":
                if m["score1"] == m["score2"]:
                    raise ValueError("比分平手無法送出給裁判")
                winner_id = m["player1_id"] if m["score1"] > m["score2"] else m["player2_id"]
                conn.execute(
                    """
                    UPDATE matches
                    SET status = 'submitted', winner_id = ?,
                        submitted_by = ?, submitted_at = ?, dispute_notice = '', updated_at = ?
                    WHERE id = ?
                    """,
                    (winner_id, f"{p_name}（經 {o_name} 確認無誤）", now, now, match_id),
                )
                return {"status": "submitted", "message": "雙方已確認無誤，結果已正式回傳給裁判！"}

            if decision == "dispute":
                notice = f"對手「{o_name}」點選了【比分有誤】，結果尚未送出至裁判，請雙方重新核對並調整比分。"
                conn.execute(
                    """
                    UPDATE matches
                    SET status = 'in_progress', result_proposer_id = NULL, winner_id = NULL,
                        dispute_notice = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (notice, now, match_id),
                )
                return {"status": "in_progress", "message": "已通知對手比分有誤，雙方回到記分板重新核對！"}

            raise ValueError("無效的確認操作")

        raise ValueError(f"未知的 API 路徑: {path}")


class TournamentHTTPServer(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    init_db()
    port = int(os.environ.get("PORT", sys.argv[1] if len(sys.argv) > 1 else 8000))
    server = TournamentHTTPServer(("0.0.0.0", port), TournamentHandler)
    ips = get_lan_ips()
    print("撞球比賽系統伺服器已啟動:", flush=True)
    print(f"  本機網址: http://localhost:{port}", flush=True)
    for ip in ips:
        print(f"  區網連線: http://{ip}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n伺服器已關閉。", flush=True)
        server.server_close()


if __name__ == "__main__":
    main()
