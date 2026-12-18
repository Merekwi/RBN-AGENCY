FROM python:3.12-slim
WORKDIR /app
COPY newsbot-app.zip /tmp/newsbot-app.zip
RUN python -c "import zipfile; zipfile.ZipFile('/tmp/newsbot-app.zip').extractall('/app')" && rm /tmp/newsbot-app.zip
WORKDIR /app/newsbot
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/app/newsbot/src
RUN pip install --no-cache-dir -r requirements.txt
RUN mkdir -p /data && chmod 700 /data
EXPOSE 8080
CMD ["python", "-m", "newsbot.webapp"]
