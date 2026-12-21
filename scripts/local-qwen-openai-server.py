#!/usr/bin/env python3
"""
Local OpenAI-compatible HTTP server wrapping cached Qwen/Qwen3.5-2B on Apple Silicon MPS.
Listens on 127.0.0.1:9931/v1 (Tirion's built-in llamacpp local preset, $0.00 cost).
"""
from __future__ import annotations

import json
import os
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

MODEL_ID = os.environ.get("LOCAL_LLM_MODEL", "Qwen/Qwen3.5-2B")
HOST = os.environ.get("LOCAL_LLM_HOST", "127.0.0.1")
PORT = int(os.environ.get("LOCAL_LLM_PORT", "9931"))

DEVICE = "mps" if torch.backends.mps.is_available() else "cpu"
DTYPE = torch.float16 if DEVICE == "mps" else torch.float32

print(f"[local-qwen] Loading {MODEL_ID} on {DEVICE} ({DTYPE})...", flush=True)
t0 = time.time()
tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, local_files_only=True)
tokenizer.truncation_side = "left"
model = AutoModelForCausalLM.from_pretrained(
    MODEL_ID,
    dtype=DTYPE,
    local_files_only=True,
).to(DEVICE)
model.eval()
GEN_LOCK = Lock()
print(f"[local-qwen] Ready in {time.time() - t0:.2f}s at http://{HOST}:{PORT}/v1", flush=True)


def normalize_content(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", "")))
            elif isinstance(item, str):
                parts.append(item)
        return "\n".join(parts)
    return str(content or "")


def generate_reply(messages: list[dict], max_tokens: int = 384, temperature: float = 0.2) -> tuple[str, int, int]:
    chat = []
    for m in messages:
        role = m.get("role", "user")
        if role not in ("system", "user", "assistant"):
            role = "user"
        chat.append({"role": role, "content": normalize_content(m.get("content", ""))})

    try:
        prompt = tokenizer.apply_chat_template(
            chat,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
    except TypeError:
        prompt = tokenizer.apply_chat_template(
            chat,
            tokenize=False,
            add_generation_prompt=True,
        )

    inputs = tokenizer(prompt, return_tensors="pt", truncation=True, max_length=16384)
    input_ids = inputs["input_ids"].to(DEVICE)
    attention_mask = inputs["attention_mask"].to(DEVICE)
    prompt_tokens = int(input_ids.shape[-1])
    capped_new = max(16, min(int(max_tokens or 384), 512))

    with GEN_LOCK, torch.no_grad():
        gen_kwargs = {
            "max_new_tokens": capped_new,
            "pad_token_id": tokenizer.eos_token_id,
            "eos_token_id": tokenizer.eos_token_id,
        }
        if temperature and temperature > 0.05:
            gen_kwargs["do_sample"] = True
            gen_kwargs["temperature"] = min(float(temperature), 1.0)
            gen_kwargs["top_p"] = 0.9
        else:
            gen_kwargs["do_sample"] = False

        out = model.generate(input_ids=input_ids, attention_mask=attention_mask, **gen_kwargs)

    new_tokens = out[0][prompt_tokens:]
    completion_tokens = int(new_tokens.shape[-1])
    text = tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
    return text, prompt_tokens, completion_tokens


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[local-qwen] {self.address_string()} - {fmt % args}", flush=True)

    def _send_json(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path in ("/health", "/v1/health"):
            return self._send_json(200, {"status": "ok", "model": MODEL_ID, "device": DEVICE})
        if self.path in ("/v1/models", "/models"):
            return self._send_json(
                200,
                {
                    "object": "list",
                    "data": [
                        {
                            "id": MODEL_ID,
                            "object": "model",
                            "created": 1734739200,
                            "owned_by": "local-mps",
                            "context_length": 32768,
                        }
                    ],
                },
            )
        return self._send_json(404, {"error": {"message": f"Not found: {self.path}"}})

    def do_POST(self):
        if self.path not in ("/v1/chat/completions", "/chat/completions"):
            return self._send_json(404, {"error": {"message": f"Not found: {self.path}"}})

        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError as exc:
            return self._send_json(400, {"error": {"message": f"Invalid JSON: {exc}"}})

        messages = body.get("messages", [])
        max_tokens = body.get("max_completion_tokens") or body.get("max_tokens") or 384
        temperature = body.get("temperature", 0.2)
        stream = bool(body.get("stream", False))
        req_model = body.get("model") or MODEL_ID

        text, p_toks, c_toks = generate_reply(messages, max_tokens=max_tokens, temperature=temperature)
        cid = f"chatcmpl-{uuid.uuid4().hex[:16]}"
        created = int(time.time())

        if stream:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            chunk1 = {
                "id": cid,
                "object": "chat.completion.chunk",
                "created": created,
                "model": req_model,
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": None}],
            }
            chunk2 = {
                "id": cid,
                "object": "chat.completion.chunk",
                "created": created,
                "model": req_model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {
                    "prompt_tokens": p_toks,
                    "completion_tokens": c_toks,
                    "total_tokens": p_toks + c_toks,
                },
            }
            self.wfile.write(f"data: {json.dumps(chunk1)}\n\n".encode("utf-8"))
            self.wfile.write(f"data: {json.dumps(chunk2)}\n\n".encode("utf-8"))
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        self._send_json(
            200,
            {
                "id": cid,
                "object": "chat.completion",
                "created": created,
                "model": req_model,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": text},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": p_toks,
                    "completion_tokens": c_toks,
                    "total_tokens": p_toks + c_toks,
                },
            },
        )


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.serve_forever()
