"""Inventory the installed SDK. No credentials, inference or network required."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import subprocess

import httpx
import openai
from openai.types.responses.response_create_params import ResponseCreateParamsStreaming
from openai.types.responses.response_compact_params import ResponseCompactParams
from openai.types.chat.completion_create_params import CompletionCreateParamsStreaming as ChatParams
from openai.types.completion_create_params import CompletionCreateParamsStreaming as TextParams

ROOT = Path(__file__).resolve().parent
MODEL = "gpt-6.3-astra"
TYPES = {"responses": ResponseCreateParamsStreaming, "compact": ResponseCompactParams,
         "chat": ChatParams, "completions": TextParams}
BASE = {"responses": {"input":"test"}, "compact":{"input":"test"},
        "chat":{"messages":[{"role":"user","content":"test"}]}, "completions":{"prompt":"test"}}
FN = {"name":"lookup","description":"Test only",
      "parameters":{"type":"object","properties":{"query":{"type":"string"}}}}
VALUES = dict(
    model=MODEL, input="test", messages=BASE["chat"]["messages"], instructions="test",
    reasoning={"effort":"high"}, reasoning_effort="high", store=True, stream=True,
    stream_options={"include_obfuscation":True}, service_tier="priority",
    prompt_cache_key="test", prompt_cache_retention="24h", prompt_cache_options={"mode":"auto"},
    safety_identifier="test", storage_routing={"routing_key":"test"}, temperature=0.5, top_p=0.8,
    max_completion_tokens=512, max_tokens=512, max_output_tokens=512, max_tool_calls=2,
    metadata={"key":"value"}, user="test", include=["reasoning.encrypted_content"],
    tools=[{"type":"function",**FN}], tool_choice="auto", parallel_tool_calls=True,
    text={"format":{"type":"text"}}, response_format={"type":"json_object"},
    context_management=[{"type":"compaction","compact_threshold":50000}],
    background=True, background_options={"completion_window":"soonest"}, access_programs={"cyber":"standard"},
    image={"context_compression":"auto"}, conversation="conv_example", previous_response_id="resp_prior",
    truncation="auto", prompt={"id":"pmpt_example"}, moderation={"model":"test"},
    logprobs=True, top_logprobs=3, logit_bias={"123":1}, seed=42, frequency_penalty=0.5, presence_penalty=0.5,
    modalities=["text"], audio={"format":"wav","voice":"test"}, verbosity="low", stop=["STOP"],
    web_search_options={"search_context_size":"low"}, prediction={"type":"content","content":"test"},
    n=2, functions=[FN], function_call={"name":"lookup"}, echo=True, best_of=2, suffix="test",
)
BLOCKED = {
    "responses":{"access_programs","background","background_options","conversation","moderation","prompt","top_logprobs"},
    "chat":{"audio","logit_bias","logprobs","moderation","n","prediction","top_logprobs","web_search_options"},
    "compact":set(),
    "completions":{"best_of","echo","logit_bias","logprobs","n","suffix"},
}

def cases():
    for kind,spec in TYPES.items():
        for key in sorted(spec.__annotations__):
            if key not in VALUES:
                raise AssertionError(f"New SDK field requires review: {kind}.{key}")
            body={"model":MODEL,**BASE[kind],key:VALUES[key]}
            if key=="prompt" and kind=="completions":
                body[key]="text"
            if key=="stream_options":
                body["stream"]=True
            if key=="function_call":
                body["functions"]=[FN]
            if key=="tools" and kind=="chat":
                body["tools"]=[{"type":"function","function":FN}]
            yield dict(kind=kind,key=key,body=body)
    for stream in (False,True):
        for kind in ("responses","chat","completions"):
            base={"model":MODEL,**BASE[kind],"stream":stream}
            yield dict(kind=kind,body=base)
            if kind=="responses":
                yield dict(kind=kind,body=base,mode="phases")
                for tool in [{"type":"function",**FN},{"type":"custom","name":"label"},
                             {"type":"tool_search","execution":"client"}]:
                    yield dict(kind=kind,body={**base,"tools":[tool]},mode="call")
            if kind=="chat":
                yield dict(kind=kind,body={**base,"tools":[{"type":"function","function":FN}]},mode="call")
                yield dict(kind=kind,body={**base,"functions":[FN]},mode="call")


def verify(client,case):
    kind=case["kind"]
    create={"responses":client.responses.create,"compact":client.responses.compact,
            "chat":client.chat.completions.create,"completions":client.completions.create}[kind]
    stream=case["body"].get("stream",False)
    args={"model":MODEL,**BASE[kind]}
    if stream:
        args["stream"]=True
    result=create(**args)
    if stream:
        parts=list(result)
        if kind=="responses":
            assert [p.sequence_number for p in parts]==list(range(len(parts)))
            assert parts[0].type=="response.created" and parts[-1].type=="response.completed"
            result=parts[-1].response
            assert [p.item.id for p in parts if p.type=="response.output_item.done"]==[p.id for p in result.output]
        else:
            assert parts[-1].choices[0].finish_reason in ("stop","tool_calls","function_call")
            return
    if kind in ("responses","compact"):
        assert result.output and result.usage.total_tokens==17
        if case.get("mode")=="phases":
            assert [i.phase for i in result.output]==["commentary","final_answer"]
    else:
        assert result.choices and result.usage.total_tokens==17


def run(write):
    suite=list(cases())
    fixture=subprocess.run(["node","audit_api.mjs"],cwd=ROOT,check=True,capture_output=True,
                           input=json.dumps(suite),text=True,encoding="utf-8")
    replies=json.loads(fixture.stdout)
    assert len(suite)==len(replies)
    report={k:defaultdict(list) for k in TYPES}
    checked=0

    def transport(_):
        return httpx.Response(200,content=reply["data"],headers=reply["headers"])

    with openai.OpenAI(api_key="offline",base_url="https://offline.invalid/v1",max_retries=0,
                       http_client=httpx.Client(transport=httpx.MockTransport(transport)),
                       _strict_response_validation=True) as client:
        for case,reply in zip(suite,replies):
            kind,key=case["kind"],case.get("key")
            if "error" in reply:
                assert key in BLOCKED[kind] and reply["status"]==400, (kind,key,reply)
                group="明确拒绝"
            else:
                assert key not in BLOCKED[kind], (kind,key)
                try:
                    verify(client,case)
                except openai.APIResponseValidationError as error:
                    raise AssertionError((case, str(error.__cause__)[:600])) from None
                checked+=1
                headers=reply["headers"]
                group=("仅兼容接收" if "x-codex-ignored-parameters" in headers else
                       "近似处理" if "x-codex-adjusted-parameters" in headers else "已验证接收")
            if key:
                report[kind][group].append(key)
    count=sum(len(t.__annotations__) for t in TYPES.values())
    lines=["# OpenAI SDK 兼容性检查", "",
           f"使用 openai-python {openai.__version__}，逐项检查四个接口共 {count} 个顶层字段，含各接口重名字段。"
           f"共运行 {len(suite)} 个离线用例，{checked} 个成功响应经 SDK 严格解析，其余验证预期的参数错误。",
           "", "每个字段使用一组代表值。成功接收只说明该组合通过测试，不能推及所有嵌套字段、取值或模型。"
           "例如 n=2、background=true 会拒绝，n=1、background=false 可以使用。service_tier 使用 priority，"
           "stream_options 使用 include_obfuscation=true，max_tokens 等只提供长度提示。"
           "压缩接口使用助手文本摘要，限制见 [服务说明](README.md)。", "",
           "执行 sdk_audit.py --write 可更新本表。测试不读取个人密钥，也不发起网络请求。"]
    for kind,groups in report.items():
        lines+=["",f"## {kind}","", "| 测试结果 | 字段 |","| --- | --- |"]
        for label,keys in groups.items():
            lines.append(f"| {label} | "+", ".join(f"\x60{k}\x60" for k in keys)+" |")
    if write:
        (ROOT/"SDK_COMPATIBILITY.md").write_text("\n".join(lines)+"\n",encoding="utf-8")
    print(f"OpenAI {openai.__version__}: {count} fields, {len(suite)} checks, {checked} strict SDK replies, {len(suite)-checked} expected rejections")


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--write",action="store_true")
    run(parser.parse_args().write)
