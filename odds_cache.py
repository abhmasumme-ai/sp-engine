"""
Background odds prefetcher — Entity/Melbet odds আগেই cache করে রাখে।

Worker-এর প্রতি fetch-এ 150-450ms বাঁচায়।
Staleness guard: 1s-এর বেশি পুরোনো হলে worker নিজেই fresh fetch করবে।
"""
import asyncio
import re
import time


def _extract_melbet_over(params_set):
    """params_set থেকে Melbet over number বের করে (int) বা None।"""
    for p in params_set:
        ps = str(p).strip().lower()
        # "over N" form (N পূর্ণসংখ্যা হতে হবে, দশমিক নয়)
        m = re.search(r"over\s+(\d+)(?!\.)", ps)
        if m:
            try:
                n = int(m.group(1))
                if 0 < n < 100:
                    return n
            except ValueError:
                pass
        # Pure integer form (কোনো দশমিক নেই)
        if "." not in ps and ps.isdigit():
            n = int(ps)
            if 0 < n < 100:
                return n
    return None


def _build_index(engine, data):
    """Single-pass index build — find_market এড়িয়ে দ্রুত।"""
    out = {}
    if not data or "subGamesForMainGame" not in data:
        return out

    over_types = engine._candidate_over_types()
    under_types = engine._candidate_under_types()
    wicket_types = engine._candidate_wicket_under_types()

    for sg in data["subGamesForMainGame"]:
        sg_name = sg.get("subGameName", "") or ""
        sg_kinds = engine._infer_group_kind(sg_name)
        game_id = sg.get("id")

        for grp in sg.get("eventGroups", []):
            for ev in engine._iter_events(grp.get("events", [])):
                ev_type = ev.get("type")
                if ev_type is None:
                    continue

                is_wicket_type = ev_type in wicket_types and sg_kinds["is_wicket"]
                is_over_type = ev_type in over_types
                is_under_type = ev_type in under_types

                if not (is_wicket_type or is_over_type or is_under_type):
                    continue

                params = engine._param_strings(ev)

                # --- Wicket 1.5 Under ---
                if is_wicket_type and "wicket|under|1.5" not in out:
                    if engine._match_param(params, "1.5"):
                        out["wicket|under|1.5"] = {
                            "game_id": game_id, "type": ev_type,
                            "param": ev.get("parameter"), "coef": ev.get("cf"),
                            "player_id": ev.get("playerId", 0),
                            "params": sorted(params), "subgame": sg_name,
                        }

                # --- Over/Under markets with over number ---
                if is_over_type or is_under_type:
                    melbet_over = _extract_melbet_over(params)
                    if melbet_over is None:
                        continue
                    x_minus_1 = melbet_over - 1

                    if is_over_type:
                        key = f"four|over|3.5|{x_minus_1}"
                        if key not in out and engine._match_param(params, "3.5"):
                            out[key] = {
                                "game_id": game_id, "type": ev_type,
                                "param": ev.get("parameter"), "coef": ev.get("cf"),
                                "player_id": ev.get("playerId", 0),
                                "params": sorted(params), "subgame": sg_name,
                            }

                    if is_under_type:
                        key = f"dot|under|0.5|{x_minus_1}"
                        if key not in out and engine._match_param(params, "0.5"):
                            out[key] = {
                                "game_id": game_id, "type": ev_type,
                                "param": ev.get("parameter"), "coef": ev.get("cf"),
                                "player_id": ev.get("playerId", 0),
                                "params": sorted(params), "subgame": sg_name,
                            }

    return out


class OddsCache:
    REFRESH_INTERVAL = 0.8   # সেকেন্ড
    MAX_AGE = 1.0            # cache staleness limit

    def __init__(self):
        self._data: dict[str, dict] = {}
        self._ts: dict[str, float] = {}
        self._markets: dict[str, dict] = {}
        self._tasks: dict[str, asyncio.Task] = {}
        self._engines: dict[str, object] = {}

    # ---------- lifecycle ----------
    def start(self, match_id: str, engine, interval: float = None):
        if not match_id or engine is None:
            return
        if match_id in self._tasks and not self._tasks[match_id].done():
            return
        self._engines[match_id] = engine
        self._tasks[match_id] = asyncio.create_task(
            self._loop(match_id, interval or self.REFRESH_INTERVAL)
        )
        print(f"[odds-cache] started for match {match_id}")

    def stop(self, match_id: str):
        t = self._tasks.pop(match_id, None)
        if t:
            t.cancel()
        self._data.pop(match_id, None)
        self._ts.pop(match_id, None)
        self._markets.pop(match_id, None)
        self._engines.pop(match_id, None)
        print(f"[odds-cache] stopped for match {match_id}")

    def stop_all(self):
        for mid in list(self._tasks.keys()):
            self.stop(mid)

    # ---------- lookups ----------
    def get_market(self, match_id: str, key: str):
        """Pre-indexed market — 0ms। Stale হলে None।"""
        ts = self._ts.get(match_id, 0)
        if time.time() - ts > self.MAX_AGE:
            return None
        return self._markets.get(match_id, {}).get(key)

    def get_data(self, match_id: str):
        """Raw game_events data (batsman find_market-এর জন্য)।"""
        ts = self._ts.get(match_id, 0)
        if time.time() - ts > self.MAX_AGE * 3:  # batsman-এ বেশি tolerant
            return None
        return self._data.get(match_id)

    def is_ready(self, match_id: str) -> bool:
        return self.get_data(match_id) is not None

    # ---------- background loop ----------
    async def _loop(self, match_id: str, interval: float):
        engine = self._engines.get(match_id)
        if not engine:
            return
        while True:
            try:
                data = await engine.get_latest_odds(match_id)
                if data:
                    self._data[match_id] = data
                    self._ts[match_id] = time.time()
                    try:
                        self._markets[match_id] = _build_index(engine, data)
                    except Exception as e:
                        print(f"[odds-cache] index build error: {type(e).__name__}: {e}")
                        self._markets[match_id] = {}
            except asyncio.CancelledError:
                raise
            except Exception as e:
                print(f"[odds-cache] {match_id} refresh error: {type(e).__name__}: {e}")
            await asyncio.sleep(interval)


odds_cache = OddsCache()
