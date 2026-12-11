# Deploy runbook (hosted testnet)

Facts about the stack are in the headers of `compose.yml`, `Dockerfile` and `scripts/deploy-vps.ts`. This file is the
order of operations for a release that changes the contracts as well as the image. The M9a release is one:
`ReloadEscrow.open` takes a signed `maxTotal` and the constructor takes `firstId`, so the testnet escrow and the
auto-reload policy are replaced. Keep hostnames, addresses of servers and SSH details out of this file and out of any
output pasted into the repo.

## What the image guarantees

- `deploy/Dockerfile` runs `bun run risk:geo-update` at build time and sets `RISK_GEO_DB`. The download comes from
  DB-IP (public, read-only). If it fails, the build fails, and `deploy:vps` stops before `compose up`, so the running
  stack is not touched.
- `compose.yml` sets `TRUST_PROXY=1` for `app`. The API throws at start when `TRUST_PROXY=1` has no `RISK_GEO_DB` file,
  so the database must ship in the same image. It does: the image that carries `TRUST_PROXY=1` is always the image
  built with the database. Never set `TRUST_PROXY` in the server `.env` for an older image.
- The nginx site sets `X-Real-IP`. `deploy:vps -- --setup` installs the site before it builds and restarts, so the
  header exists before the API starts reading it. The app port is bound to 127.0.0.1, so only nginx can set the header.
- The Dockerfile declares `ARG ZELTO_VERSION` before the download, so every deploy (a new version) fetches the current
  edition. A rebuild of the same version reuses the cached layer.

## Release with a contract redeploy: order

Everything below that is marked "broadcast" spends testnet gas and sends transactions. Nothing here runs without the
operator's go-ahead.

Contract script (every pass is the same command, with `ZELTO_TESTNET_RELAYER_KEY` in the environment; the script
picks its pass from the record `contracts/deployments/46630.json` and from the chain):

```
cd contracts && forge script script/RedeployReload.s.sol --rpc-url robinhood_testnet --broadcast
```

1. Local gate: lint, typecheck, tests, `bun run check:abis`, `bun run check:admin-paths`. Commit and push the code.
2. **Pass 1, pause (broadcast).** The old escrow stops taking new orders; fill and refund keep working. The script
   prints "Run the script again".
3. **Deactivate the old auto-reload rows, right after pass 1.** Their Kernel permission is bound to the old escrow and
   policy, and the old escrow now refuses `open`, so the keeper's session ops would only fail. On the server, from the
   directory with the compose file:
   ```
   docker compose -p zelto exec db psql -U zelto -d zelto -c "update autoreload_policies set active = false where active"
   ```
   Users turn auto-reload on again in the dashboard (a new install approves the new escrow and installs the new
   policy). This is repeated after the image deploy (step 9).
4. **Pass 2, deploy (broadcast).** The old escrow is paused, so the script reads its `nextId()` and deploys the new
   escrow with `firstId = nextId()` (order ids continue; `reload_orders.id` is the primary key), grants the filler and
   pauser roles, and deploys the new `AutoReloadPolicy`. It writes `reloadEscrow`, `autoReloadPolicy` and
   `previousReloadEscrow` to the record. Check that the two `nextId()` values are equal.
   - **Do not open or smoke-test reloads on the new escrow until the image deploy (step 8) is done.** The running
     indexer still watches the old escrow, so it would not see those orders, and the order would be filled or refunded
     on chain with no row in `reload_orders`.
   - `previousReloadEscrow` is not indexed: the new indexer follows only `reloadEscrow`. A full re-index from the
     start therefore loses the orders of the old escrow. That is acceptable on testnet; it would not be on mainnet.
5. Commit and push the changed `contracts/deployments/46630.json`. `deploy:vps` ships the pushed HEAD, and the image
   compiles these addresses into the dashboard, so the record must be in the commit that is deployed.
6. **Drain the old escrow.** Wait at least the 5-minute order timeout. The hosted services still run the old image with
   the old addresses, so their indexer records every fill and refund. The refunds are sent by the old filler's refund
   keeper (in the old worker), which keeps running during the drain. If an order is still open after the timeout plus a
   few minutes, refund it by hand: `refund` is permissionless once the deadline has passed, so anyone can send it:
   ```
   cast send <old escrow> "refund(uint256)" <id> --rpc-url <rpc url> --private-key <any funded key>
   ```
   Check `openTotal()` on the old escrow is 0. The old indexer is the only thing that sees these events, so do not
   switch before this.
7. **Pass 3, retire the old escrow (broadcast). REQUIRED.** It may run before the image deploy: it only removes the
   relayer's roles on the old escrow, which is paused and has no open orders, so the old image needs nothing from those
   roles any more, and the old indexer has already recorded every fill and refund. The new image does not depend on it
   either; retiring early just closes the old escrow for good sooner. The script refuses while `openTotal != 0`, and
   unless the recorded new `reloadEscrow` has code and its `nextId()` is at least the old one's (so a failed pass-2
   broadcast cannot leave the old escrow retired with no replacement). It cancels a pending config, then the relayer
   renounces FILLER_ROLE, PAUSER_ROLE and DEFAULT_ADMIN_ROLE. The old escrow stays paused with its config frozen: nobody
   can unpause it, propose a config or grant a role. This is not optional: accounts that never re-enable auto-reload keep
   an old Kernel permission and an unlimited allowance to the old escrow, and an admin role on it would make unpause plus
   an inflated config a drain.
   - Check `hasRole(0x00, relayer)` on the old escrow is false and `paused()` is true.
   - Check from its `RoleGranted` logs that the relayer was the only role holder (AccessControl cannot list members;
     DeployTestnet grants roles only to the relayer).
   - Later runs print "already retired" and change nothing.
8. **Image deploy:** `bun run deploy:vps -- --setup` from the pushed commit. It reinstalls the nginx site (now with
   `X-Real-IP`), keeps the server `.env`, builds the image (the build log shows the DB-IP month, then the dashboard
   with the new addresses), restarts every service on the new addresses and waits for health.
9. **Deactivate auto-reload rows again**, with the same `docker compose -p zelto exec db psql …` line as step 3. Between
   pass 1 and the deploy the old API could still have saved a row bound to the old escrow.
10. Checks on the server (through the same SSH access `deploy:vps` uses):
   - `docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml logs app | grep "IP geolocation"` shows the month.
   - `docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml exec app bun run risk -- holds` prints
     `no open holds`.
   - `docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml logs worker | grep "\[risk\]"` shows
     `OFAC: N addresses`.
11. `bun run smoke:live` from a machine in a country that is not blocked. It issues a card and pays; it reloads nothing.
12. Reload smoke on the new escrow (`bun run m5:testnet`, `bun run m6:testnet`) broadcasts: only with the operator's
    go-ahead.

If the image build fails at step 8 (for example DB-IP is unreachable), nothing is switched: the old services keep
running on the old addresses against a paused, retired escrow, so reloads fail until a later deploy succeeds. Fix the
cause and run step 8 again.

Window: from pass 1 to the end of step 9, new reloads (manual and automatic) do not work. Cards, balances and payments
are unaffected. Plan it as a short maintenance window.
