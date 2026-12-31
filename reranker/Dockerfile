FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/home/reranker/.cache/huggingface

RUN useradd --create-home --shell /bin/bash reranker \
    && mkdir -p /home/reranker/.cache/huggingface \
    && chown -R reranker:reranker /home/reranker

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py ./
RUN chown -R reranker:reranker /app

USER reranker

EXPOSE 8080

CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1"]
