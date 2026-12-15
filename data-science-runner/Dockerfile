# syntax=docker/dockerfile:1
#
# Isolated data-science runner: real CPython + pandas/numpy/scipy/statsmodels/
# scikit-learn. The agent talks to it over the private Compose network through
# the DS-only run_data_python tool. It holds no agent API keys or persistent data.

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/tmp \
    OPENBLAS_NUM_THREADS=1 \
    OMP_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    NUMEXPR_NUM_THREADS=1

# Non-root runtime user (UID 10001; does not need the agent's UID 1000).
RUN groupadd --gid 10001 runner \
  && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin runner

WORKDIR /app
COPY data-science-runner/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY data-science-runner/server.py data-science-runner/executor.py ./
RUN mkdir -p /workspace/health-data \
  && chown -R runner:runner /app /workspace

USER runner
EXPOSE 8000

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=5 \
  CMD python -c "import urllib.request; raise SystemExit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3).status == 200 else 1)"

CMD ["python", "/app/server.py"]
