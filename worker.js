// 실시간 롤 현황 — Cloudflare Worker + Durable Object
//   cron(1분마다)  Riot API로 선수들의 '게임 중' 여부를 조회해 저장
//   GET /           현황 페이지
//   GET /api/status 마지막으로 조회한 상태(JSON)
//   GET /api/live   치지직 채널(한화생명관전)의 라이브 여부·제목·시청자·팔로워(JSON)
//   티어·점수·최근 10게임은 요청 제한을 넘지 않게 여러 번의 cron에 나눠서 채웁니다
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
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" },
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

// ---- 티어·점수·최근 10게임 ----
const PROFILES_PER_RUN = 5;   // 1회에 티어·경기 목록을 새로 받는 선수 수 (선수 5명 전원을 매분 갱신. 1회 요청 수 최대 약 30건, Riot 한도 2분 100건 이내)
const MATCHES_PER_RUN = 10;   // 1회에 받는 경기 상세 수 (개발용 키 제한: 1초 20건, 2분 100건)
const HISTORY = 10;

async function updateProfiles(env, profiles, targets, fetchFn, now) {
  const get = async (url) => {
    const r = await riot(fetchFn, url, env.RIOT_API_KEY);
    if (r.status === 429 || r.status === 401 || r.status === 403) throw new Error(`stop ${r.status}`);
    return r;
  };
  const platform = `https://${env.PLATFORM}.api.riotgames.com`;
  const region = `https://${env.REGION}.api.riotgames.com`;

  // 가장 오래전에 갱신한 선수부터
  const stale = [...targets].sort((a, b) => (profiles[a]?.at || 0) - (profiles[b]?.at || 0)).slice(0, PROFILES_PER_RUN);
  for (const puuid of stale) {
    const p = (profiles[puuid] ||= { at: 0, rank: null, ids: [], games: {} });
    const lr = await get(`${platform}/lol/league/v4/entries/by-puuid/${puuid}`);
    if (lr.ok) {
      const solo = (await lr.json()).find((e) => e.queueType === "RANKED_SOLO_5x5");
      p.rank = solo ? { tier: solo.tier, division: solo.rank, lp: solo.leaguePoints, wins: solo.wins, losses: solo.losses } : { tier: "UNRANKED" };
    }
    const ir = await get(`${region}/lol/match/v5/matches/by-puuid/${puuid}/ids?start=0&count=${HISTORY}`);
    if (ir.ok) {
      p.ids = await ir.json();
      p.games = Object.fromEntries(Object.entries(p.games).filter(([id]) => p.ids.includes(id)));
    }
    p.at = now;
  }

  // 아직 없는 경기를 선수들에게 고르게, 최신 것부터
  const queue = [];
  for (let i = 0; i < HISTORY; i++) {
    for (const puuid of targets) {
      const id = profiles[puuid]?.ids[i];
      if (id && !(id in profiles[puuid].games) && !queue.includes(id)) queue.push(id);
    }
  }
  for (const id of queue.slice(0, MATCHES_PER_RUN)) {
    const r = await get(`${region}/lol/match/v5/matches/${id}`);
    if (!r.ok && r.status !== 404) continue;
    const info = r.ok ? (await r.json()).info : null;
    for (const puuid of targets) {             // 같이 한 경기는 한 번의 요청으로 함께 채움
      const p = profiles[puuid];
      if (!p?.ids.includes(id)) continue;
      const me = info?.participants.find((x) => x.puuid === puuid);
      p.games[id] = me
        ? { c: me.championId, w: me.win, r: me.gameEndedInEarlySurrender && info.gameDuration < 300, k: me.kills, d: me.deaths, a: me.assists }
        : null;
    }
  }
}

const champImage = (champs, id) =>
  champs.img?.[String(id)] ? `https://ddragon.leagueoflegends.com/cdn/${champs.ver}/img/champion/${champs.img[String(id)]}.png` : "";

// ---- 서버 등수 (마스터 이상) ----
// 챌린저·그랜드마스터·마스터 명단 전체를 받아 'LP별 인원수'만 저장하고, 내 LP보다 높은 사람 수 + 1 을 등수로 씁니다.
// 1회 요청 수 3건, LADDER_MAX_AGE_MS 마다만 새로 받습니다.
const LADDER_MAX_AGE_MS = 5 * 60 * 1000;
const HIGH_TIERS = ["MASTER", "GRANDMASTER", "CHALLENGER"];

async function updateLadder(env, store, profiles, fetchFn, now) {
  const needed = Object.values(profiles).some((p) => HIGH_TIERS.includes(p?.rank?.tier));
  if (!needed) return null;
  const old = await store.get("ladder");
  if (old && now - old.at < LADDER_MAX_AGE_MS) return old;
  try {
    const counts = {};
    for (const q of ["challengerleagues", "grandmasterleagues", "masterleagues"]) {
      const r = await riot(fetchFn, `https://${env.PLATFORM}.api.riotgames.com/lol/league/v4/${q}/by-queue/RANKED_SOLO_5x5`, env.RIOT_API_KEY);
      if (!r.ok) throw new Error(`ladder ${r.status}`);
      for (const e of (await r.json()).entries || []) counts[e.leaguePoints] = (counts[e.leaguePoints] || 0) + 1;
    }
    const ladder = { at: now, counts };
    await store.put("ladder", ladder);
    return ladder;
  } catch (e) { console.log("ladder", String(e)); return old || null; }   // 실패하면 이전 값을 그대로 씀
}

function placeOf(rank, ladder) {
  if (!ladder || !rank || !HIGH_TIERS.includes(rank.tier)) return null;
  const lps = Object.keys(ladder.counts).map(Number);
  if (!lps.length || rank.lp < Math.min(...lps)) return null;   // 받은 명단 맨 아래보다도 낮으면 명단 밖이라 등수를 알 수 없음
  let above = 0;
  for (const [lp, n] of Object.entries(ladder.counts)) if (Number(lp) > rank.lp) above += n;
  return above + 1;
}

function profileView(p, champs, ladder) {
  const recent = (p?.ids || []).map((id) => p.games[id]).filter(Boolean).map((g) => ({
    name: champs.map[String(g.c)] || "",
    image: champImage(champs, g.c),
    win: g.w, remake: g.r, k: g.k, d: g.d, a: g.a,
  }));
  return { rank: p?.rank ? { ...p.rank, place: placeOf(p.rank, ladder) } : null, recent };
}

export function describeGame(game, champs, now = Date.now()) {
  const mode = QUEUES[game.gameQueueConfigId] || "게임";
  return {
    state: "ingame",
    label: `${mode} 게임 중`,
    champion: game._champion || "",
    championImage: game._championImage || "",   // 지금 하고 있는 챔피언 초상화
    minutes: game.gameStartTime ? Math.max(0, Math.floor((now - game.gameStartTime) / 60000)) : null,
    startedAt: game.gameStartTime || null,   // 페이지에서 00:00 타이머를 초 단위로 돌리는 데 씀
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

  if (!champs || !champs.img || now - champs.at > CHAMPS_MAX_AGE_MS) {
    try {
      const vers = await (await fetchFn("https://ddragon.leagueoflegends.com/api/versions.json")).json();
      const data = await (await fetchFn(`https://ddragon.leagueoflegends.com/cdn/${vers[0]}/data/ko_KR/champion.json`)).json();
      const map = {};
      const img = {};
      for (const c of Object.values(data.data)) { map[c.key] = c.name; img[c.key] = c.id; }
      champs = { at: now, ver: vers[0], map, img };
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
        if (!r.ok) console.log("riot account", riotId, r.status, await r.clone().text());
        if (!r.ok) { keep({ state: "error", label: "확인 중" }); continue; }
        puuids[riotId] = (await r.json()).puuid;
      }
      const r = await riot(fetchFn, `https://${env.PLATFORM}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${puuids[riotId]}`, env.RIOT_API_KEY);
      if (r.status === 404) { out.push({ name, state: "idle", label: "게임 중 아님" }); continue; }
      if (r.status === 401 || r.status === 403) { degraded = true; keep(); continue; }
      if (!r.ok) console.log("riot spectator", riotId, r.status);
      // 400: 다른 앱의 키로 저장한 puuid일 수 있음. 지우면 다음 실행에서 다시 조회
      if (r.status === 400) { delete puuids[riotId]; keep(); continue; }
      if (!r.ok) { keep(); continue; }          // 429 등: 이전 상태 유지
      const game = await r.json();
      const me = (game.participants || []).find((x) => x.puuid === puuids[riotId]);
      game._champion = me ? champs.map[String(me.championId)] || "" : "";
      game._championImage = me ? champImage(champs, me.championId) : "";
      out.push({ name, ...describeGame(game, champs, now) });
    } catch { keep(); }
  }

  await store.put("puuids", puuids);

  const profiles = (await store.get("profiles")) || {};
  const puuidOf = (name) => puuids[players.find((p) => String(p.name || "").trim() === name)?.riotId];
  for (const x of out) {                      // 방금 게임이 끝난 선수는 먼저 갱신
    const id = puuidOf(x.name);
    if (x.state === "idle" && profiles[id] && prev.players.find((b) => b.name === x.name)?.state === "ingame") profiles[id].at = 0;
  }
  if (!degraded) {
    try { await updateProfiles(env, profiles, out.map((x) => puuidOf(x.name)).filter(Boolean), fetchFn, now); }
    catch { /* 제한에 걸리면 다음 실행에서 이어서 */ }
    await store.put("profiles", profiles);
  }
  const ladder = degraded ? null : await updateLadder(env, store, profiles, fetchFn, now);
  const rows = out.map((x) => ({
    ...x,
    position: players.find((p) => String(p.name || "").trim() === x.name)?.position || "",
    ...profileView(profiles[puuidOf(x.name)], champs, ladder),
  }));
  const status = { updated: now, degraded, players: rows };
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
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": d ? "public, max-age=15" : "no-store", "access-control-allow-origin": "*" },
      });
    }
    if (pathname === "/api/status") return env.STATUS.get(env.STATUS.idFromName("main")).fetch(request);
    return json({ error: "not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.STATUS.get(env.STATUS.idFromName("main")).fetch("https://do/poll", { method: "POST" }));
  },
};
