# 乐恩报道管理系统 · 零 npm 运行时依赖，无需 npm install
FROM node:22.14-alpine
WORKDIR /app
ENV NODE_ENV=production TZ=Asia/Shanghai

RUN apk add --no-cache tzdata && mkdir -p /app/data && chown -R node:node /app

COPY --chown=node:node package.json server.js backup.js ./
COPY --chown=node:node lib ./lib
COPY --chown=node:node public ./public
COPY --chown=node:node deploy ./deploy

USER node
EXPOSE 8800
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8800/api/health').then(r=>r.json()).then(j=>process.exit(j&&j.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
