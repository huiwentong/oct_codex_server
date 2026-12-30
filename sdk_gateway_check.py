"""Five live requests: compaction/replay, JSON, legacy SSE and client tool discovery."""
import json
from client.example import connect


def check(client):
    model = client.models.list().data[0].id
    compact = client.responses.compact(
        model=model, input=[
            {"role":"user","content":"The project's single required identifier is LAKE821. Remember that identifier."},
            {"role":"assistant","content":"Saved the project identifier LAKE821."},
        ],
    )
    assert compact.object == "response.compaction" and compact.usage.total_tokens > 0
    with client.responses.stream(
        model=model, store=False,
        input=[*compact.output, {"role":"user","content":"Reply only with the project's identifier."}],
        service_tier="priority", reasoning={"effort":"high","summary":"auto"}, text={"verbosity":"high"},
        extra_body={"client_metadata":{"client":"wire-test"},"prompt_cache_key":"fixture","temperature":0.2},
    ) as stream:
        events = list(stream)
        assert events[-1].type == "response.completed"
        assert stream.get_final_response().output_text.strip() == "LAKE821"
    print("OK", model, "compact + SSE replay with fast-mode hints", flush=True)

    result = client.chat.completions.create(
        model=model, messages=[{"role":"user","content":'Return JSON with the key "ok" set to true.'}],
        response_format={"type":"json_object"}, max_completion_tokens=512, temperature=0,
    )
    assert json.loads(result.choices[0].message.content)["ok"] is True
    print("OK JSON object", flush=True)
    chunks = list(client.completions.create(model=model, prompt="Reply only LEGACY.", stream=True))
    assert "LEGACY" in "".join(chunk.choices[0].text for chunk in chunks if chunk.choices)
    assert chunks[-1].choices[0].finish_reason == "stop"
    print("OK legacy stream", flush=True)

    result = client.responses.create(
        model=model, input="Find a weather tool. Use the client tool search with query weather.",
        tools=[{"type":"tool_search","execution":"client","description":"Find a tool by query."}],
        tool_choice="required", store=False, parallel_tool_calls=False,
    )
    search, = [o for o in result.output if o.type == "tool_search_call"]
    assert search.arguments.get("query") and search.execution == "client"
    print("OK client tool search", flush=True)


if __name__ == "__main__":
    with connect(strict=True) as api:
        check(api)
