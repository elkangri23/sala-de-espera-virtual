FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV PORT=3000
ENV STORAGE=redis
ENV REDIS_URL=redis://redis:6379
ENV EVENT_ID=sala-espera-compose

EXPOSE 3000
USER node
CMD ["node", "src/server.js"]
