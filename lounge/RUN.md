# 빵빵즈 오락실 로컬 실행

운영 push·배포·클라우드 리소스·결제는 이 문서 범위 밖입니다. 비공개 시험판 운영은 `lounge/PILOT.md`를 보세요.

## 프로필·인증 모드

| `LOUNGE_PROFILE` | 용도 |
|---|---|
| `local` (기본) | HTTP 로컬·자동 검증 |
| `pilot` | 초대 전용·Secure·명시 DB·`https://` PUBLIC_ORIGIN 필수 |

| `LOUNGE_AUTH` | 용도 | 기본 DB |
|---|---|---|
| `test` (local 기본) | 합성 계정·자동 시험 | `.data/lounge.sqlite` |
| `invite` (pilot 기본) | 초대 전용 실계정 | `.data/lounge-invite.sqlite` |

초대 전용 모드에서는 합성 계정 목록·시험 API·저장 실패 주입이 꺼집니다. 개발 DB와 초대 DB는 경로를 분리하세요.

## 실행

```bat
node server/local-lounge.cjs
```

초대 전용:

```bat
set LOUNGE_AUTH=invite
set LOUNGE_DB=C:\temp\bbang-invite.sqlite
node server/local-lounge.cjs
```

브라우저: `http://127.0.0.1:8787/lounge/`  
**서버 재시작 시 다시 로그인할 수 있어요.**

### 계정 등록 초대 (invite 모드)

```bat
set LOUNGE_AUTH=invite
set LOUNGE_DB=C:\temp\bbang-invite.sqlite
node server/admin-invite.cjs issue --hours 48 --base http://127.0.0.1:8787
node server/admin-invite.cjs list
node server/admin-invite.cjs cancel <inviteId>
```

발급 URL을 받은 사람이 계정 이름·비밀번호·표시 닉네임을 등록합니다. 만료·사용·취소된 링크는 거절되며, 이미 등록했다면 로그인으로 안내합니다. 게임방(맞고·오목) 초대 링크는 계정 등록 권한을 주지 않습니다.

### 게임 종류

대기실에서 **맞고**(기본) 또는 **오목**을 골라 방을 만듭니다. `POST /api/rooms`에 `gameType`을 생략하거나 `"matgo"`면 맞고, `"omok"`이면 오목입니다. 그 외 값은 `400 unknown-game-type`입니다. 초대·내 방 복귀·방 목록은 서버의 `room.gameType`으로 맞고(`play.html`) / 오목(`omok.html`) 화면을 고릅니다.

**DB 호환:** 이전 SQLite의 맞고 판은 그대로 이어갑니다. 오목 방이 들어간 DB를 오목 지원 이전 서버로 되돌리면 기동 시 상태 검증에 실패할 수 있으니, 롤백 전 백업을 두고 오목 방을 비우거나 오목 지원 빌드를 유지하세요.

### 오목 새 방 일시 중지

```bat
set LOUNGE_OMOK_NEW_ROOMS=0
node server/local-lounge.cjs
```

`0` / `false` / `off` / `no`이면 오목 **새 방 만들기**만 거절합니다(`403 omok-new-rooms-closed`). 이미 있는 오목방의 조회·초대·착수·복귀와 맞고 생성·대국은 그대로입니다. `/api/health`의 `omokNewRooms`로 개방 여부를 읽고, 대기실은 준비 중 안내를 표시합니다. 값을 비우거나 `1`이면 다시 열립니다.

### 비밀번호·세션

- 해시: scrypt (`N=16384`, `r=8`, `p=5`, key 64바이트) + 계정별 salt (`server/auth.cjs`). 구 `p=1`은 정상 로그인 시에만 재해시
- 해시 동시성: `LOUNGE_HASH_CONCURRENCY`(기본 2)
- 로그인 시도: IP당 15분에 20회, 등록 시도: IP당 60분에 10회 (직접 연결 IP; `LOUNGE_TRUST_PROXY=1`이면 XFF)
- 세션 TTL: 12시간 (메모리). 재시작 후 재로그인 필요
- 쿠키: `HttpOnly`, `SameSite=Lax`. `LOUNGE_SECURE=1`이면 `Secure` 추가
- 초대 토큰은 SHA-256 다이제스트만 DB 저장. 비밀번호·초대 원문은 일반 로그에 남기지 않음

### 비공개 시험판 (요약)

상세·백업·프록시는 `lounge/PILOT.md`. 개발 패키징: `node scripts/package-pilot.cjs --out <dir>` (`candidate=dev-build`). 배포 패키징은 고정 커밋 작업 사본에서 `--release --commit <sha>`.

### HTTPS 두 세션 시험 예

`LOUNGE_SECURE=1`과 `LOUNGE_TLS_*` 또는 TLS 종료 프록시로 `https://127.0.0.1:…/lounge/`를 연 뒤, Chromium 프로필 두 개로 등록·로그인·방 초대를 확인합니다. 자동 검증 `verify-lounge-pilot.cjs`가 로컬 HTTPS 동선을 포함합니다. `verify-lounge-auth.cjs`는 로컬 HTTP에서 인증 동선을 확인합니다.

## 자동 검증

```bat
node scripts/verify-lounge.cjs
node scripts/verify-lounge-omok.cjs
node scripts/verify-lounge-omok-gate.cjs
node scripts/verify-multi-game-resume.cjs
node scripts/verify-lounge-wait.cjs
node scripts/verify-lounge-persist.cjs
node scripts/verify-lounge-auth.cjs
node scripts/verify-lounge-pilot.cjs
node scripts/verify-packaged-practice.cjs
node scripts/verify-lounge-diagnostics.cjs
node scripts/verify-package-candidate.cjs
node scripts/verify-release-assets.cjs
node scripts/check-bad-schema.cjs
node test-runner.cjs
```

## 자산

대기실 시안 그림은 `lounge/assets/`에 있습니다. 게임 패는 `artwork.js` 벡터를 씁니다.
