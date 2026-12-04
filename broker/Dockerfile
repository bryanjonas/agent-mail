FROM node:22-alpine AS dependencies
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
RUN apk add --no-cache su-exec
COPY --from=dependencies /app/node_modules ./node_modules
COPY src ./src
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint
RUN addgroup -S agentmail && adduser -S agentmail -G agentmail
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/docker-entrypoint"]
CMD ["node", "src/index.js"]
