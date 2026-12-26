# TableScope

MySQL / PostgreSQL 용 가벼운 데스크톱 DB 클라이언트. Tauri(시스템 WebView) + Rust 백엔드 + React 프런트엔드.

## 기능

- 연결 트리: 스키마 → 테이블/뷰 → 컬럼, 테이블 이름 필터, 테이블 찾기(⌘P)
- SQL 콘솔: 스키마 기반 자동완성, 커서가 있는 문장 또는 선택 영역 실행(⌘↵), 실행 중지, SQL 정렬(⌥⌘L), 실행 기록
- 결과 편집: 콘솔에서 테이블 하나를 조회한 SELECT 결과의 셀을 고쳐 기본 키 기준 UPDATE 로 제출 (결과에 기본 키 컬럼이 있어야 하고, 조인·집계·서브쿼리 결과는 편집 불가)
- 이전 실행 결과: 콘솔마다 최근 10회 실행의 결과를 메모리에 보관해 결과 탭 왼쪽 목록에서 다시 볼 수 있음 (디스크에 저장하지 않으며 앱을 끄면 사라짐)
- 편집 제출 기록: 결과 편집을 제출하면 변경 전·후 값과 실행한 UPDATE 문이 "반영"/"반영 실패" 탭으로 남고, 실행 기록에도 "편집 제출"로 남음
- 멀티 커서: ⌥ 두 번 누른 채 ↑/↓ 로 위아래 줄에 커서 추가, ⌥⇧+클릭 또는 ⌘+클릭으로 커서 추가, ⌥+드래그로 열 선택, Esc 로 해제
- 결과 그리드: 가상 스크롤, 범위 선택·복사, 값 패널(JSON 정리), CSV/JSON/INSERT 내보내기
- 테이블 데이터: WHERE 필터, 정렬, 페이징, 셀 편집·행 추가·삭제 후 SQL 미리보기를 거쳐 한 트랜잭션으로 제출
- 트랜잭션: 자동 커밋 / 수동(커밋·롤백 버튼)
- 안전장치: 읽기 전용 연결(쓰기 문 차단 + 읽기 전용 세션), 연결 색상, WHERE 없는 UPDATE/DELETE·DROP·TRUNCATE 실행 전 확인
- SSH 터널: 배스천 서버를 거쳐 접속 (아래 "SSH 터널" 참고)
- IntelliJ/DataGrip 데이터 소스(.idea/dataSources.xml) 가져오기 (비밀번호 제외)
- 비밀번호는 macOS 키체인에 저장

## 빌드

```bash
pnpm install
pnpm tauri build        # src-tauri/target/release/bundle/macos/TableScope.app
pnpm install:app        # 빌드 후 /Applications/TableScope.app 으로 설치 (빌드 폴더의 앱은 지움)
pnpm tauri dev          # 개발 실행
```

## 브라우저에서 개발

UI를 일반 브라우저로 띄울 때는 개발용 브리지가 백엔드 역할을 한다.

```bash
cd src-tauri
TABLESCOPE_DATA_DIR=/tmp/tablescope-dev/data TABLESCOPE_SECRETS=file \
  cargo run --features devbridge --bin devbridge   # 127.0.0.1:1430
pnpm dev                                           # http://localhost:1420
```

`TABLESCOPE_SECRETS=file` 은 비밀번호를 평문 파일에 쓰므로 테스트 DB에만 쓴다.

## 샘플 DB

직접 써 보기 위한 MySQL 8.4 와 PostgreSQL 17 을 Docker 로 띄운다. 포트는 127.0.0.1 에만 열린다.

```bash
pnpm db:up      # 시작 (처음 한 번 샘플 데이터 적재)
pnpm db:down    # 중지, 데이터 유지
pnpm db:reset   # 데이터를 지우고 샘플 데이터를 다시 적재
```

| | MySQL | PostgreSQL |
|---|---|---|
| 호스트 / 포트 | 127.0.0.1 / 13306 | 127.0.0.1 / 15432 |
| 사용자 / 비밀번호 | app / tablescope | app / tablescope |
| 기본 스키마 / 데이터베이스 | shop | shop |

`shop` 에 customers(3,000행), products(200), orders(20,000), order_items(약 40,000, 복합 기본 키), no_pk_log(기본 키 없음), 뷰 2개가 있고, `analytics` 에 events(5,000)가 있다. 정의는 `dev/mysql/init.sql`, `dev/postgres/init.sql`.

## SSH 터널

연결 편집 창에서 "SSH 터널"을 켜면 시스템 `ssh` 를 `-L` 로컬 포워딩으로 띄우고 그 포트로 DB에 접속한다. "호스트"에는 배스천에서 본 DB 주소를 적는다.

- 인증은 `ssh` 에 맡긴다: ssh-agent, `~/.ssh/config`(Host 별칭, ProxyJump 포함), 또는 지정한 키 파일. SSH 비밀번호와 키 암호 입력은 지원하지 않는다(암호가 걸린 키는 `ssh-add` 로 에이전트에 등록).
- 처음 접속하는 배스천은 터미널에서 `ssh <호스트>` 로 한 번 접속해 호스트 키를 등록해야 한다.
- 터널은 연결마다 하나이고, 끊기면 다음 쿼리 때 다시 만든다. 연결을 끊거나 앱을 종료하면 `ssh` 프로세스도 종료된다.
- `TABLESCOPE_SSH_CONFIG` 로 `ssh -F` 에 넘길 설정 파일을 바꿀 수 있다(테스트용).

## 데이터 위치

`~/Library/Application Support/TableScope/` — `connections.json`(연결 정의), `kv/`(열린 탭, 콘솔 내용, 실행 기록).

## 아직 없는 것

서버 인증서 검증(TLS는 암호화만 하고 인증서는 검증하지 않음), ERD, 저장 프로시저·트리거 탐색, 조인 결과 편집, 콘솔 결과에서 행 추가·삭제(테이블 데이터 탭에서는 가능).

## 라이선스

[MIT](LICENSE)
