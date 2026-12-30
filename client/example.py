"""Install openai and httpx, set CODEX_LAN_API_KEY, then run this file."""
import json
import os
import ssl
from pathlib import Path

import httpx
from openai import OpenAI


def connect(api_key=None, strict=False):
    root = Path(__file__).resolve().parent
    endpoint = json.loads((root / "endpoint.json").read_text(encoding="ascii"))
    tls = ssl.create_default_context(cafile=str(root / "server.pem"))
    return OpenAI(
        api_key=api_key or os.environ["CODEX_LAN_API_KEY"],
        base_url=endpoint["url"] + "/v1",
        http_client=httpx.Client(verify=tls, trust_env=False, follow_redirects=False, timeout=None),
        timeout=None,
        max_retries=0,
        _strict_response_validation=strict,
    )


if __name__ == "__main__":
    with connect() as client:
        model = client.models.list().data[0].id
        result = client.responses.create(model=model, input="请用一句话介绍你自己。", store=False)
        print(result.output_text)
        for chunk in client.chat.completions.create(
            model=model, messages=[{"role": "user", "content": "写一行 Python 打印你好。"}],
            stream=True,
        ):
            if chunk.choices:
                print(chunk.choices[0].delta.content or "", end="", flush=True)
        print()
