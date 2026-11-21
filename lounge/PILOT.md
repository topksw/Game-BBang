# 비공개 시험판 운영

GitHub Pages(기존 맞고 정적 배포)는 그대로 둡니다. 신규 시험판은 **대기실·정적 자산·API·SSE를 동일 HTTPS 출처**에서 제공하는 단일 Node 프로세스입니다.

## 프로필

| `LOUNGE_PROFILE` | 용도 |
|---|---|
| `local` (기본) | HTTP 로컬 시험·자동 검증 |
| `pilot` | 외부용 후보. 초대 전용·Secure 쿠키·명시 DB·`https://` PUBLIC_ORIGIN 필수. 시험 API/실패 주입 시 **포트 바인드 전 종료** |

## 시작 (pilot)

```bat
set LOUNGE_PROFILE=pilot
set LOUNGE_AUTH=invite
set LOUNGE_SECURE=1
set LOUNGE_DB=D:\bbang-data\lounge.sqlite
set LOUNGE_PUBLIC_ORIGIN=https://lounge.example.com
set LOUNGE_HOST=127.0.0.1
set LOUNGE_PORT=8787
rem 동일 출처 TLS를 Node가 직접 열 때:
set LOUNGE_TLS_CERT=D:\bbang-certs\fullchain.pem
set LOUNGE_TLS_KEY=D:\bbang-certs\privkey.pem
rem 리버스 프록시가 TLS를 종료하면 인증서 없이도 가능하나 PUBLIC_ORIGIN은 https 여야 함.
rem 프록시가 클라이언트 IP를 넘길 때만:
set LOUNGE_TRUST_PROXY=1

node server/local-lounge.cjs
```

코드 배포 경로와 DB 볼륨을 분리하세요. 빌드 산출물(`scripts/package-pilot.cjs`)에는 SQLite·pem·키가 들어가지 않습니다. 루트 `network.js`는 포함 목록에 있어야 하며, 후보 검증 시 `node scripts/verify-packaged-practice.cjs`로 패키지에서 혼자 연습하기 → 첫 패 내기까지 확인합니다.

### 패키징 모드

```bat
rem 개발 산출물 — candidate 는 항상 dev-build
node scripts/package-pilot.cjs --out C:\temp\bbang-dev-pkg

rem 배포 산출물 — 커밋에 고정된 깨끗한 Git 작업 사본에서만
git worktree add C:\temp\bbang-rel <40-hex-sha>
cd /d C:\temp\bbang-rel
node scripts/package-pilot.cjs --release --commit <40-hex-sha> --out C:\temp\bbang-rel-pkg
```

배포 모드는 패키저·`deploy-files.json`·포함 파일이 해당 커밋과 다르거나 Git을 확인할 수 없으면 산출물 작성 전에 실패합니다. `PILOT-BUILD.json`의 `candidate`는 확인된 전체 커밋 SHA만 허용합니다.

### 리버스 프록시

- 서버 포트는 루프백/내부망만.
- `/api/*/events` SSE는 **응답 버퍼링 금지** (예: nginx `proxy_buffering off;`).
- `LOUNGE_TRUST_PROXY=1`일 때만 `X-Forwarded-For`의 첫 주소를 인증 시도 제한에 사용. 그 외에는 직접 연결 주소.
- 신뢰 프록시 대역·헤더 전달은 호스트 설정에서 고정하고, 앱은 비밀번호·초대 원문·쿠키를 로그에 남기지 않습니다.

### 계정 초대

```bat
set LOUNGE_AUTH=invite
set LOUNGE_DB=D:\bbang-data\lounge.sqlite
node server/admin-invite.cjs issue --hours 48 --base https://lounge.example.com
```

## 백업·복구

**코드 롤백**과 **데이터 복원**을 구분합니다. 데이터 복원은 백업 이후 확정된 수가 유실될 수 있습니다.

```bat
rem 서버 기동 중에도 WAL 일관 백업 가능. 복원 전에는 서버를 정지하고 담당자 확인.
node server/backup.cjs backup --db D:\bbang-data\lounge.sqlite --out D:\bbang-backup\lounge-YYYYMMDD.sqlite
node server/backup.cjs verify --db D:\bbang-backup\lounge-YYYYMMDD.sqlite
```

복원 절차(확인 후):

1. 서버 중지  
2. 현재 DB를 별도 보관  
3. 검증된 백업을 `LOUNGE_DB` 경로로 교체  
4. 서버 기동 → 두 계정 재로그인 → 방·좌석·판·준비 상태 확인  

## 버전 교체

1. 새 코드 트리 배포(패키지)  
2. 동일 `LOUNGE_DB`로 새 프로세스 기동(또는 정지 후 교체)  
3. 기존 세션은 무효 → 재로그인  
4. 같은 판·좌석 이어가기 확인  

후보 식별: 배포 패키지의 `PILOT-BUILD.json` `candidate`(전체 커밋 SHA). 개발 패키지는 `dev-build`.

### 오목 추가 후 롤백

`game_type=omok` 행이 있는 DB를 오목 엔진이 없는 구버전으로 올리면 기동 시 `lounge-db-invalid-state` / 알 수 없는 게임으로 거절될 수 있습니다. 구버전으로 되돌릴 때는 (1) 오목 도입 전 백업으로 데이터 복원하거나 (2) 오목 방을 정리한 DB만 쓰세요. 맞고 전용 구 DB는 신버전에서도 그대로 복구됩니다.

배포 직후 맞고만 먼저 확인할 때는 `LOUNGE_OMOK_NEW_ROOMS=0`으로 오목 새 방만 닫고, 오목 코드를 포함한 빌드·같은 SQLite를 유지하세요. 기존 오목방까지 멈춰야 하면 운영 판단이 필요합니다. 장애 시점 DB는 별도 보관하고, 검증된 오목 공개 전 백업 복사본으로만 구버전을 기동하세요. 운영 DB 행을 지우거나 기존 백업 위에 덮어쓰지 않습니다.

## 비밀번호

- 신규: scrypt `N=16384`, `r=8`, `p=5`  
- 구 `p=1` 해시는 정상 로그인 시에만 새 해시로 갱신. 틀린 비밀번호는 갱신하지 않음  
- 해시 연산 동시성: `LOUNGE_HASH_CONCURRENCY`(기본 2)

## 담당·점검

| 항목 | 담당 |
|---|---|
| 배포 후보 기록 | 빵이 |
| 시작·중지·상태 | 로컬 운영자 |
| 백업·복원 확인 | 로컬 운영자 + 빵이 확인 |
| Claude 팀 회귀 | 인계 |
| 실기기·다른 망 | 인계 |
