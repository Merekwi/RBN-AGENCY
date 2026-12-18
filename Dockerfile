FROM python:3.12-slim
WORKDIR /app
COPY newsbot-app.tar.gz /tmp/newsbot-app.tar.gz
RUN tar -xzf /tmp/newsbot-app.tar.gz -C /app && rm /tmp/newsbot-app.tar.gz
WORKDIR /app/newsbot
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/app/newsbot/src
RUN pip install --no-cache-dir -r requirements.txt
RUN mkdir -p /data && chmod 700 /data
EXPOSE 8080
CMD ["python", "-m", "newsbot.webapp"]
