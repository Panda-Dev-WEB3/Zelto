# Zelto hosted testnet image (M8c): API + site, indexer, worker and the izipay mock all run from this image.
# Built on the server by scripts/deploy-vps.ts from the shipped source tree.
FROM oven/bun:1.4.2-slim

WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.json ./
COPY packages packages
COPY services services
COPY apps apps
COPY contracts/deployments contracts/deployments

# Exact lockfile, no install scripts, no dev tooling (Playwright, TypeScript, Biome).
RUN bun install --frozen-lockfile --ignore-scripts --production

# The dashboard bundle: contract addresses from the recorded deployment, the RPC the browser reads Zelto numbers from.
ARG ZELTO_RPC_URL=https://rpc.testnet.chain.robinhood.com
RUN ZELTO_RPC_URL=$ZELTO_RPC_URL bun run apps/web/scripts/build-dashboard.ts

# IP to country for the region check (M9a): DB-IP's free Country Lite (CC BY 4.0, credited in the dashboard footer),
# this month's edition (last month's until it is published). The build fails if it cannot be fetched, so an image
# with TRUST_PROXY=1 always has its database (the API refuses to start without one). ZELTO_VERSION is declared
# first so that every deploy (a new version) busts the layer cache and fetches the current edition; the API logs its month.
ARG ZELTO_VERSION=unknown
ENV RISK_GEO_DB=/app/data/dbip-country-lite.mmdb
RUN bun run risk:geo-update

ENV ZELTO_VERSION=$ZELTO_VERSION NODE_ENV=production
USER bun
