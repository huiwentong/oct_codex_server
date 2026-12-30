"""Three short tests with a synthetic red/blue PNG. No external URLs or tool execution."""
from client.example import connect

IMAGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABgCAIAAAAVRe7OAAAByklEQVR4nOXNMQ0AMBADsfCH/FNZnIdK3r3bvqL/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+s/pv6b/nP5r+q896N6bZwhZ53IAAAAASUVORK5CYII="
QUESTION = "Which colors fill the left and right halves of the image? Answer with only the two English color names, left then right."


def check(label, text):
    words = text.lower()
    assert "red" in words and "blue" in words and words.index("red") < words.index("blue"), label
    print("OK", label, "red / blue", flush=True)


def test_images(client):
    model = client.models.list().data[0].id
    print("Vision test model", model, flush=True)
    picture = {"type": "input_image", "image_url": IMAGE, "detail": "auto"}
    context = [{"role": "developer", "content": "Answer concisely."},
               {"role": "user", "content": "Ready?"},
               {"role": "assistant", "content": "Yes."}]
    content = [{"type": "input_text", "text": QUESTION},
               {"type": "input_text", "text": "Here is the image."}, picture]
    with client.responses.stream(
        model=model, input=[*context, {"role": "user", "content": content}], store=False,
        extra_body={"prompt_cache_key": "image-check", "client_metadata": {"test": "input_image"}},
    ) as stream:
        stream.until_done()
        check("Responses SSE", stream.get_final_response().output_text)

    tool_result = client.responses.create(
        model=model, store=False,
        input=[
            {"role": "user", "content": QUESTION},
            {"type": "function_call", "name": "get_picture", "arguments": "{}", "call_id": "call_test_pic"},
            {"type": "function_call_output", "call_id": "call_test_pic",
             "output": [{"type": "input_text", "text": "Screenshot"}, picture]},
        ],
    )
    check("Responses tool image", tool_result.output_text)
    chat = client.chat.completions.create(
        model=model, messages=[{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": IMAGE}},
            {"type": "text", "text": QUESTION},
        ]}],
    )
    check("Chat Completions", chat.choices[0].message.content)


if __name__ == "__main__":
    with connect(strict=True) as api:
        test_images(api)
