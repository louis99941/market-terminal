# Lightweight runtime for the market-terminal HTTP/API service.
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY server.py watchlist_news.py watchlist_financials.py discipline_gatekeeper.py ./
COPY site/public ./site/public
RUN useradd --system --uid 10001 --create-home app  && mkdir -p /app/data  && chown -R app:app /app
USER app
EXPOSE 4173
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:4173/api/health', timeout=3)"
CMD ["python", "server.py", "--host", "0.0.0.0", "--port", "4173"]
