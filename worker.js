// 실시간 롤 현황 — Cloudflare Worker + Durable Object
//   cron(1분마다)  Riot API로 선수들의 '게임 중' 여부를 조회해 저장
//   GET /           현황 페이지
//   GET /api/status 마지막으로 조회한 상태(JSON)
//   GET /api/live   치지직 채널(한화생명관전)의 라이브 여부·제목·시청자·팔로워(JSON)
// 쓰는 값: 비밀 RIOT_API_KEY, 변수 PLATFORM/REGION(wrangler.toml), 선수 목록 players.json
import PAGE from "./index.html";
import PLAYERS from "./players.json";

const QUEUES = {
  420: "솔랭", 440: "자유랭크", 400: "일반", 430: "일반", 490: "빠른 대전",
  450: "칼바람 나락", 2400: "칼바람 아수라장", 1700: "아레나", 1710: "아레나", 900: "URF", 1900: "URF",
};
const MAX_PLAYERS = 12;           // 무료 플랜의 요청 수 제한(1회 실행당 50건) 안에서 돌리기 위한 상한
const CHAMPS_MAX_AGE_MS = 3 * 24 * 3600 * 1000;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

// ---- 치지직 라이브 현황 (한화생명관전 채널) ----
const CHZZK_ID = "3a0e5645ac3bbefdff1ebb11bc0c73ec";
const CHZZK_HEADERS = { "user-agent": "Mozilla/5.0 (compatible; lol-status-site)", accept: "application/json" };

async function chzzkGet(path, ttl) {
  const r = await fetch(`https://api.chzzk.naver.com${path}`, {
    headers: CHZZK_HEADERS,
    cf: { cacheTtl: ttl, cacheEverything: true },   // 방문자가 많아도 치지직에는 짧게 캐시해서 요청
  });
  if (!r.ok) throw new Error(`chzzk ${r.status}`);
  return (await r.json()).content || {};
}

async function chzzkLive() {
  const [ch, st] = await Promise.allSettled([
    chzzkGet(`/service/v1/channels/${CHZZK_ID}`, 60),              // 프로필 사진, 팔로워 수
    chzzkGet(`/polling/v2/channels/${CHZZK_ID}/live-status`, 15),  // 방송 제목, 시청자 수, OPEN/CLOSE
  ]);
  if (ch.status !== "fulfilled" && st.status !== "fulfilled") return null;
  const c = ch.value || {}, s = st.value || {};
  const live = s.status === "OPEN";
  return {
    id: CHZZK_ID,
    name: c.channelName || "",
    image: c.channelImageUrl || "",
    followers: typeof c.followerCount === "number" ? c.followerCount : null,
    live,
    title: live ? (s.liveTitle || "") : "",
    viewers: live ? (s.concurrentUserCount ?? 0) : 0,
  };
}

export function describeGame(game, champs, now = Date.now()) {
  const mode = QUEUES[game.gameQueueConfigId] || "게임";
  return {
    state: "ingame",
    label: `${mode} 게임 중`,
    champion: game._champion || "",
    minutes: game.gameStartTime ? Math.max(0, Math.floor((now - game.gameStartTime) / 60000)) : null,
  };
}

async function riot(fetchFn, url, key) {
  const r = await fetchFn(url, { headers: { "X-Riot-Token": key } });
  return r;
}

// 한 번의 조회. 저장소(store: get/put)와 fetch를 받아 테스트할 수 있게 분리했습니다.
export async function poll(env, store, fetchFn = fetch, now = Date.now()) {
  const players = (PLAYERS || []).slice(0, MAX_PLAYERS);
  const prev = (await store.get("status")) || { players: [] };
  const puuids = (await store.get("puuids")) || {};
  let champs = await store.get("champs");
  let degraded = false;

  if (!champs || now - champs.at > CHAMPS_MAX_AGE_MS) {
    try {
      const vers = await (await fetchFn("https://ddragon.leagueoflegends.com/api/versions.json")).json();
      const data = await (await fetchFn(`https://ddragon.leagueoflegends.com/cdn/${vers[0]}/data/ko_KR/champion.json`)).json();
      const map = {};
      for (const c of Object.values(data.data)) map[c.key] = c.name;
      champs = { at: now, map };
      await store.put("champs", champs);
    } catch { champs = champs || { at: 0, map: {} }; }
  }

  const out = [];
  for (const p of players) {
    const name = String(p.name || "").trim();
    const riotId = String(p.riotId || "");
    const before = prev.players.find((x) => x.name === name);
    const keep = (extra = {}) => out.push({ ...(before || { name, state: "idle", label: "확인 중" }), name, ...extra });
    if (!name || !riotId.includes("#")) continue;

    try {
      if (!puuids[riotId]) {
        const [gn, tag] = riotId.split("#");
        const r = await riot(fetchFn, `https://${env.REGION}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gn)}/${encodeURIComponent(tag)}`, env.RIOT_API_KEY);
        if (r.status === 401 || r.status === 403) { degraded = true; keep(); continue; }
        if (!r.ok) { keep({ state: "error", label: "확인 중" }); continue; }
        puuids[riotId] = (await r.json()).puuid;
      }
      const r = await riot(fetchFn, `https://${env.PLATFORM}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${puuids[riotId]}`, env.RIOT_API_KEY);
      if (r.status === 404) { out.push({ name, state: "idle", label: "게임 중 아님" }); continue; }
      if (r.status === 401 || r.status === 403) { degraded = true; keep(); continue; }
      if (!r.ok) { keep(); continue; }          // 429 등: 이전 상태 유지
      const game = await r.json();
      const me = (game.participants || []).find((x) => x.puuid === puuids[riotId]);
      game._champion = me ? champs.map[String(me.championId)] || "" : "";
      out.push({ name, ...describeGame(game, champs, now) });
    } catch { keep(); }
  }

  await store.put("puuids", puuids);
  const status = { updated: now, degraded, players: out };
  await store.put("status", status);
  return status;
}

export class StatusStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  async fetch(request) {
    if (request.method === "POST") {             // Worker의 cron에서만 부르는 내부 경로
      return json(await poll(this.env, this.state.storage));
    }
    const status = await this.state.storage.get("status");
    return status ? json(status) : json({ error: "no data" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    if (pathname === "/") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    }
    if (pathname === "/api/live") {
      const d = await chzzkLive().catch(() => null);
      return new Response(JSON.stringify(d || { error: "unavailable" }), {
        status: d ? 200 : 502,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": d ? "public, max-age=15" : "no-store" },
      });
    }
    if (pathname === "/api/status") return env.STATUS.get(env.STATUS.idFromName("main")).fetch(request);
    return json({ error: "not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.STATUS.get(env.STATUS.idFromName("main")).fetch("https://do/poll", { method: "POST" }));
  },
};
