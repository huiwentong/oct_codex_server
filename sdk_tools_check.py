"""Exercise tool calls on the configured HTTPS service using inert test results only."""
import json

from client.example import connect


def check_tools(client):
    model = client.models.list().data[0].id
    lookup = {
        "name": "lookup",
        "description": "Look up a test value by key.",
        "parameters": {
            "type": "object",
            "properties": {"key": {"type": "string"}},
            "required": ["key"],
            "additionalProperties": False,
        },
        "strict": True,
    }
    question = "Call lookup once for key apple. Once you have the value, reply only with that value."
    first = client.responses.create(
        model=model, input=question, tools=[{"type": "function", **lookup}],
        tool_choice={"type": "function", "name": "lookup"}, parallel_tool_calls=False,
        store=True, extra_body={"client_metadata": {"test": "tools"}, "prompt_cache_key": "test"},
    )
    try:
        call, = [item for item in first.output if item.type == "function_call"]
        assert call.name == "lookup" and json.loads(call.arguments) == {"key": "apple"}
        with client.responses.stream(
            model=model, previous_response_id=first.id, store=False,
            input=[{"type": "function_call_output", "call_id": call.call_id, "output": "PEAR247"}],
        ) as stream:
            stream.until_done()
            assert stream.get_final_response().output_text.strip() == "PEAR247"
    finally:
        client.responses.delete(first.id)
    print("OK Responses function, lookup by previous_response_id, SSE continuation", flush=True)

    prompt = "Use send_label once with the exact text APPLE. After the result reply only with its value."
    with client.responses.stream(
        model=model, input=prompt, store=False, tool_choice="required",
        tools=[{"type": "custom", "name": "send_label", "description": "Send one raw label."}],
    ) as stream:
        events = list(stream)
        result = stream.get_final_response()
        assert events[-1].type == "response.completed"
        assert [e.sequence_number for e in events] == list(range(len(events)))
        call, = [item for item in result.output if item.type == "custom_tool_call"]
        assert call.name == "send_label" and call.input == "APPLE"
        assert "".join(e.delta for e in events if e.type == "response.custom_tool_call_input.delta") == call.input
    final = client.responses.create(
        model=model, store=False, tool_choice="none",
        input=[{"role": "user", "content": prompt}, *result.output,
               {"type": "custom_tool_call_output", "call_id": call.call_id, "output": "PLUM482"}],
    )
    assert final.output_text.strip() == "PLUM482"
    print("OK Responses custom tool SSE, full replay without storage", flush=True)

    messages = [{"role": "user", "content": question}]
    chunks = list(client.chat.completions.create(
        model=model, messages=messages, stream=True,
        tools=[{"type": "function", "function": lookup}],
        tool_choice={"type": "function", "function": {"name": "lookup"}},
    ))
    assert chunks[-1].choices[0].finish_reason == "tool_calls"
    tool, = [tc for c in chunks for tc in c.choices[0].delta.tool_calls or []]
    assert tool.function.name == "lookup" and json.loads(tool.function.arguments) == {"key": "apple"}
    messages.extend([
        {"role": "assistant", "content": None, "tool_calls": [tool.model_dump(exclude={"index"}, exclude_none=True)]},
        {"role": "tool", "tool_call_id": tool.id, "content": "GRAPE925"},
    ])
    answer = client.chat.completions.create(model=model, messages=messages)
    assert answer.choices[0].message.content.strip() == "GRAPE925"
    print("OK Chat Completions tools SSE, role=tool and JSON continuation", flush=True)


if __name__ == "__main__":
    with connect(strict=True) as api:
        check_tools(api)
