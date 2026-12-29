# Lightweight Pre-warmed Sandbox Container for Ket AI (Python 3.12 Slim + Bun + Patchright)
# Base: Debian-based Python 3.12 slim with full glibc compatibility

FROM oven/bun:debian AS bun-source

FROM python:3.12-slim

# Prevent interactive prompts during package installs
ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=Europe/Istanbul
ENV PYTHONUNBUFFERED=1
ENV PORT=8080
ENV SANDBOX_PORT=8080
ENV MPLBACKEND=Agg
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Install essential CLI utilities, ffmpeg, aria2 (aria2c), and fonts for plotting
RUN apt-get update && apt-get install -y --no-install-recommends \
    sudo \
    curl \
    wget \
    aria2 \
    jq \
    ca-certificates \
    git \
    unzip \
    ffmpeg \
    fonts-dejavu-core \
    fonts-liberation \
    && if [ "$(dpkg --print-architecture)" = "amd64" ]; then \
        mkdir -p /etc/apt/keyrings \
        && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub -o /etc/apt/keyrings/google.asc \
        && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google.asc] http://dl.google.com/android/cli/latest/debian/ stable main" > /etc/apt/sources.list.d/android-cli.list \
        && apt-get update && apt-get install -y --no-install-recommends android-cli; \
    fi \
    && rm -rf /var/lib/apt/lists/*

# Copy Bun runtime from official Bun debian image
COPY --from=bun-source /usr/local/bin/bun /usr/local/bin/bun

# Install pre-compiled Python libraries (Data Science, Math, Scraping, Media & Reporting)
RUN pip install --no-cache-dir \
    requests \
    httpx \
    beautifulsoup4 \
    lxml \
    curl_cffi \
    patchright \
    numpy \
    pandas \
    polars \
    matplotlib \
    seaborn \
    pillow \
    sympy \
    scipy \
    openpyxl \
    xlsxwriter \
    reportlab \
    tabulate \
    yfinance \
    duckdb \
    uv

# Install Patchright Chromium headless browser with minimal dependencies
RUN patchright install --with-deps chromium

# Create unprivileged sandbox user with passwordless apt-get access and cache directories
RUN useradd -m -u 1000 -s /bin/bash sandboxuser && \
    echo "sandboxuser ALL=(root) NOPASSWD: /usr/bin/apt-get, /usr/bin/apt" > /etc/sudoers.d/sandboxuser-apt && \
    chmod 0440 /etc/sudoers.d/sandboxuser-apt && \
    mkdir -p /tmp/sandboxes /home/sandboxuser/app /home/sandboxuser/.cache/pip /home/sandboxuser/.cache/uv /home/sandboxuser/.bun /ms-playwright && \
    chown -R sandboxuser:sandboxuser /tmp/sandboxes /home/sandboxuser /ms-playwright && \
    chown -R sandboxuser:sandboxuser /usr/local/lib/python3.12/site-packages /usr/local/bin

WORKDIR /home/sandboxuser/app

# Copy sandbox server code
COPY package.json server.ts ./
COPY lib/ ./lib/
COPY handlers/ ./handlers/
RUN chown -R sandboxuser:sandboxuser /home/sandboxuser/app

USER sandboxuser

EXPOSE 8080

CMD ["bun", "run", "server.ts"]
