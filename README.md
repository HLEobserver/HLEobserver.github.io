# 실시간 롤 현황 사이트

등록한 선수들이 지금 게임 중인지(모드, 챔피언, 진행 시간)를 보여주는 공개 사이트입니다.
Cloudflare Worker가 1분마다 Riot API(Account-V1, Spectator-V5)로 직접 조회하므로 별도 프로그램이 필요 없습니다.
무료 Cloudflare 계정으로 운영할 수 있습니다.

## 배포

Node.js 18 이상이 필요합니다. 이 폴더에서:

```powershell
copy players.example.json players.json     # 선수 명단 (아래 설명대로 수정)
npx wrangler login
npx wrangler deploy
npx wrangler secret put RIOT_API_KEY       # Riot API 키 입력
```

`wrangler deploy` 끝에 `https://lol-status-site.<내계정>.workers.dev` 주소가 나옵니다. 배포 후 1분 안에 첫 조회가 됩니다.

### 선수 명단 (`players.json`)

```json
[
  { "name": "화면에 표시할 이름", "riotId": "게임이름#태그" }
]
```

- 최대 12명까지 조회합니다(무료 플랜의 요청 수 제한 때문).
- `players.json`은 `.gitignore`에 들어 있어 저장소에 올라가지 않습니다. 대신 배포할 때 Worker 코드에 포함되므로,
  Riot ID를 숨기고 싶다면 이 파일을 공개 저장소에 올리지 마세요(사이트 화면에는 `name`만 보입니다).

### 서버 지역

`wrangler.toml`의 `PLATFORM`(게임 서버, 한국 `kr`)과 `REGION`(계정 조회 지역, 한국 `asia`)을 씁니다.

## Riot API 키 주의

- 개발용(Development) 키는 24시간마다 만료됩니다. 만료되면 사이트에 '데이터 갱신이 잠시 멈췄어요'가 표시되고
  마지막 상태가 유지됩니다. 계속 운영하려면 Riot Developer Portal에서 제품(Production) 키를 신청하세요.
- 키는 `wrangler secret put`으로만 넣습니다. 코드나 `wrangler.toml`에 적지 마세요.

## 동작 메모

- 조회 간격은 1분이라 실제 게임 시작/종료보다 최대 1분 늦게 보입니다.
- 선수 한 명당 1분에 요청 1건(계정 조회는 처음 한 번만) 쓰므로 개발용 키 한도(2분에 100건) 안입니다.
- 3분 넘게 갱신이 없으면 사이트에 '갱신 지연'이 표시됩니다.
- 시청자 화면은 10초마다 상태를 읽고, 탭이 숨겨져 있으면 멈춥니다. 무료 한도(Workers 하루 10만 요청) 기준으로
  탭을 계속 열어 둔 시청자 1명이 하루 약 8,600건을 씁니다.
- 외부에서 상태를 쓸 수 있는 경로는 없습니다(GET만 허용).
