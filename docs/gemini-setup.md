# Gemini 구독 계정 연결

Google 구독 계정으로 Claude Code에서 Gemini 모델을 선택하려면 기존 CLIProxyAPI에 Antigravity OAuth 로그인을 추가하고, 라우터에 `gemini` 백엔드를 등록한다. Gemini API 키로 과금하는 방식은 다루지 않는다.

```text
Claude Code → claude-proxy (:3456) → CLIProxyAPI (:8317) → Antigravity → Gemini
```

> **주의**: Google의 Antigravity 서버는 Claude Code의 시스템 프롬프트 일부를 알아보고 요청을 `429 RESOURCE_EXHAUSTED`로 거절한다. 1~5단계만으로는 Claude Code 세션에서 Gemini 응답을 받지 못한다. [6. Claude Code 시스템 프롬프트 치환](#6-claude-code-시스템-프롬프트-치환)까지 적용한다. 이 치환은 Google의 탐지를 피하는 설정이며 계정 정지 위험이 있다.

## 로그인 전 확인

- Google AI Pro·Ultra의 Antigravity 이용 조건과 계정별 모델 접근 권한을 [공식 요금제 안내](https://antigravity.google/docs/plans)에서 확인한다. Gemini 웹 구독만으로 모든 모델과 외부 클라이언트 이용 권한이 보장되지는 않는다.
- CLIProxyAPI를 쓴 뒤 Google 서비스 접근이 제한됐다는 [사용자 신고](https://github.com/router-for-me/CLIProxyAPI/issues/1814)가 있다. 인과관계가 확인된 조사 결과는 아니지만, 제삼자 OAuth 사용을 Google이 승인했다는 뜻도 아니다. 적용 약관과 계정 위험을 확인한 뒤 로그인 여부를 결정한다.
- 구독별 사용량 제한은 그대로 적용된다. Antigravity의 AI 크레딧 자동 사용을 켰다면 포함된 사용량을 소진한 뒤 크레딧이 사용될 수 있다. 구독 외 비용이 없거나 무제한이라고 가정하지 않는다.
- 라우터의 `CLIPROXY_KEY`는 로컬 CLIProxyAPI 접속 키다. Google Gemini API 키와 다르며, OAuth를 써도 이 로컬 접속 키는 필요하다.

이 문서의 로그인 명령과 모델 ID는 CLIProxyAPI `v8.1.13`(Docker 이미지 `eceasy/cli-proxy-api:latest`, linux/arm64)에서 확인했다. 이 버전에는 예전 Gemini CLI용 `-login` 옵션이 없다. [공식 Antigravity 로그인 안내](https://help.router-for.me/configuration/provider/antigravity)를 따른다.

## 1. CLIProxyAPI 준비

이미 GPT용 `cli-proxy-api` 컨테이너를 쓰고 있다면 같은 컨테이너와 `CLIPROXY_KEY`를 재사용한다. 새 컨테이너나 Google API 키를 만들지 않는다.

CLIProxyAPI가 없다면 [README의 직접 설정 1~3단계](../README.md#직접-설정하기)로 설치한다. Gemini만 사용할 때는 4단계의 Codex 로그인을 건너뛰고 아래 Antigravity 로그인을 한다. Gemini용 백엔드는 GPT 백엔드와 같은 `CLIPROXY_BASE_URL`을 사용한다. 라우터를 컨테이너로 실행할 때도 기존 `ROUTER_CLIPROXY_BASE_URL` 설정을 공유한다.

지원하는 로그인 옵션을 먼저 확인한다.

```bash
docker exec cli-proxy-api ./CLIProxyAPI -h
```

출력에 `-antigravity-login`과 `-no-browser`가 있어야 한다. 옵션이 없다면 임의의 Gemini 로그인 명령이나 API 키 방식으로 바꾸지 말고 설치 버전과 공식 안내를 확인한다. 외부 CLIProxyAPI를 자동 업그레이드하거나 기존 인증 설정을 덮어쓰지 않는다.

## 2. Google 계정으로 로그인

사용자가 직접 아래 명령을 실행한다. 컨테이너를 재시작하지 않고 인증 명령을 별도 프로세스로 실행한다.

```bash
docker exec -it cli-proxy-api ./CLIProxyAPI -antigravity-login -no-browser
```

출력된 주소를 브라우저에서 열고 사용할 Google 계정으로 로그인한다. 기본 콜백 포트는 `51121`이다. Docker에서는 이 포트가 호스트의 루프백 주소로 연결되어 있어야 자동 콜백을 받을 수 있다.

콜백이 돌아오지 않으면 CLIProxyAPI의 `Paste the antigravity callback URL` 안내에 따라 브라우저의 콜백 주소를 **명령을 실행한 터미널에만** 입력한다. 콜백 주소에는 인증 코드가 담길 수 있으므로 채팅, 로그, 이슈, PR에 붙여 넣지 않는다. 인증 토큰이나 쿠키도 복사하거나 저장소에 넣지 않는다.

CLIProxyAPI를 Docker 없이 실행한다면 해당 설치 디렉터리에서 `./cli-proxy-api --antigravity-login --no-browser`를 사용한다. 실제 바이너리 이름과 설정 파일 경로는 설치 환경에 맞춘다.

## 3. 제공되는 모델 확인

Google 로그인 뒤 CLIProxyAPI에 직접 모델 목록을 요청한다. 모델 생성 요청은 보내지 않는다.

```bash
curl --fail --silent --show-error \
  "${CLIPROXY_BASE_URL:-http://127.0.0.1:8317}/v1/models" \
  -H "x-api-key: ${CLIPROXY_KEY:?CLIPROXY_KEY is not set}" \
  | jq -r '.data[] | select(.id | startswith("gemini")) | .id'
```

예제 설정은 다음 ID를 사용한다. 2026-12-07에 `v8.1.13`의 `/v1/models` 응답에 있었고 실제 응답까지 확인한 ID다. 계정과 버전에 따라 목록이 달라질 수 있으므로 반드시 위 명령의 출력과 대조한다.

| 모델 ID | `/model` 표시 이름 |
|---|---|
| `gemini-pro-orchestrator-argon` | Gemini Pro Orchestrator Argon |
| `gemini-3-flash` | Gemini 3 Flash |
| `gemini-4-carbon-high` | Gemini 4 Carbon (High) |
| `gemini-4-neon-high` | Gemini 4 Neon (High) |
| `gemini-4-hydrogen-high` | Gemini 4 Hydrogen (High) |

모델 ID의 기준은 실행 중인 CLIProxyAPI의 `/v1/models` 응답이다. 저장소의 `internal/registry/models/models.json`에는 있지만 실제 계정에는 제공되지 않는 ID가 있다. 예를 들어 `v8.1.13`의 `models.json`에는 `gemini-3.8-flash-high`가 있지만 `/v1/models`에는 `gemini-3.8-flash-tiered`만 나온다.

출력된 ID가 다르면 다음 단계의 `models[].id`와 `modelMapping`을 실제 제공되는 ID로 바꾼다. Gemini 모델이 하나도 없으면 라우터 설정을 추가하기 전에 OAuth 로그인과 계정 접근 권한부터 확인한다.

## 4. 기존 라우터 설정에 추가

`config.example.json`에는 `gemini`가 포함되어 있다. 이미 `config.json`이 있다면 파일 전체를 교체하지 말고 `backends` 안에 다음 항목만 추가한다. 기존 백엔드와 `activeBackend: "claude"`는 유지한다.

```json
"gemini": {
  "name": "Gemini (CLIProxyAPI / Antigravity)",
  "baseUrl": "${CLIPROXY_BASE_URL:-http://127.0.0.1:8317}",
  "apiKey": "${CLIPROXY_KEY}",
  "modelMapping": "gemini-pro-orchestrator-argon",
  "models": [
    { "id": "gemini-pro-orchestrator-argon", "label": "Gemini Pro Orchestrator Argon" },
    { "id": "gemini-3-flash", "label": "Gemini 3 Flash" },
    { "id": "gemini-4-carbon-high", "label": "Gemini 4 Carbon (High)" },
    { "id": "gemini-4-neon-high", "label": "Gemini 4 Neon (High)" },
    { "id": "gemini-4-hydrogen-high", "label": "Gemini 4 Hydrogen (High)" }
  ]
}
```

위 내용은 `backends` 객체 안에 넣는 JSON 조각이다. 앞뒤 항목과의 쉼표를 확인한다. `forwardClientAuth: true`를 추가하지 않는다. Claude의 로그인 토큰과 쿠키는 CLIProxyAPI로 전달하지 않고 `CLIPROXY_KEY`만 사용한다.

`CLIPROXY_KEY`가 없으면 Gemini는 모델 선택 목록에서 빠지고 해당 백엔드로 전환할 수 없다. 키가 있더라도 `/admin/status`의 `available: true`는 **로컬 설정을 읽었다는 뜻**이지 Google OAuth 성공이나 Gemini 접근 권한을 확인했다는 뜻은 아니다.

설정을 바꿨다면 [실행기의 서비스 중지 안내](launcher.md#서비스-중지)에 따라 라우터만 중지한 뒤 `claude-proxy`를 다시 실행한다. CLIProxyAPI나 Docker 전체를 재시작할 필요는 없다. 실행기는 이미 실행 중인 라우터를 재사용하므로 `claude-proxy`만 다시 실행해서는 변경된 설정을 읽지 않는다.

## 5. 모델 선택과 전환 확인

먼저 등록된 모델이 선택 목록에 포함되는지 확인한다.

```bash
curl --fail --silent --show-error http://127.0.0.1:3456/admin/model-picker \
  | jq '.modelPicker.options[] | select(.model | startswith("gemini"))'
```

Claude Code의 `/model`에서 Gemini 행을 고른 뒤 **Enter 대신 `s`** 를 눌러 현재 세션에만 적용한다. Gemini 요청만 해당 백엔드로 가고, 목록에 없는 Claude 백그라운드 요청은 기본 Claude 백엔드를 따른다.

`/switch-backend gemini`로 전역 전환하면 목록에 없는 Claude 모델 요청도 `modelMapping`에 지정한 Gemini Pro 모델로 바뀐다. 같은 라우터를 쓰는 다른 세션에도 적용된다. 명시적으로 GPT 모델을 고른 요청은 계속 GPT 백엔드로 간다. `/switch-backend claude`로 기본 동작을 복구한다.

실제 응답을 확인하려면 로그인과 모델 목록 확인을 마친 사용자가 짧은 메시지를 직접 보낸다. 자동 테스트는 로컬 HTTP 서버로 라우팅·인증 헤더 분리·토큰 수 요청·SSE 응답만 검증하며 Google 로그인이나 실제 구독 응답 성공을 대신하지 않는다.

## 6. Claude Code 시스템 프롬프트 치환

Google의 Antigravity 서버는 시스템 프롬프트에 아래 문장이 있으면 할당량이 남아 있어도 `429 RESOURCE_EXHAUSTED`를 돌려준다. 2026-12-07에 Claude Code `2.1.337`의 실제 요청에서 한 줄씩 지워 가며 확인했다.

| 차단되는 줄 | 위치 |
|---|---|
| `You are Claude Code, Anthropic's official CLI for Claude.` | 대화형 실행의 첫 시스템 블록 |
| `You are a Claude agent, built on Anthropic's Claude Agent SDK.` | `claude -p` 실행의 첫 시스템 블록 |
| `IMPORTANT: Assist with authorized security testing, ...` | 본문 4번째 줄의 보안 지침 |
| ` - Text inside <pasted_content> tags was pasted into ...` | 본문 `# Harness` 목록의 붙여 넣기 안내 |

네 줄 가운데 하나라도 남으면 거절된다. 나머지 본문, `messages` 안의 시스템 항목, 도구 정의는 그대로 두어도 통과한다.

CLIProxyAPI는 Antigravity로 보내는 `systemInstruction`에만 치환 규칙을 적용하는 `antigravity.sensitive-patterns-replace` 설정을 제공한다. 이 저장소는 규칙을 [`cliproxy/antigravity-rules.yaml`](../cliproxy/antigravity-rules.yaml) 한 곳에서 관리한다. 패턴은 JavaScript가 아니라 Go RE2 문법이다.

규칙을 CLIProxyAPI의 `config.yaml`에 반영하려면 저장소 루트에서 다음 명령을 실행한다. 다른 컴퓨터에서도 `git pull` 뒤에 같은 명령 하나면 된다.

```bash
npm run apply-antigravity-rules
```

명령은 다음 순서로 동작한다.

1. `config.yaml` 위치를 찾는다. `--config <경로>`, 환경 변수 `CLIPROXY_CONFIG`, 실행 중인 `cli-proxy-api` 컨테이너의 마운트 원본, `$CLIPROXY_DIR/config.yaml` 순서다. 컨테이너 이름은 `CLIPROXY_CONTAINER`, docker 실행 파일은 `DOCKER_BIN`으로 바꾼다.
2. 규칙을 `# BEGIN claude-proxy antigravity rules`와 `# END claude-proxy antigravity rules` 줄 사이에 넣는다. 이미 있으면 그 사이만 바꾼다.
3. 내용이 달라질 때만 `config.yaml.bak-<YYYYMMDD-HHMMSS>-claude-proxy`로 백업하고 같은 파일에 덮어쓴다. `config.yaml`이 컨테이너에 파일 하나로 마운트되어 있어 새 파일로 바꾸면 컨테이너가 이전 파일을 계속 보기 때문이다. 이미 최신이면 아무것도 쓰지 않는다.

`--check`를 붙이면 파일을 바꾸지 않고 상태만 확인한다. 최신이면 종료 코드 0, 바뀔 내용이 있으면 1, 오류면 2를 돌려준다.

```bash
npm run apply-antigravity-rules -- --check
```

`config.yaml`에 손으로 추가한 `antigravity:` 블록이 이미 있고 그 안에 `sensitive-patterns-replace`만 있다면 명령이 그 블록을 관리 블록으로 바꾼다(이전). 다른 키가 하나라도 있으면 `antigravity:` 키가 둘이 되지 않도록 오류로 멈추고 파일을 건드리지 않는다. 이때는 직접 합친다.

각 규칙의 동작은 다음과 같다.

- 1번 규칙은 두 가지 정체 문구를 중립적인 문장으로 바꾼다.
- 2번 규칙은 보안 지침 줄을 **지운다**. 바꿔 쓴 문장도 차단될 수 있어 지우는 쪽을 택했다. Gemini는 이 지침 없이 동작한다.
- 3번 규칙은 붙여 넣은 내용을 다루는 안내를 짧은 문장으로 바꾼다. 붙여 넣은 내용 속 지시를 따르지 않는다는 뜻은 유지한다.

CLIProxyAPI는 `config.yaml`이 바뀌면 자동으로 다시 읽는다. 컨테이너를 재시작하지 않아도 된다. `docker logs --since 1m cli-proxy-api | grep "config successfully reloaded"`로 반영됐는지 확인한다.

Claude Code로 실제 응답을 확인한다.

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:3456 claude -p "hello" --model gemini-4-carbon-high
```

되돌리려면 명령이 출력한 백업 파일 내용으로 `config.yaml`을 덮어쓰거나, `BEGIN`부터 `END`까지 표시된 블록을 지운다. 다시 읽기는 자동으로 된다.

### 계정 정지 위험

이 설정은 Google이 Claude Code 요청을 막으려고 둔 필터를 피한다. 같은 방식의 규칙을 적용하고 약 25분, 50번쯤 요청한 뒤 Google 계정이 `403 TOS_VIOLATION`으로 정지됐다는 보고가 있다([#7904](https://github.com/router-for-me/CLIProxyAPI/issues/7904)). CLIProxyAPI 관리자도 Claude Code를 Antigravity에 연결하지 말라고 권한다([#8744](https://github.com/router-for-me/CLIProxyAPI/issues/8744)). 잃으면 곤란한 계정이라면 적용하지 않는다.

### Claude Code가 업데이트될 때

Claude Code가 업데이트되어 시스템 프롬프트 문구가 바뀌면 규칙이 더 이상 맞지 않아 다시 429가 날 수 있다. 실행기 `bin/claude-proxy`는 Claude Code 버전이 바뀌면 시스템 프롬프트를 다시 확인하고 결과를 알린다. 자세한 내용은 [실행기 문서의 Claude Code 업데이트 감지](launcher.md#claude-code-업데이트-감지)를 본다.

다시 429가 나면 다음 순서로 규칙을 고친다.

1. 알림에 적힌 차이 파일에서 새로 생기거나 바뀐 줄을 찾는다.
2. 바뀐 줄이 위 표의 네 줄과 비슷하면 `cliproxy/antigravity-rules.yaml`에서 해당 규칙의 패턴을 고친다.
3. 그래도 거절되면 새로 생긴 줄을 하나씩 지운 요청을 CLIProxyAPI(`:8317`)에 직접 보내 차단되는 줄을 찾는다. 같은 모델로 연달아 보내면 CLIProxyAPI가 그 모델을 30초~1분 동안 쉬게 하므로 요청마다 다른 Gemini 모델을 쓴다.
4. `npm run apply-antigravity-rules`를 실행해 `config.yaml`에 반영한다.
5. 고친 규칙 파일을 커밋한다. 다른 컴퓨터는 `git pull` 뒤 같은 명령을 실행하면 된다.

## 문제 해결

### `unknown provider for model` 오류

Gemini 모델을 고르면 다음 오류가 나고 응답이 오지 않는다.

```json
{"type":"error","error":{"type":"invalid_request_error","message":"unknown provider for model gemini-4-argon-high"}}
```

라우터는 요청을 Gemini 백엔드로 정상 전달했지만, CLIProxyAPI가 그 모델 ID를 제공하는 로그인 계정을 찾지 못했다는 뜻이다. 모델 ID가 바뀌거나 사라졌을 때 주로 생긴다. `config.json`에 적힌 ID가 실행 중인 CLIProxyAPI의 모델 목록에 없으면 이 오류가 난다.

1. [3단계](#3-제공되는-모델-확인)의 명령으로 현재 제공되는 Gemini 모델 ID를 확인한다.
2. `config.json`의 `backends.gemini.models[].id`와 `modelMapping`에서 목록에 없는 ID를 실제 ID로 바꾼다.
3. 라우터는 시작할 때만 설정을 읽는다. [실행기의 서비스 중지 안내](launcher.md#서비스-중지)에 따라 라우터를 중지한 뒤 다시 실행한다.

라우터를 거치지 않고 CLIProxyAPI에 직접 짧은 요청을 보내 모델 ID를 확인할 수도 있다.

```bash
curl --silent "${CLIPROXY_BASE_URL:-http://127.0.0.1:8317}/v1/messages" \
  -H "x-api-key: ${CLIPROXY_KEY:?CLIPROXY_KEY is not set}" \
  -H "content-type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{"model":"gemini-3-flash","max_tokens":64,"messages":[{"role":"user","content":"Reply with exactly: pong"}]}'
```

목록에 Gemini 모델이 하나도 없다면 모델 ID가 아니라 로그인 문제다. [2단계](#2-google-계정으로-로그인)의 Antigravity 로그인을 다시 한다.

### Gemini CLI 플러그인은 필요하지 않다

CLIProxyAPI `v8.1.13` 본체의 `-h` 출력에는 Gemini CLI 방식 로그인(`--geminicli-login`)이 없다. 이 로그인은 별도 플러그인 [`cpa-plugin-gemini-cli`](https://github.com/router-for-me/cpa-plugin-gemini-cli)가 제공하며, `config.yaml`의 `plugins.enabled`가 `false`이면 플러그인도 읽지 않는다.

이 문서의 방식은 본체에 들어 있는 Antigravity 로그인(`-antigravity-login`)을 쓰므로 이 플러그인 없이 Gemini 모델을 쓸 수 있다. `--geminicli-login`이 보이지 않는다는 이유만으로 플러그인을 설치하거나 `plugins.enabled`를 켜지 않는다. 플러그인은 프로세스 안에서 실행되는 외부 코드이고, 로그인 뒤 Google Cloud 프로젝트의 Gemini Code Assist 릴리스 채널을 `EXPERIMENTAL`로 바꾸려고 시도한다.

### `Resource has been exhausted` 오류(429)

Claude Code에서 Gemini 모델을 고르면 다음 오류가 나고 응답이 오지 않는다.

```text
API Error: Server is temporarily limiting requests (not your usage limit) · Resource has been exhausted (e.g. check quota). (reset after 1m4s)
429 All credentials for model gemini-4-neon-high are cooling down via provider antigravity (reset after 30s)
```

할당량이 남아 있어도 이 오류가 날 수 있다. Google의 Antigravity 서버가 Claude Code의 시스템 프롬프트를 알아보면 거절 사유 대신 `429 RESOURCE_EXHAUSTED`를 돌려준다. CLIProxyAPI는 이 응답을 진짜 할당량 소진으로 보고 해당 모델의 로그인 계정을 30초~1분 동안 쉬게 한다. 이 시간에 들어온 요청은 Google에 보내지 않고 바로 같은 오류를 돌려준다.

- [6단계](#6-claude-code-시스템-프롬프트-치환)의 치환 규칙을 적용하지 않았다면 적용한다.
- 규칙을 적용했는데도 나면 Claude Code가 업데이트되어 시스템 프롬프트 문구가 바뀌었을 수 있다. [Claude Code가 업데이트될 때](#claude-code가-업데이트될-때)를 따른다.
- 기다리거나, 다른 Gemini 모델로 바꾸거나, 다시 로그인해도 해결되지 않는다. 모든 Antigravity 모델에 같은 필터가 걸린다.
- 짧은 `curl` 요청으로는 이 문제가 드러나지 않는다. 확인할 때는 `claude -p "hello" --model <모델 ID>`처럼 Claude Code로 보낸다.

`agy usage`나 Antigravity 앱에서 실제 할당량도 확인한다. 할당량이 정말 바닥났다면 재설정 시각까지 기다린다.

같은 증상을 다룬 CLIProxyAPI 이슈로 [#8744](https://github.com/router-for-me/CLIProxyAPI/issues/8744), [#7627](https://github.com/router-for-me/CLIProxyAPI/issues/7627), [#7049](https://github.com/router-for-me/CLIProxyAPI/issues/7049)가 있다.
