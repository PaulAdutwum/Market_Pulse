# NestJS 11 requires Node >= 20.
FROM node:20-alpine

# Prisma's query engine links against OpenSSL; Alpine does not ship it by default.
RUN apk add --no-cache openssl wget

WORKDIR /app

# Install dependencies first so this layer is cached until package*.json changes.
COPY package*.json ./
RUN npm ci

# Generate the Prisma client inside the image so the engine matches Linux/musl.
COPY prisma ./prisma/
RUN npx prisma generate

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 4000

# Apply pending migrations, then start. `migrate deploy` is idempotent and
# only runs migrations that have not been applied yet.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main.js"]
