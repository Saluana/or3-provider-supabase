# Build context must be the clean, compiled Nitro .output directory only.
# This is a source deployment. It has no Cloud operator or update sidecar.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production NITRO_HOST=0.0.0.0 NITRO_PORT=3000
COPY server ./server
COPY public ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:3000/api/ready').then(r=>r.json()).then(v=>process.exit(v.status==='ready'?0:1)).catch(()=>process.exit(1))"]
CMD ["node","server/index.mjs"]
