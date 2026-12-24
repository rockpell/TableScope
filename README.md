# TableScope

MySQL / PostgreSQL 용 가벼운 데스크톱 DB 클라이언트. Tauri(시스템 WebView) + Rust 백엔드 + React 프런트엔드.

## 기능

- 연결 트리: 스키마 → 테이블/뷰 → 컬럼, 테이블 이름 필터, 테이블 찾기(⌘P)
- SQL 콘솔: 스키마 기반 자동완성, 커서가 있는 문장 또는 선택 영역 실행(⌘↵), 실행 중지, SQL 정렬(⌥⌘L), 실행 기록
- 결과 그리드: 가상 스크롤, 범위 선택·복사, 값 패널(JSON 정리), CSV/JSON/INSERT 내보내기
- 테이블 데이터: WHERE 필터, 정렬, 페이징, 셀 편집·행 추가·삭제 후 SQL 미리보기를 거쳐 한 트랜잭션으로 제출
- 트랜잭션: 자동 커밋 / 수동(커밋·롤백 버튼)
- 안전장치: 읽기 전용 연결(쓰기 문 차단 + 읽기 전용 세션), 연결 색상, WHERE 없는 UPDATE/DELETE·DROP·TRUNCATE 실행 전 확인
- IntelliJ/DataGrip 데이터 소스(.idea/dataSources.xml) 가져오기 (비밀번호 제외)
- 비밀번호는 macOS 키체인에 저장

## 빌드

```bash
pnpm install
pnpm tauri build        # src-tauri/target/release/bundle/macos/TableScope.app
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

## 데이터 위치

`~/Library/Application Support/TableScope/` — `connections.json`(연결 정의), `kv/`(열린 탭, 콘솔 내용, 실행 기록).

## 아직 없는 것

SSH 터널, 서버 인증서 검증(TLS는 암호화만 하고 인증서는 검증하지 않음), ERD, 저장 프로시저·트리거 탐색, 결과 그리드에서 조인 결과 편집.
