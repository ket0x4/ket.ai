"""
Lightweight CPU-only ONNX INT8 reranker (and optional OpenAI-compatible embeddings)
sidecar for ket.ai. Runs BAAI/bge-reranker-v2-m3 (quantized ONNX) without PyTorch.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import math
import os
import platform
import secrets
import time
from typing import Any

import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, Header, HTTPException
from huggingface_hub import hf_hub_download
from pydantic import BaseModel, Field
from tokenizers import Tokenizer

def resolve_default_reranker_file(raw_value: str) -> str:
    if raw_value and raw_value != "auto":
        return raw_value
    arch = platform.machine().lower()
    if arch in ("arm64", "aarch64"):
        return "onnx/model_qint8_arm64.onnx"
    return "onnx/model_quint8_avx2.onnx"


RERANKER_REPO = os.getenv(
    "RERANKER_REPO", "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1"
)
RERANKER_ONNX_FILE = resolve_default_reranker_file(
    os.getenv("RERANKER_ONNX_FILE", "auto")
)
RERANKER_MAX_LENGTH = int(os.getenv("RERANKER_MAX_LENGTH", "256"))
RERANKER_AUTH_TOKEN = os.getenv("RERANKER_AUTH_TOKEN", "").strip()
ORT_THREADS = int(os.getenv("ORT_THREADS", "2"))

ENABLE_EMBEDDINGS = os.getenv("ENABLE_EMBEDDINGS", "false").lower() in ("1", "true", "yes")
EMBEDDING_REPO = os.getenv("EMBEDDING_REPO", "onnx-community/bge-m3-ONNX")
EMBEDDING_ONNX_FILE = os.getenv("EMBEDDING_ONNX_FILE", "onnx/model_int8.onnx")
EMBEDDING_MAX_LENGTH = int(os.getenv("EMBEDDING_MAX_LENGTH", "512"))
MAX_EMBEDDING_BATCH = 64


def configure_padding(tokenizer: Tokenizer) -> None:
    """Resolve pad token dynamically so both XLM-RoBERTa (<pad>) and BERT ([PAD]) models work."""
    for token in ("<pad>", "[PAD]"):
        pad_id = tokenizer.token_to_id(token)
        if pad_id is not None:
            tokenizer.enable_padding(pad_id=pad_id, pad_token=token)
            return
    tokenizer.enable_padding(pad_id=0, pad_token="[PAD]")


def stable_sigmoid(logit: float) -> float:
    if not math.isfinite(logit):
        return 0.0 if logit < 0 or math.isnan(logit) else 1.0
    clamped = max(-60.0, min(60.0, logit))
    return 1.0 / (1.0 + math.exp(-clamped))


class OnnxCrossEncoder:
    def __init__(self, repo_id: str, onnx_file: str, max_length: int) -> None:
        self.repo_id = repo_id
        self.max_length = max_length
        model_path = hf_hub_download(repo_id=repo_id, filename=onnx_file)
        tok_path = hf_hub_download(repo_id=repo_id, filename="tokenizer.json")

        self.tokenizer = Tokenizer.from_file(tok_path)
        self.tokenizer.enable_truncation(max_length=max_length)
        configure_padding(self.tokenizer)

        sess_opts = ort.SessionOptions()
        sess_opts.intra_op_num_threads = ORT_THREADS
        sess_opts.inter_op_num_threads = 1
        sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.session = ort.InferenceSession(
            model_path,
            sess_options=sess_opts,
            providers=["CPUExecutionProvider"],
        )
        self.input_names = {inp.name for inp in self.session.get_inputs()}

    def score(self, query: str, documents: list[str]) -> list[float]:
        if not documents:
            return []
        pairs = [(query, doc) for doc in documents]
        encodings = self.tokenizer.encode_batch(pairs)

        input_ids = np.array([enc.ids for enc in encodings], dtype=np.int64)
        attention_mask = np.array([enc.attention_mask for enc in encodings], dtype=np.int64)

        feeds: dict[str, Any] = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
        }
        if "token_type_ids" in self.input_names:
            feeds["token_type_ids"] = np.array(
                [enc.type_ids for enc in encodings], dtype=np.int64
            )

        logits = self.session.run(None, feeds)[0]
        flat = np.asarray(logits, dtype=np.float32).reshape(-1)
        return [stable_sigmoid(float(x)) for x in flat]


class OnnxEmbeddingModel:
    def __init__(self, repo_id: str, onnx_file: str, max_length: int) -> None:
        self.repo_id = repo_id
        self.max_length = max_length
        model_path = hf_hub_download(repo_id=repo_id, filename=onnx_file)
        tok_path = hf_hub_download(repo_id=repo_id, filename="tokenizer.json")

        self.tokenizer = Tokenizer.from_file(tok_path)
        self.tokenizer.enable_truncation(max_length=max_length)
        configure_padding(self.tokenizer)

        sess_opts = ort.SessionOptions()
        sess_opts.intra_op_num_threads = ORT_THREADS
        sess_opts.inter_op_num_threads = 1
        sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.session = ort.InferenceSession(
            model_path,
            sess_options=sess_opts,
            providers=["CPUExecutionProvider"],
        )
        self.input_names = {inp.name for inp in self.session.get_inputs()}

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        encodings = self.tokenizer.encode_batch(texts)
        input_ids = np.array([enc.ids for enc in encodings], dtype=np.int64)
        attention_mask = np.array([enc.attention_mask for enc in encodings], dtype=np.int64)

        feeds: dict[str, Any] = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
        }
        if "token_type_ids" in self.input_names:
            feeds["token_type_ids"] = np.array(
                [enc.type_ids for enc in encodings], dtype=np.int64
            )

        outputs = self.session.run(None, feeds)
        hidden = np.asarray(outputs[0], dtype=np.float32)
        vectors = hidden[:, 0, :] if hidden.ndim == 3 else hidden
        norms = np.linalg.norm(vectors, axis=1, keepdims=True)
        norms = np.where(norms == 0, 1.0, norms)
        normalized = vectors / norms
        return normalized.tolist()


reranker_model: OnnxCrossEncoder | None = None
embedding_model: OnnxEmbeddingModel | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    global reranker_model, embedding_model
    reranker_model = OnnxCrossEncoder(
        RERANKER_REPO, RERANKER_ONNX_FILE, RERANKER_MAX_LENGTH
    )
    if ENABLE_EMBEDDINGS:
        embedding_model = OnnxEmbeddingModel(
            EMBEDDING_REPO, EMBEDDING_ONNX_FILE, EMBEDDING_MAX_LENGTH
        )
    yield


app = FastAPI(title="ket-reranker", version="1.0.0", lifespan=lifespan)


def verify_auth(authorization: str | None) -> None:
    if not RERANKER_AUTH_TOKEN:
        return
    expected = f"Bearer {RERANKER_AUTH_TOKEN}"
    if not authorization or not secrets.compare_digest(authorization, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")


class RerankRequest(BaseModel):
    query: str = Field(..., min_length=1)
    documents: list[str] = Field(..., min_length=1, max_length=64)
    top_n: int | None = Field(default=None, ge=1, le=64)


class RerankResultItem(BaseModel):
    index: int
    relevance_score: float


class RerankResponse(BaseModel):
    model: str
    results: list[RerankResultItem]
    latency_ms: float


class OpenAIEmbeddingRequest(BaseModel):
    input: str | list[str]
    model: str | None = None


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok" if reranker_model is not None else "loading",
        "reranker_model": RERANKER_REPO,
        "embeddings_enabled": embedding_model is not None,
        "embedding_model": EMBEDDING_REPO if embedding_model is not None else None,
    }


@app.post("/rerank", response_model=RerankResponse)
def rerank(
    req: RerankRequest,
    authorization: str | None = Header(default=None),
) -> RerankResponse:
    verify_auth(authorization)
    if reranker_model is None:
        raise HTTPException(status_code=503, detail="Reranker model not loaded")

    started = time.perf_counter()
    scores = reranker_model.score(req.query, req.documents)
    elapsed_ms = (time.perf_counter() - started) * 1000.0

    indexed = [
        RerankResultItem(index=i, relevance_score=score)
        for i, score in enumerate(scores)
    ]
    indexed.sort(key=lambda item: item.relevance_score, reverse=True)
    if req.top_n is not None:
        indexed = indexed[: req.top_n]

    return RerankResponse(
        model=RERANKER_REPO,
        results=indexed,
        latency_ms=round(elapsed_ms, 2),
    )


@app.post("/v1/embeddings")
def embeddings(
    req: OpenAIEmbeddingRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    verify_auth(authorization)
    if embedding_model is None:
        raise HTTPException(
            status_code=503,
            detail="Local embeddings disabled. Set ENABLE_EMBEDDINGS=true.",
        )
    texts = [req.input] if isinstance(req.input, str) else req.input
    if len(texts) == 0 or len(texts) > MAX_EMBEDDING_BATCH:
        raise HTTPException(
            status_code=400,
            detail=f"Batch size must be between 1 and {MAX_EMBEDDING_BATCH}.",
        )
    vectors = embedding_model.embed(texts)
    return {
        "object": "list",
        "model": req.model or EMBEDDING_REPO,
        "data": [
            {"object": "embedding", "index": i, "embedding": vec}
            for i, vec in enumerate(vectors)
        ],
    }
