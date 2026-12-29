FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY index.html ./index.html
EXPOSE 10000
CMD ["node", "server.js"]
