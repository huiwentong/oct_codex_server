"""Run against the private HTTPS server. --live sends four short model requests."""
import argparse
import openai
from client.example import connect


def test_api(live):
    print("OpenAI SDK", openai.__version__, flush=True)
    with connect(api_key="incorrect", strict=True) as wrong:
        try:
            wrong.models.list()
        except openai.AuthenticationError as exc:
            assert exc.status_code == 401 and exc.code == "invalid_api_key"
        else:
            raise AssertionError("An incorrect API key was accepted")
    with connect(strict=True) as client:
        model = client.models.list().data[0].id
        assert client.models.retrieve(model).id == model
        try:
            client.chat.completions.create(model=model, messages=[])
        except openai.BadRequestError as exc:
            assert exc.status_code == 400 and exc.param == "messages"
        else:
            raise AssertionError("An empty conversation was accepted")
        print("OK 401, model list, model retrieve, 400", flush=True)
        if not live:
            return
        response = client.responses.create(
            model=model, instructions="Answer in uppercase only.",
            input=[{"role": "user", "content": [{"type": "input_text", "text": "Reply only: PINEAPPLE"}]}],
            store=True,
        )
        assert response.output_text.strip() == "PINEAPPLE", response.output_text
        assert response.usage.total_tokens > 0 and response.status == "completed"
        assert client.responses.retrieve(response.id).output_text == response.output_text
        print("OK Responses create, retrieve, usage", flush=True)
        try:
            with client.responses.stream(
                model=model, input="Repeat the last answer exactly, nothing else.",
                previous_response_id=response.id, store=False,
            ) as stream:
                events = list(stream)
                final = stream.get_final_response()
                assert final.output_text.strip() == "PINEAPPLE", final.output_text
                assert [e.sequence_number for e in events] == list(range(len(events)))
                assert events[-1].type == "response.completed" and final.usage.total_tokens > 0
        finally:
            client.responses.delete(response.id)
            try:
                client.responses.retrieve(response.id)
            except openai.NotFoundError:
                pass
            else:
                raise AssertionError("Deleted response is still available")
        print("OK Responses SSE, previous_response_id, delete", flush=True)
        reply = client.chat.completions.create(
            model=model, messages=[{"role": "system", "content": "Only the requested word."},
              {"role": "user", "content": [{"type":"text", "text":"Reply exactly KIWI"}]}],
        )
        assert reply.choices[0].message.content.strip() == "KIWI"
        assert reply.usage.total_tokens > 0
        print("OK Chat Completions JSON", flush=True)
        chunks = list(client.chat.completions.create(
            model=model, messages=[{"role":"user", "content":"Reply only ORANGE"}],
            stream=True, stream_options={"include_usage":True},
        ))
        assert "".join(c.choices[0].delta.content or "" for c in chunks if c.choices).strip() == "ORANGE"
        assert not chunks[-1].choices and chunks[-1].usage.total_tokens > 0
        assert chunks[-2].choices[0].finish_reason == "stop"
        print("OK Chat Completions SSE and usage", flush=True)


if __name__ == "__main__":
    args = argparse.ArgumentParser()
    args.add_argument("--live", action="store_true")
    test_api(args.parse_args().live)
