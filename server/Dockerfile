# Образ API-сервера Uptime Pixel Play. Внешних зависимостей нет — npm install не нужен.
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3001 \
    DB_PATH=/data/uptime.db

WORKDIR /app
COPY package.json ./
COPY src ./src
# Логика игры для проверки забегов (собирается в корне: npm run build:sim).
COPY vendor ./vendor

# Каталог для файла базы SQLite (монтируется как том).
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:3001/api/health || exit 1

# Запускаем node напрямую (без npm), чтобы SIGTERM доходил до процесса и срабатывала мягкая остановка.
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
