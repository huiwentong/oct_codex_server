# Codex 个人服务 · OpenAI 兼容接口

服务基址为 `https://<主机地址>:8787/v1`。每把 API Key 只对应一个模型，全部密钥都可单独删除。服务启动时不自动签发 API Key。所有密钥共用本机登录的 ChatGPT 个人额度。**仅本人使用**。本地密钥和申请码只用于这台主机，请勿转发或填到其他服务。[OpenAI 账号使用说明](https://help.openai.com/en/articles/10471989-openai-account-sharing-policy)

## Windows 一键部署

在新机器上安装 Node.js 24 或更高版本、Codex，用 ChatGPT 登录 Codex。使用准备长期运行服务的 Windows 账号。安装器需要 Windows PowerShell 5.1，检查运行环境但不自动下载软件。

1. 在 Git Bash 中执行 `git clone https://github.com/huiwentong/oct_codex_server.git`，打开 `oct_codex_server` 目录。已有仓库可在目录内执行 `git pull`。
2. 双击 [Install.cmd](Install.cmd)。首次安装检测已连接网卡，优先物理网卡，再优先有默认路由且路由和接口综合指标较低的网卡。默认端口为 `8787`。安装器从实际 IPv4 地址和前缀生成 `settings.json`。
3. 安装器生成或复用 HTTPS 证书，启动服务并检查健康状态。Windows 请求管理员权限时确认防火墙步骤。仅此步骤需要提权。安装器会生成 `client/endpoint.json`、`client/server.pem` 和 `Personal-Codex-Client.zip`。
4. 双击 [ApplyKey.cmd](ApplyKey.cmd) 申请模型密钥。新主机首次启动没有推理密钥。按终端显示的完整基址连接，在其他设备使用新主机生成的客户端包。不要从旧机器复制登录数据、管理凭据或证书私钥。

可选命令在项目根目录的 PowerShell 中运行。以下各行独立使用。

```powershell
# 只检查环境与预选的地址，不写配置、不启停服务、不改防火墙
.\Install.cmd -CheckOnly

# 新装时指定本机已有的 IPv4 和端口，适用于多网卡主机
.\Install.cmd -Address 10.20.5.10 -Port 8787

# 仅在入站规则由管理员另行维护时使用
.\Install.cmd -SkipFirewall
```

重新运行时以现有 `settings.json` 为准，不覆盖自定义端口、模型密钥或性能设置。旧配置缺少 `allowedSubnets` 时，升级保留原先以监听地址为基准的 /24 范围及 `additionalClients`。安装器不会把该范围自动扩大到整张网卡所在的大网段。IP 已不属于本机时，请先修正配置。地址、端口或证书需要更换时，先停止旧实例，再运行安装器。相同地址上的服务需要加载变更时，安装器会检查是否空闲，繁忙时停止安装，空闲时重启。重启会清空临时会话和未使用的申请码。

### 遇到服务数据目录所有者错误

若旧版安装器提示 `The service state directory must belong to the current Windows account`，请在仓库内执行 `git pull --ff-only`，使用登录 Codex 的 Windows 账号正常双击 `Install.cmd`。只需在防火墙步骤确认提权。也可先在 PowerShell 中运行 `.\Install.cmd -CheckOnly` 查看检查结果。

新版在创建 `%LOCALAPPDATA%\PersonalCodexServer` 时明确指定当前账号为所有者。若旧版留下管理员组所有的空目录，安装器会尝试修复。已有其他所有者的数据目录不会被自动接管。请使用原安装账号，保留目录中的证书、密钥及统计文件。

## 配置允许访问的网段

[settings.example.json](settings.example.json) 是完整模板。默认只允许检测到的本机网段。下例是 `settings.json` 的网络字段，请在保留其他字段的前提下按需修改。

```json
{
  "address": "10.20.5.10",
  "port": 8787,
  "allowedSubnets": ["10.20.4.0/23", "172.16.8.0/24"],
  "additionalClients": ["10.30.5.14"],
  "firewallProfiles": ["Domain", "Private"]
}
```

- `address` 必须是网卡上实际分配的单播 IPv4。端口为 1024 至 65535。没有固定的公司网段要求，不支持通配监听、回环、链路本地地址或 IPv6。
- `allowedSubnets` 接受标准 IPv4 网络地址和 /1 至 /32 前缀。例子中的 `10.20.4.0/23` 覆盖 `10.20.4.x` 和 `10.20.5.x`。请填写网络地址，不能写成 `10.20.5.10/23`。不接受 `*` 或 `0.0.0.0/0`。
- `additionalClients` 接受额外的单个 IPv4。两个列表取并集，每个请求仍需有效密钥。明确填写 `"allowedSubnets": []` 时不会自动允许同网段。两个列表都为空时，仅主机自己可访问，安装器移除本服务的入站规则。
- `firewallProfiles` 控制规则在哪些 Windows 网络类型生效。首次安装按网卡选择 `Domain`、`Private` 或 `Public`。首次自动识别到公用网络时，核对来源后输入 `YES` 才会继续。未能识别时默认采用域和专用网络。仅在信任该网络时启用公用网络。规则同时限制程序、TCP 端口、本机 IP 和来源名单。详见 [Microsoft 防火墙规则说明](https://learn.microsoft.com/powershell/module/netsecurity/new-netfirewallrule)。
- 修改访问范围后重新运行 `Install.cmd` 同步服务和防火墙。若 Windows 拒绝提权，服务可能已启动，防火墙尚未同步。修复权限后重新运行安装器。网络间还需已有可达路由。

本机的 `settings.json`、证书、凭据和客户端压缩包均不纳入版本控制。

## 申请模型密钥

1. **在服务主机上**双击 [ApplyKey.cmd](ApplyKey.cmd)。终端通过 Codex 的 [model/list](https://learn.chatgpt.com/docs/app-server) 加载可选模型。输入模型左侧的数字并回车，每次生成一把新密钥，无需重启。相同模型可以申请多把密钥。输入 R 刷新，Q 退出。
2. 保存终端显示的 Base URL、Model、Key ID 和 API Key。**新密钥明文只显示一次**。输入 T 可直接用它聊天，输入 /exit 结束聊天。需要查看或删除已签发的密钥时，在主机菜单输入 K。
3. **在本人另一台电脑上**，先在服务主机的申请菜单输入 C，生成一个有效期 10 分钟、成功签发一次后失效的申请码。将新版 `Personal-Codex-Client.zip` 解压到已允许的电脑，打开里面的 `ApplyKey.cmd`，输入申请码后选择模型。服务重启会使未用的申请码失效。发码和撤销操作仅允许在主机上用本人的 Windows 账号执行。
4. 调用时沿用 `Authorization: Bearer <API_KEY>`。GET /v1/models 仅返回这把密钥的模型。标准 SDK 应传入终端显示的 model。若明确指定其他模型则返回 404 model_not_found。直接发送 JSON 时可省略 model，服务会自动采用当前密钥绑定的模型。

### 管理现有密钥

在服务主机双击 [ApplyKey.cmd](ApplyKey.cmd)，输入 **K**。列表显示每把密钥的预览（如 `sk-local-Ab12****Xy89`）、关联模型、Key ID 和签发时间。只显示随机部分首尾各 4 个字符。所有密钥都带序号，包括升级时迁入的密钥。可删除最后一把密钥，重启后列表仍为空。此时仍可查看状态、申请新密钥。

- 旧版签发的密钥首次使用前显示“待识别”。它的模型和 Key ID 仍可查看。下次认证成功后按 R 刷新，或者在管理菜单输入 V，在本机终端中验证旧密钥。该操作只查询模型列表，不发起推理。
- 输入列表序号，核对密钥预览、模型和 ID，再输入大写 `REVOKE` 确认删除，其他输入取消。删除立即失效，终止该密钥的推理并清除其会话缓存。同模型的其他密钥继续有效。删除后列表自动刷新，直接回车返回。

### 用量、缓存和默认推理

主机上打开 `ApplyKey.cmd`，用以下菜单查看。其他设备的申请码和模型 API Key 都不能访问管理统计。

| 按键 | 功能 |
| --- | --- |
| K | 查看所有密钥及今日请求数、总 Token、输入缓存命中率，按序号删除 |
| U | 显示每把密钥的用量详情。T 切换今日和累计，R 刷新，回车返回 |
| E | 按密钥设置该模型支持的默认推理档位。新请求立即生效，显式传入的 reasoning.effort 或 reasoning_effort 优先 |

- 计数从部署统计功能后开始。每次进入推理的请求在结束时计入，包括失败或中断的请求。鉴权失败、入参错误和只查询状态不计入。按主机本地时间跨日，显示当日和累计两组数。失败、缺用量可重叠。
- 缓存命中率 = 上游报告的命中输入 Token 总和 ÷ 已报告的输入 Token 总和。缺少完整用量的请求单独计数，没有可计算的输入时显示 `--`。输出已含推理，输入已含缓存命中。线程复用次数只说明沿用临时会话。实际命中和订阅额度消耗由上游决定。
- 统计只将密钥 ID、日期和汇总数字写入 `%LOCALAPPDATA%\PersonalCodexServer\key-usage.json`，不写入提示词、工具参数、密钥明文或回复。重启保留统计。删除一把密钥也清除该密钥的本地统计。服务异常退出前未完成的请求可能未记录。
- 统计文件无法读取时服务保留原文件，在内存中重新统计并在 U 菜单显示警告。可在停服后检查文件，修复或备份并移走损坏的文件，再启动服务。

### 会话复用和自动压缩

Responses 支持 `previous_response_id` 或完整历史续接，Chat 按原协议携带历史。全新问题无需传历史。保留相同的指令、工具集、推理档位和模型，按顺序追加新内容。传入 `previous_response_id` 时只需提交增量输入，避免自己再拼一份历史。工具结果须与工具调用的 call_id 对应。

- 仅当密钥、请求类型、模型、工具、指令、推理设置和已完成的历史前缀都匹配时，才复用空闲的临时 Codex 线程。字符串 `prompt_cache_key` 可进一步区分对话，服务不会把它作为身份凭据或原样转交给 Codex。相同内容的独立首轮请求仍会分别生成。
- 服务保持发往 Codex 的工具别名与排列稳定。能安全续接时只注入新增消息，待处理工具只接收客户端提供的真实结果。并发分支、改写历史、改变配置或线程被回收时以请求提供的完整历史重新开始。已提交推理的请求中途失败不会自动重发，防止重复消耗。
- `store:false` 不建立可查询的响应记录。为了接续客户端重传的完整历史，临时线程在内存中最多空闲 600 秒，含该轮上下文。节点侧只索引前缀摘要。撤销密钥或关闭服务会销毁相关线程。要禁用跨请求复用，把 `maxIdleSessions` 设为 0。
- 主机 `settings.json` 的 `maxIdleSessions` 默认 6，`sessionIdleSeconds` 默认 600。超限时先回收最早空闲的线程。活动推理仍按并发队列管理，无新增推理超时。Status.cmd 可查看 idleSessions。
- `autoCompactTokens` 默认 96000，通过 Codex 原生 `model_auto_compact_token_limit` 控制，0 表示采用 Codex 自身的默认值。Responses 单项 `context_management` 的 compaction 阈值在 16384 至 1000000 之间时优先采用。压缩可能增加一次推理并遗漏细节，实际触发受模型上下文窗口和 Codex 版本约束。不会在网关截断原始消息，也不保证超大首轮请求都能被模型接受。
- [OpenAI 提示词缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching) 和 [Codex 配置参考](https://learn.chatgpt.com/docs/config-file/config-reference) 提供缓存前缀和压缩阈值的更多说明。

**新密钥测试**　在解压后的客户端目录打开 PowerShell，前两行把密钥读入当前终端。脚本自动查询该密钥绑定的模型。

```powershell
$secret = Read-Host 'API Key' -AsSecureString
$env:CODEX_LAN_API_KEY = [Net.NetworkCredential]::new('', $secret).Password
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Ask.ps1 -Models
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Ask.ps1 -Responses -Prompt "你好"
Remove-Item Env:CODEX_LAN_API_KEY
```

## 连接

1. 在服务主机双击 `Start.cmd`，等待健康检查成功。已启动时可直接运行 `Status.cmd`。
2. 通过 `ApplyKey.cmd` 选模型申请新密钥，或使用已保存的有效密钥。无需客户端证书、域账户证书或 ChatGPT 登录令牌。
3. 在兼容客户端填写申请时显示的基址和模型，将密钥填入 API Key 框。只在请求头传密钥，不放到 URL。若客户端自行追加 /v1，则基址仅填到端口。
4. 服务使用自签名 HTTPS 证书。把主机生成的 `client/server.pem` 指定为此连接的验证证书。只信任从这台主机取得的文件。不要关闭 TLS 校验。不能指定验证证书的应用需要受其信任的服务端证书才能连接。
5. 其他本人设备可解压 `Personal-Codex-Client.zip` 后双击 `Chat.cmd`，输入密钥。包内只有客户端代码、地址、公开证书和示例。旧版双向认证客户端已失效。

### PowerShell 快速测试

在服务主机的 `app server` 目录运行。按提示输入已保存的密钥，输入时不回显。以下命令可各自执行，前提是已设置 $key。Windows curl 使用公开证书和预置 UTF-8 请求文件。

```powershell
$secret = Read-Host 'API Key' -AsSecureString
$key = [Net.NetworkCredential]::new('', $secret).Password
$env:CODEX_LAN_API_KEY = $key
$base = (Get-Content -Raw .\client\endpoint.json | ConvertFrom-Json).url + '/v1'

"Authorization: Bearer $key" | curl.exe --noproxy "*" --cacert .\client\server.pem -sS -H "@-" "$base/models"

"Authorization: Bearer $key" | curl.exe --noproxy "*" --cacert .\client\server.pem -sS -H "@-" -H "Content-Type: application/json" --data-binary "@.\client\response.json" "$base/responses"

"Authorization: Bearer $key" | curl.exe --noproxy "*" --cacert .\client\server.pem -sS -H "@-" -H "Content-Type: application/json" --data-binary "@.\client\chat.json" "$base/chat/completions"
```

上述 JSON 文件以 gpt-6.3-astra 为例。按需修改或省略 JSON 的 model。只想取得回答文本时，使用简化脚本。脚本读取 CODEX_LAN_API_KEY。主机和其他设备使用同样的认证方式。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\client\Ask.ps1 -Responses -Prompt "写一句中文问候语"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\client\Ask.ps1 -Prompt "解释一下 VEX"
```

### Python 官方 SDK

安装 `openai` 和 `httpx`，或用 uv 临时运行。[示例代码](client/example.py) 使用指定的证书验证服务器，支持普通响应和流式回复。

```powershell
$secret = Read-Host 'API Key' -AsSecureString
$env:CODEX_LAN_API_KEY = [Net.NetworkCredential]::new('', $secret).Password
uv run --no-project --with openai --with httpx python .\client\example.py
Remove-Item Env:CODEX_LAN_API_KEY
```

## 接口和保存规则

| 方法和路径 | 功能 |
| --- | --- |
| GET /v1/models 和 /v1/models/{model} | 查询模型列表、模型详情 |
| POST /v1/responses | 字符串、消息与工具结果数组、tools、tool_choice、parallel_tool_calls、instructions、previous_response_id、reasoning.effort、text.format、stream |
| POST /v1/responses/compact | 把已有对话压缩为一条可重放的助手文本摘要，返回 response.compaction，使用一次真实推理 |
| GET 或 DELETE /v1/responses/{id} | 读取或删除已保存响应 |
| GET /v1/responses/{id}/input_items | 分页查看输入消息 |
| POST /v1/chat/completions | messages、tools、tool_choice、parallel_tool_calls、reasoning_effort、response_format、stream 和 stream_options.include_usage |
| GET /v1/chat/completions | 列出显式保存的对话，支持 model 和 metadata 筛选 |
| GET 或 DELETE /v1/chat/completions/{id} | 读取或删除已保存对话 |
| GET /v1/chat/completions/{id}/messages | 分页查看请求消息 |
| POST /v1/completions | 旧版文本 prompt，支持普通与流式回复 |
| GET /healthz | 本地扩展。查看模型、正在推理数 active、排队数 queued、接收请求数 receiving 和并发配置，不发起推理 |

- 请求示例见 [Responses](client/response.json) 和 [Chat](client/chat.json)。Responses 的 HTTP 文本在 `output[0].content[0].text`，官方 Python SDK 提供 `response.output_text`。Chat 读取 `choices[0].message.content`。旧版 Completions 读取 `choices[0].text`。
- Responses 以具名 SSE 事件流输出，每个事件有递增的 sequence_number，区分进度和最终回答，成功时以 response.completed 结束。Chat 和旧版 Completions 使用 data 块，最后为 `[DONE]`。Chat 开启 stream_options.include_usage 时，结束前会多一个 choices 为空的用量块。为兼容本机 SDK 严格校验，旧版 Completions 在推理结束时发送完整文本块及 finish_reason。需要增量文本请使用 Responses 或 Chat。
- Responses 默认 store=true。Chat 默认 store=false。查询、删除、列出对话及使用 previous_response_id 必须使用原请求的同一把密钥。每条记录只在本机内存中保存 30 分钟，全服务合计最多 64 条，达到上限会淘汰最早一条。重启会清空，传 `"store":false` 可关闭本次记录。删除一条不会回溯删除已生成的后续记录。上游仍按所登录账号的数据设置处理请求。
- 用量来自 Codex 实际上报，包含上游指令与历史上下文。未上报时不编造数值。用量不代表个人订阅剩余额度。
- 失败时返回 HTTP 状态码和 error 对象，含 message、type、param 和 code。401 表示密钥错误或已撤销，400 表示参数错误，404 表示资源不存在或模型不匹配，413 表示请求过大，429 表示上游限流，502 表示上游出错，503 表示请求被取消或本地队列已满。流已经开始后的错误通过流内事件返回。

## 并发和等待

`settings.json` 的 `maxConcurrent` 默认为 2，`maxQueued` 默认为 12。各密钥共享这些名额。上传和校验完成的请求按顺序等待，排队与推理没有总时限。断开连接、撤销密钥或停服会取消对应任务。为限制内存占用，上传中的请求也占用总容量。流式请求每 12 秒发送 SSE 注释保活。中间网关和客户端仍可能自行超时。

- 用 `Status.cmd` 查看当前并发和排队状态。排队请求会返回 `x-codex-queue-position`，开始发送响应前已出队时还有 `x-codex-queue-wait-ms`。
- 本地总容量用尽返回 503、`queue_full` 和 `x-codex-limit-source: local_queue`。上游限流返回 429、`rate_limit_exceeded` 和 `x-codex-limit-source: upstream`。两者都有 Retry-After 建议。若 SSE 已开始，请检查流内错误。第三方网关可能单独限流或改写响应头。

## 图片输入

Responses 的 user 消息可混合多个 `input_text` 和 `input_image`。图片项的 `image_url` 是字符串，`detail` 可选 auto、low、high 或 original。Chat Completions 可混用 `text` 和 `image_url`，图片地址放在 `image_url.url`。图文顺序会保留到下一轮历史。

建议客户端将本地图片编码为 `data:image/png;base64,...` 等数据 URL，可用 PNG、JPEG、WebP 和 GIF。服务会向上游传递符合格式的 HTTPS 域名图片链接，能否读取取决于上游。不会在本机打开路径或下载链接，不接受 file_id、file://、主机文件路径或 IP 地址链接。若客户端只需要单次看图，建议使用 `store:false`，避免将图片留在本机的临时响应缓存中。

## 客户端工具调用

工具在发起请求的客户端执行。客户端负责检查工具名、参数、权限和用户授权，只回传必要的结果。服务端只把工具声明转换成隔离线程的动态工具。收到模型的调用意图后，本轮 HTTP 响应结束，推理名额随即释放。请保留客户端沙箱和审批设置。

1. Responses 请求中的 `tools` 可声明 `function`、`custom` 和 `namespace`。兼容 Codex 在 `input` 内发送的 `additional_tools`。可以使用 `tool_choice` 的 `auto`、`none`、`required` 或按名称指定一个已声明工具。指定时只把该工具交给模型，要求调用却没有生成调用会报错。设置 `parallel_tool_calls:false` 时每轮最多返回一个调用。
2. 遍历 `response.output`。对 `function_call` 解析 `arguments`，对 `custom_tool_call` 读取原始 `input`。把每个工具的结果作为 `function_call_output` 或 `custom_tool_call_output` 回传，沿用对应的 `call_id`。其中 `output` 可以是文本字符串，或包含 `input_text` 和 `input_image` 的数组。流式请求可读取 `response.output_item.done`，也可使用 `response.completed` 中的完整列表，避免重复执行。参数在单个 delta 中发送。
3. 默认保存时，后续请求使用同一把密钥，传入 `previous_response_id` 和本轮全部结果。若使用 `store:false`，请依次重传原输入、完整的 `response.output` 和对应的结果。需要继续使用工具时再次传入声明。每个调用只能有一个对应结果。
4. Chat Completions 使用 `message.tool_calls` 及 `finish_reason: "tool_calls"`。追加该 assistant 消息，再按调用逐条追加含 `tool_call_id`、`content` 的 `role: "tool"` 消息。可参看 [SDK 往返示例](sdk_tools_check.py)。

自定义工具内部映射为带单个字符串参数的函数。Lark 或正则语法作为模型提示，客户端仍需校验输出及参数。服务不执行托管搜索、图片生成等工具，和客户端工具混用时只提供客户端工具，仅有托管工具时返回 400。

支持客户端执行的 `tool_search`、对应的 `tool_search_call` 与 `tool_search_output`、`allowed_tools` 子集、`max_tool_calls` 以及旧版 Chat 的 `functions` 和 `function_call`。重复的历史工具声明不能覆盖本轮同名工具。历史中的 shell、apply_patch、clock 调用按普通调用记录转换，不在主机运行。支持内联 UTF-8 文本附件。工具的内联音频仅做协议映射，是否可用取决于上游模型。

## 兼容范围

逐字段结果见 [SDK 兼容性检查](SDK_COMPATIBILITY.md)。请求支持未压缩 JSON、zstd、gzip、br 和 deflate 编码。若设置了请求体上限，按解压后的字节数检查。可以用 `item_reference` 引用同一把密钥保存的输入或输出项。

- 响应头 `x-codex-ignored-parameters` 标出已接收但没有应用的提示，包括 prompt_cache_retention、prompt_cache_options、client_metadata、priority 档位、采样、推理摘要、无法映射的压缩配置和部分 include 选项。不会回传内部推理数据。请求 priority 不保证加速。
- `x-codex-adjusted-parameters` 标出近似处理的参数。有效但不可用的推理档位就近匹配，max_tokens、max_completion_tokens 和 max_output_tokens 作为长度提示传给模型，不能保证精确截断。JSON 对象模式和非严格 schema 会验证输出是 JSON 对象，非严格模式不保证每个字段约束。Chat 支持 stop 并处理跨增量的停止序列。
- 独立压缩接口返回明文摘要消息。将其 output 和下一轮问题一起发回即可，摘要可能遗漏细节。服务不生成官方加密压缩项，不读取其他服务的加密会话。显式压缩会消耗模型额度。

本服务实现 OpenAI 的图文输入、文本回复和客户端工具接口子集。新对话启动独立临时线程，符合复用条件的后续请求接续原线程。通过 thread/inject_items 按原顺序注入消息、调用和结果，system 映射为 developer，Responses 顶层 instructions 仅用于本轮。应用验证隔离状态，禁用本机内置工具和 MCP。未开放原生 JSON-RPC、账号管理、命令或文件接口。

Responses 与 Chat Completions 都可以以 user、developer、system、assistant 消息或已配对的工具结果结束。末尾是 user 纯文本时，把这条文本交给 turn/start。其他情况通过空的 turn/start 输入从完整历史继续生成，保留助手消息的 phase，不插入额外的用户提示。Responses 只有 instructions 或有可用的 previous_response_id 时，也可省略 input 或传入空数组。只有推理元数据或工具声明，且没有可用历史或指令时，返回 400。每个工具调用仍须提供匹配的结果。

- 新密钥的推理等级和默认档位取自签发时的 Codex 模型列表。模型能否实际使用取决于当前账号的权限与额度。服务拒绝未经请求的模型替换。支持严格 JSON Schema 对象输出，要求 strict=true 且根对象 additionalProperties=false。
- 服务及新版 PowerShell、Python 客户端均未设置推理总时限。Status.cmd 返回的 inferenceTimeout 为 null。网络断开、停服、撤销密钥或上游停止均可能中止推理。其他客户端或反向代理可能有自己的超时。连接、请求上传及模型列表查询仍保留各自的超时。
- 服务默认不限制请求体字节数、输入字符数或单次请求的消息条数。并发和队列设置修改后需重启生效。
- `settings.json` 中 `maxRequestBytes` 为 0 表示不设请求体上限。若以后需要限制，将其改为正整数字节数并重启，例如 10485760 对应 10 MiB。固定长度和分块传输都按实际字节数检查。可用 Status.cmd 查看运行中的设置。
- 超大请求仍受主机内存、运行时、Codex 和模型上下文窗口约束，服务不自动截断输入。传输大文本时建议设置 `"store":false`，避免在本机缓存大段历史。
- 目前没有 WebSocket、云端 conversation、后台任务、多候选、logprobs、图片生成、通用二进制文件、音频生成或嵌入。Codex 自定义提供方应使用 Responses HTTP 和 SSE。未识别的有效载荷仍会返回 400，未实现路径返回 404。
- 参考 [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create)、[Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[流式事件](https://developers.openai.com/api/reference/resources/responses/streaming-events) 和 [Codex App Server](https://learn.chatgpt.com/docs/app-server)。

## 运维

服务运行于登录用户的后台进程，未配置开机自启。锁屏不影响服务，关机或注销后需重新启动。需要 Windows PowerShell 5.1、Node.js 24 及已登录的 Codex。主机只监听配置的地址。服务和 Windows 防火墙共用 settings.json 中的网段及单机地址列表。

如果客户端 IP 不在现有列表中，按需更新 allowedSubnets 或 additionalClients，在服务空闲时重新运行 Install.cmd。无需更换密钥或证书。若 TCP 可达但 TLS 握手失败，先检查来源地址。服务只保留最近一次远程连接的时间、IP、握手状态和协议版本或错误代码，位置为 `%LOCALAPPDATA%\PersonalCodexServer\last-connection.json`，不记录请求头或对话内容。

| 文件 | 用途 |
| --- | --- |
| Install.cmd | 检查环境、选择网卡、配置 HTTPS 与防火墙、启动并打包客户端 |
| Start.cmd、Status.cmd、Stop.cmd | 后台启动、检查和停止。停服会中断当前生成 |
| ApplyKey.cmd | 选择模型、签发新密钥、生成其他设备的申请码，按 K 查看密钥首尾、关联模型并选择删除 |
| ShowKey.cmd、RotateKey.cmd | 旧快捷方式，均转到 ApplyKey.cmd。如需轮换，先申请新密钥并更新客户端，再在 K 菜单删除旧密钥 |
| Get-ApiKey.ps1 | 兼容旧脚本，仅使用 CODEX_LAN_API_KEY 或手动输入，不从服务读取密钥 |
| Renew.cmd | 停服后重签服务端证书，有效期 365 天。密钥保持不变，客户端需更新信任文件 |
| AllowFirewall.cmd、RemoveFirewall.cmd | 管理指定入站规则，需要管理员权限 |
| Package.ps1 | 仅打包允许分发的客户端文件。证书或地址改变后，执行 powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Package.ps1 |

服务端私钥和独立的主机管理凭据由 Windows DPAPI 加密，保存在 `%LOCALAPPDATA%\PersonalCodexServer`。唯一的推理密钥清单是该目录的 `model-keys.json`，保存摘要、掩码预览、标识、时间、模型及推理配置。管理凭据不在客户端包内，不能调用模型。Status.cmd 通过主机管理接口 /admin/health 查看服务状态及 keyCount，不依赖任何推理密钥。

升级时，旧版 `access.dpapi` 对应的密钥保留原值和模型，以普通记录加入清单。迁移提交后，系统将旧文件改名为 `access.dpapi.retired` 留作加密备份。服务不会读取该备份用于认证或重新签发。删除密钥后备份不能使密钥恢复生效。若 IP 或端口变化，先停服，更新 settings.json 中的 address、port 和允许网段，再运行 Install.cmd，使用新生成的证书和客户端包。

防火墙模拟检查运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test_firewall.ps1`，不会修改真实规则。离线回归测试运行 `node --test test.mjs sessions.test.mjs network.test.mjs`，使用临时证书和回环网络，需要 OpenSSL。设置上述 CODEX_LAN_API_KEY 后可执行 `uv run --no-project --with openai --with httpx python sdk_check.py` 做 SDK 严格校验。增加 `--live` 会发送四个简短的真实推理请求。

运行 `uv run --no-project --with openai --with httpx python sdk_tools_check.py` 会发送六个简短的真实推理请求。测试仅回传固定文本，涵盖函数、自定义工具、两种历史续接方式以及 Chat Completions。

运行 `uv run --no-project --with openai --with httpx python sdk_images_check.py` 会将一张双色测试图分别作为 Responses 消息、工具结果和 Chat 消息发送，进行三次真实推理并核对颜色顺序。

## 升级后检查

1. `node --test test.mjs sessions.test.mjs network.test.mjs` 使用临时证书和回环端口验证路由、鉴权、隔离、压缩请求、图文、工具、排队和返回格式。
2. `uv run --no-project --with openai --with httpx python sdk_audit.py --write` 读取 SDK 顶层参数列表，若出现未覆盖字段会中止并报告。响应通过 SDK 的严格模式解析，全程使用模拟传输。
3. `node codex_wire_check.mjs` 在临时目录中启动本机 Codex，连接本地模拟端点，验证两轮 SSE 和固定的 text(37) 工具调用。无需真实模型密钥。
4. `uv run --no-project --with openai --with httpx python sdk_gateway_check.py` 会进行五次真实模型请求，检查压缩、续接、JSON、旧版流和工具发现。

`node session_check.mjs --live` 使用三次简短真实请求验证工具接续和下一轮对话。`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test_keys.ps1 -Cache` 使用临时测试密钥发起两次真实请求，核对加权命中率与输入、总量。两项测试均会消耗主机账号额度，默认使用 gpt-5.6-luna。
