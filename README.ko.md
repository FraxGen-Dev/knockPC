# KnockPC

[English](README.md) · **한국어**

**폰으로 내 PC를 쓰세요.** QR 코드를 찍고 로그인하면 PC 화면이 손안에 들어옵니다. 키보드와 마우스 버튼, 스크롤도 그대로 있습니다.

![폰에서 로그인하고, PC를 쓰고, 단축키를 연 모습](docs/img/phone-ko.png)

- **무료입니다.** 가입할 곳도, 낼 돈도 없습니다.
- **폰에 KnockPC를 깔지 않습니다.** 쓰던 인터넷 브라우저로 열립니다. 태블릿이나 다른 PC에서도 됩니다.
- **가볍습니다.** 폰이 받는 첫 화면은 사진 한 장보다도 작은 약 100KB입니다. 윈도우에서는 기다리는 동안 메모리를 약 9MB만 씁니다.
- **윈도우는 파일 하나면 됩니다.** 받아서 두 번 누르세요. 설치도, 따로 깔 것도 없습니다.
- **두 겹으로 잠급니다.** 내 비밀번호와, 인증 앱에 보이는 숫자 6자리를 함께 넣어야 열립니다. 비밀번호가 새어 나가도 남이 들어올 수 없습니다.
- **주소가 켤 때마다 바뀝니다.** 예전 주소가 새어 나가도 쓸 수 없습니다.
- **여기서 복사하고 저기서 붙여넣습니다.** 글, 그림, 파일이 양쪽으로 오가고 PC 소리도 들립니다. (윈도우 PC)
- **여러 명, 여러 기기가 함께** 볼 수 있습니다.
- **다섯 나라 말:** 한국어, English, 日本語, 中文, Русский. 사람마다 언어와 키보드를 따로 고릅니다.

## 내 PC에서 되나요?

| 내 PC | |
|---|---|
| 윈도우 10, 11 | ✅ 됩니다. 매일 쓰고 있습니다. |
| 맥 (macOS 13 이상) | 🧪 시험판 |
| 화면이 있는 리눅스 | 🧪 시험판 |
| 화면이 없는 리눅스 (서버) | ✅ 됩니다. 그림 대신 명령창이 나옵니다. |

🧪 표시가 있는 PC에서 써 보셨다면 [어땠는지 알려 주세요](https://github.com/FraxGen-Dev/knockPC/issues).

## 시작하기

**먼저 폰에 인증 앱이 하나 있어야 합니다.** 로그인할 때 쓰는 숫자 6자리를 보여 주는 무료 앱입니다. 이미 쓰는 것이 있으면 그대로 쓰세요.

- **아이폰:** 들어 있는 **암호** 앱(iOS 18 이상)을 쓰거나, [Google Authenticator](https://apps.apple.com/app/google-authenticator/id388497605)를 받습니다.
- **안드로이드:** [Google Authenticator](https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2)를 받습니다.

### 윈도우

1. **[KnockPC.exe 내려받기](https://github.com/FraxGen-Dev/knockPC/releases/latest/download/KnockPC.exe)**를 누르고, 받은 파일을 새 폴더에 넣습니다.
2. 두 번 누릅니다. "Windows의 PC 보호" 화면이 나오면 **추가 정보**, **실행**을 차례로 누르세요. 아직 쓰는 사람이 적은 새 프로그램에 나오는 화면입니다.
3. 화면이 열리고 나머지를 차례로 알려 줍니다. 계정을 만들고, 인증 앱을 연결하고, **원격 접속 켜기**를 누르세요.
4. 폰 카메라로 QR 코드를 찍고, 로그인한 뒤 **PC 화면 보기**를 누릅니다.

### 맥과 리눅스

명령창에 차례로 붙여 넣으세요.

```sh
git clone https://github.com/FraxGen-Dev/knockPC.git
cd knockPC
./install.sh
```

필요한 것을 이 폴더 안에만 받고, 무엇을 받는지 먼저 보여 준 뒤 물어봅니다. 끝나면 맥은 `KnockPC.command`를 두 번 누르고, 리눅스는 `bin/knockpc`를 실행합니다. 열리는 화면이 나머지를 알려 줍니다.

### 도커 (리눅스 서버)

```sh
git clone https://github.com/FraxGen-Dev/knockPC.git
cd knockPC
docker compose up -d
docker compose logs knockpc
```

마지막 줄에 나온 주소를 그 PC의 브라우저로 엽니다. 도커로 켜면 폰에는 **도커 안의 명령창**이 나옵니다. PC 화면을 그대로 보려면 위의 방법으로 까세요.

### 미리 있어야 하는 것

| | 있어야 하는 것 | 어떻게 갖추나요 |
|---|---|---|
| 폰 | 인증 앱 | 아이폰은 들어 있는 **암호** 앱, 안드로이드는 Google Authenticator |
| 윈도우 10, 11 (64비트) | 없음 | |
| 맥 | Apple 명령어 도구 | `xcode-select --install` |
| | Node.js 22 이상, cloudflared | `./install.sh`가 받아 줍니다 |
| 리눅스 | python3, tmux, git, curl | `sudo apt install python3 tmux git curl` |
| | Node.js 22 이상, cloudflared | `./install.sh`가 받아 줍니다 |
| 도커 | Docker와 Compose | [Docker 설치](https://docs.docker.com/engine/install/) |

더 자세한 도움말(영어): [맥](docs/mac.md) · [화면이 있는 리눅스](docs/linux-desktop.md) · [리눅스 서버](docs/linux.md)

## AI에게 점검과 설치를 맡기려면

쓰는 AI에게 이 글을 그대로 붙여 넣으세요.

```text
https://github.com/FraxGen-Dev/knockPC 를 내 PC에 깔고 싶어.
먼저 AGENTS.md를 읽고, 거기 적힌 말이 맞는지 실제 코드로 확인해 줘.
위험한 점이 있으면 쉬운 말로 알려 주고, 내가 좋다고 하면 그때 설치해 줘.
비밀번호와 QR 코드, 6자리 숫자는 내가 직접 넣을게.
```

AI가 볼 내용은 [AGENTS.md](AGENTS.md)에 있습니다. 어디에 연결하는지, 무엇을 저장하는지, 코드의 어디를 보면 되는지 적어 두었습니다.

## 폰에서 쓰는 법

처음 접속하면 손가락이 움직이며 직접 보여 줍니다. **더보기(···)** 의 **사용법**에서 다시 볼 수 있습니다.

<img src="docs/img/tour-ko.gif" width="300" alt="처음에 나오는 움직이는 안내">

| 하고 싶은 것 | 이렇게 하세요 |
|---|---|
| 마우스 움직이기 | 화면에서 한 손가락을 밉니다 |
| 클릭 | 마우스의 왼쪽이나 오른쪽을 누릅니다 |
| 끌어서 옮기기 | 마우스 왼쪽을 누른 채 화면에서 손가락을 밉니다 |
| 모니터가 여러 대일 때 | 모서리의 번호를 누르거나, 마우스를 화면 끝에서 더 밉니다. 다음에는 마지막에 본 모니터가 열립니다 |
| 위아래로 넘기기 | 가운데 휠을 위아래로 밉니다 |
| 크게 보기 | 두 손가락을 벌립니다 |
| 글 쓰기 | 아래 키보드를 씁니다. Ctrl, Alt, F1 같은 키도 다 있습니다. **더보기(···)** 에서 폰 키보드로 바꿀 수도 있습니다 |
| 한 손으로 누르기 | 자주 누르는 키는 오른쪽이 더 크고, Esc와 Ctrl은 오른쪽에도 있습니다 |
| 말로 쓰기 | **마이크 그림**을 누르고 말한 뒤, 맞는지 보고 **쓰고 Enter**를 누릅니다 |
| 복사, 붙여넣기, 되돌리기 | **단축키(번개 그림)** 를 누릅니다. 내 버튼도 만들 수 있습니다 |
| PC로 사진이나 파일 보내기 | **주고받기(화살표 두 개)** 를 누릅니다. **다운로드 > KnockPC**에 들어가고, 바로 붙여넣을 수도 있습니다 |
| PC에서 복사한 것 가져오기 | 위에 나오는 **복사**나 **가져오기**를 누르거나 **주고받기**를 엽니다 |
| PC 소리 듣기 | **주고받기**에서 켭니다 |
| 언어, 키보드, 마우스 속도 바꾸기 | **더보기(···)** 를 누릅니다 |
| PC 화면에서 나가기 | **더보기(···)** 의 **나가기**를 누릅니다 |

화면을 만지는 것만으로는 클릭되지 않습니다.

**다른 PC에서 쓸 때는** Ctrl+C와 Ctrl+V가 두 PC 사이에서 그대로 통하고, 파일을 화면에 끌어다 놓아도 됩니다. 폴더는 통째로 보낼 수 없습니다. **주고받기**는 접속한 PC가 윈도우일 때 됩니다.

## 다른 사람도 들어오게 하기

**사용자 관리**를 엽니다. 사람을 추가하고, **보기만** 할지 **보기와 조작**까지 할지 고르고, 누가 접속했는지 보고, 로그아웃시킬 수 있습니다.

> **보기와 조작**은 그 사람을 내 PC 앞에 앉히는 것과 같습니다. 믿는 사람에게만 주세요.

## 안전한가요?

- 비밀번호와 내 폰의 숫자가 **둘 다** 맞아야 들어옵니다. 5번 틀린 기기는 주인이 설정에서 풀어 줄 때까지 막힙니다. 주인은 5번 틀려도 5분만 기다리면 됩니다.
- 검색 엔진과 봇은 들어오지 말라고 막아 둡니다(`robots.txt`). 로그인하지 않으면 볼 수 있는 것도 없습니다.
- 15분 동안 아무것도 하지 않으면 로그아웃됩니다. 1분 전에 미리 알려 줍니다.
- 계정은 내 PC에만 저장됩니다. 사용 정보를 모으거나 보내지 않습니다.
- 오가는 내용은 암호로 보호되며, 세계적인 인터넷 회사 [Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)의 무료 통로를 거칩니다.
- 복사, 파일, 소리는 **보기와 조작**을 받은 사람만 쓸 수 있습니다. 보낸 파일을 KnockPC가 여는 일은 없고, 어떤 파일이 오갔는지 기록에 남습니다.
- 말로 쓸 때 말을 글로 바꾸는 일은 폰의 브라우저가 하며, 보통 만든 회사(애플, 구글)를 거칩니다. KnockPC는 보내기를 누른 뒤의 글만 받습니다.
- 내 PC에서만 쓰세요. 회사 PC라면 먼저 허락을 받으세요.
- 계정 파일은 잠가 둡니다. 누가 KnockPC 폴더를 통째로 가져가도 열 수 없습니다.
- 윈도우에서는 KnockPC가 켜진 바로 그 PC로 들어오면 자기 화면을 열지 않습니다. 그 PC에서는 사용자 관리만 할 수 있습니다.

## 자주 묻는 것

**비밀번호를 잊었어요.** PC에서 KnockPC를 끄고, KnockPC 폴더의 `data` 안에 있는 `config.json`을 지운 뒤 다시 켜세요. 계정이 모두 지워지고 처음 화면이 나옵니다.

**폰에서 연결이 안 돼요.** PC가 켜져 있고 인터넷이 되는지, 원격 접속이 켜져 있는지 보세요. 주소가 바뀌므로 지금 보이는 QR 코드를 다시 찍으세요.

**새 버전으로 바꾸려면요?** (윈도우, 3.0.2부터) KnockPC를 켜 둔 채로 새 파일을 같은 폴더에 넣습니다. 이름이 겹치면 *두 파일 모두 유지*를 고르세요. 새 파일을 두 번 누르면 주소와 로그인이 그대로 이어집니다. 그 뒤에 옛 파일을 지우면 됩니다.

**KnockPC를 다른 PC로 옮기려면요?** 계정은 옮겨지지 않습니다. 새 PC에서 받아 처음부터 만드세요.

**PC가 잠겨 있어요.** 윈도우라면 **윈도우 비밀번호로 열기**를 누르세요.

## 개발자에게

만든 방식과 다른 시스템을 더하는 법은 [docs/platform.md](docs/platform.md)에 있습니다. 언어를 더하려면 `web/words/en.js`를 복사하세요. `npm test`로 확인합니다. 윈도우 프로그램은 `native`에 있고, [GitHub가 이 코드로 직접 만듭니다](.github/workflows/release.yml). 직접 만들려면 `npm ci`, `node native/pack.mjs`를 하고 `native`에서 `cargo build --release -p knockpc`를 합니다.

보안 문제를 찾으셨나요? 자세한 내용은 공개된 곳에 쓰지 말아 주세요. **Security → Report a vulnerability**가 보이면 그곳에, 없으면 연락처만 묻는 글을 남겨 주세요.

[MIT 라이선스](LICENSE). [ws](https://github.com/websockets/ws), [qrcode](https://github.com/soldair/node-qrcode), [xterm.js](https://github.com/xtermjs/xterm.js), [IronRDP](https://github.com/Devolutions/IronRDP), [Pretendard](https://github.com/orioncactus/pretendard), [Noto Sans SC](https://github.com/notofonts/noto-cjk)를 씁니다. 윈도우의 연결 기능은 [cloudflared](https://github.com/cloudflare/cloudflared)를 따라 만들었으며, KnockPC는 Cloudflare가 만든 것이 아닙니다.
