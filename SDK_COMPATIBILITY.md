# OpenAI SDK 兼容性检查

使用 openai-python 3.76.1，逐项检查四个接口共 102 个顶层字段，含各接口重名字段。共运行 120 个离线用例，99 个成功响应经 SDK 严格解析，其余验证预期的参数错误。

每个字段使用一组代表值。成功接收只说明该组合通过测试，不能推及所有嵌套字段、取值或模型。例如 n=2、background=true 会拒绝，n=1、background=false 可以使用。service_tier 使用 priority，stream_options 使用 include_obfuscation=true，max_tokens 等只提供长度提示。压缩接口使用助手文本摘要，限制见 [服务说明](README.md)。

执行 sdk_audit.py --write 可更新本表。测试不读取个人密钥，也不发起网络请求。

## responses

| 测试结果 | 字段 |
| --- | --- |
| 明确拒绝 | `access_programs`, `background`, `background_options`, `conversation`, `moderation`, `prompt`, `top_logprobs` |
| 仅兼容接收 | `context_management`, `image`, `include`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `safety_identifier`, `service_tier`, `storage_routing`, `stream_options`, `temperature`, `top_p`, `truncation` |
| 已验证接收 | `input`, `instructions`, `max_tool_calls`, `metadata`, `model`, `parallel_tool_calls`, `previous_response_id`, `reasoning`, `store`, `stream`, `text`, `tool_choice`, `tools`, `user` |
| 近似处理 | `max_output_tokens` |

## compact

| 测试结果 | 字段 |
| --- | --- |
| 仅兼容接收 | `image`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `safety_identifier`, `service_tier`, `tools` |
| 已验证接收 | `input`, `instructions`, `model`, `previous_response_id`, `reasoning` |

## chat

| 测试结果 | 字段 |
| --- | --- |
| 明确拒绝 | `audio`, `logit_bias`, `logprobs`, `moderation`, `n`, `prediction`, `top_logprobs`, `web_search_options` |
| 仅兼容接收 | `frequency_penalty`, `presence_penalty`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `safety_identifier`, `seed`, `service_tier`, `stream_options`, `temperature`, `top_p`, `verbosity` |
| 已验证接收 | `function_call`, `functions`, `messages`, `metadata`, `modalities`, `model`, `parallel_tool_calls`, `reasoning_effort`, `response_format`, `stop`, `store`, `stream`, `tool_choice`, `tools`, `user` |
| 近似处理 | `max_completion_tokens`, `max_tokens` |

## completions

| 测试结果 | 字段 |
| --- | --- |
| 明确拒绝 | `best_of`, `echo`, `logit_bias`, `logprobs`, `n`, `suffix` |
| 仅兼容接收 | `frequency_penalty`, `presence_penalty`, `seed`, `stream_options`, `temperature`, `top_p` |
| 近似处理 | `max_tokens` |
| 已验证接收 | `model`, `prompt`, `stop`, `stream`, `user` |
