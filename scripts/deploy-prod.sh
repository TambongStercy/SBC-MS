#!/bin/bash
set -e

# ============================================
# SBC Backend - Production Deployment Script (Incremental)
# ============================================
# Only rebuilds and restarts services that changed.
# Pass --full to force a full rebuild of everything.
# ============================================

PROD_DIR="/var/www/SBC-MS"
ADMIN_DIR="$PROD_DIR/admin-frontend-ms"
SUPPORT_DIR="$PROD_DIR/support-frontend"
LOG_PREFIX="[PROD-DEPLOY]"
FULL_DEPLOY=false

# Parse flags
for arg in "$@"; do
  [ "$arg" = "--full" ] && FULL_DEPLOY=true
done

echo "$LOG_PREFIX Starting production deployment at $(date)"
[ "$FULL_DEPLOY" = true ] && echo "$LOG_PREFIX Mode: FULL (all services)"

cd "$PROD_DIR" || { echo "$LOG_PREFIX ERROR: Directory $PROD_DIR not found"; exit 1; }

# Capture current HEAD before pulling
OLD_HEAD=$(git rev-parse HEAD)

echo "$LOG_PREFIX Pulling latest master branch..."
git fetch origin master
git reset --hard origin/master

NEW_HEAD=$(git rev-parse HEAD)

# Map: service directory -> PM2 app name
declare -A PM2_NAME=(
  [gateway-service]="gateway-service"
  [user-service]="user-service"
  [notification-service]="notification-service"
  [payment-service]="payment-service"
  [product-service]="product-service"
  [tombola-service]="tombola-service"
  [settings-service]="settings-service"
  [chat-service]="chat-service"
  [advertising-service]="advertising-service"
  [event-service]="event-service"
  [sbclove-service]="sbclove-service"
  [support-service]="support-service"
  [risk-service]="risk-service"
  [invest-service]="invest-service"
)

CHANGED_SERVICES=()
REBUILD_ADMIN=false
REBUILD_SUPPORT=false

if [ "$FULL_DEPLOY" = true ] || [ "$OLD_HEAD" = "$NEW_HEAD" ]; then
  # Full deploy or manual trigger — do everything
  CHANGED_SERVICES=("${!PM2_NAME[@]}")
  REBUILD_ADMIN=true
  REBUILD_SUPPORT=true
else
  CHANGED_FILES=$(git diff --name-only "$OLD_HEAD" "$NEW_HEAD")
  echo "$LOG_PREFIX Changed files:"
  echo "$CHANGED_FILES" | sed 's/^/    /'

  for SERVICE in "${!PM2_NAME[@]}"; do
    if echo "$CHANGED_FILES" | grep -q "^$SERVICE/"; then
      CHANGED_SERVICES+=("$SERVICE")
    fi
  done

  if echo "$CHANGED_FILES" | grep -q "^admin-frontend-ms/"; then
    REBUILD_ADMIN=true
  fi

  if echo "$CHANGED_FILES" | grep -q "^support-frontend/"; then
    REBUILD_SUPPORT=true
  fi

  # Shared files that affect all services
  if echo "$CHANGED_FILES" | grep -qE "^(build-all\.sh|ecosystem\.config\.js|package\.json)$"; then
    echo "$LOG_PREFIX Shared config changed — switching to full deploy"
    CHANGED_SERVICES=("${!PM2_NAME[@]}")
    REBUILD_ADMIN=true
    REBUILD_SUPPORT=true
  fi
fi

# user-service and payment-service must restart back to back, user-service first: a new
# user-service with an old payment-service can record a paid FeexPay payout as FAILED
# (CLAUDE.md "Withdrawal reservations"). Bash associative arrays have no order, so put
# them first, in that order, and the rest after.
ORDERED=()
for S in user-service payment-service; do
  for C in "${CHANGED_SERVICES[@]}"; do [ "$C" = "$S" ] && ORDERED+=("$S"); done
done
for C in "${CHANGED_SERVICES[@]}"; do
  [ "$C" = "user-service" ] || [ "$C" = "payment-service" ] || ORDERED+=("$C")
done
CHANGED_SERVICES=("${ORDERED[@]}")

if [ ${#CHANGED_SERVICES[@]} -eq 0 ] && [ "$REBUILD_ADMIN" = false ] && [ "$REBUILD_SUPPORT" = false ]; then
  echo "$LOG_PREFIX Nothing to deploy."
  exit 0
fi

# Build and restart changed backend services
if [ ${#CHANGED_SERVICES[@]} -gt 0 ]; then
  echo "$LOG_PREFIX Services to update: ${CHANGED_SERVICES[*]}"

  for SERVICE in "${CHANGED_SERVICES[@]}"; do
    NEEDS_INSTALL=false
    if git diff --name-only "$OLD_HEAD" "$NEW_HEAD" | grep -qE "^$SERVICE/package(-lock)?\.json$" || [ "$FULL_DEPLOY" = true ]; then
      NEEDS_INSTALL=true
    fi

    if [ "$NEEDS_INSTALL" = true ]; then
      bash ./build-all.sh --install --build "$SERVICE"
    else
      bash ./build-all.sh --build "$SERVICE"
    fi

    # Same first-deploy guard as preprod: pm2 restart on an app that was never
    # started fails, the deploy still reports success, and the service never runs.
    if pm2 describe "${PM2_NAME[$SERVICE]}" > /dev/null 2>&1; then
      pm2 restart "${PM2_NAME[$SERVICE]}" --update-env
    else
      echo "$LOG_PREFIX  ${PM2_NAME[$SERVICE]} not running — starting it for the first time"
      pm2 start ecosystem.config.js --only "${PM2_NAME[$SERVICE]}"
    fi
    echo "$LOG_PREFIX  ${PM2_NAME[$SERVICE]} restarted"
    # Security plan Phase 2: the Blnk sync worker runs user-service's build; restart it
    # with it (it is started by hand the first time, once BLNK_URL is set).
    if [ "$SERVICE" = "user-service" ] && pm2 describe blnk-sync > /dev/null 2>&1; then
      pm2 restart blnk-sync --update-env
      echo "$LOG_PREFIX  blnk-sync restarted"
    fi
  done
fi

# Rebuild admin frontend if changed
if [ "$REBUILD_ADMIN" = true ]; then
  echo "$LOG_PREFIX Rebuilding admin frontend..."
  cd "$ADMIN_DIR"
  if git diff --name-only "$OLD_HEAD" "$NEW_HEAD" | grep -qE "^admin-frontend-ms/package(-lock)?\.json$" || [ "$FULL_DEPLOY" = true ]; then
    npm install
  fi
  # Explicit exit-code check. Historically an admin-side TS error slipped through
  # here even with `set -e` at the top of the script — the SSH-action wrapper
  # reported the whole deploy green and prod kept serving the stale bundle
  # (dist last touched Jul 1). Forcing the check + explicit exit 1 makes the
  # deploy step visibly fail in GitHub Actions when the admin build breaks.
  if ! npm run build; then
    echo "$LOG_PREFIX ERROR: Admin frontend build failed. Prod dist NOT updated."
    exit 1
  fi
  cd "$PROD_DIR"
  echo "$LOG_PREFIX Admin frontend rebuilt"
fi

# Rebuild the SBC Support agent front (support.sniperbuisnesscenter.com) if changed.
# Same explicit exit-code check as the admin block. Skipped while the
# directory does not exist yet (the front ships on its own branch).
if [ "$REBUILD_SUPPORT" = true ] && [ -d "$SUPPORT_DIR" ]; then
  echo "$LOG_PREFIX Rebuilding support frontend..."
  cd "$SUPPORT_DIR"
  if git diff --name-only "$OLD_HEAD" "$NEW_HEAD" | grep -qE "^support-frontend/package(-lock)?\.json$" || [ "$FULL_DEPLOY" = true ] || [ ! -d node_modules ]; then
    npm install
  fi
  if ! npm run build; then
    echo "$LOG_PREFIX ERROR: Support frontend build failed. Prod dist NOT updated."
    exit 1
  fi
  cd "$PROD_DIR"
  echo "$LOG_PREFIX Support frontend rebuilt"
fi

pm2 save

# Health check
echo "$LOG_PREFIX Running health checks..."
sleep 5

PORTS=("3001" "3002" "3003" "3004" "3006" "3007" "3008" "3009" "3010" "3012" "3013" "3014")
FAILED=0

for PORT in "${PORTS[@]}"; do
  # Services are inconsistent: user/notification/payment/product/settings
  # expose /health; tombola/chat expose /api/health. Accept either.
  if curl -sf "http://localhost:$PORT/api/health" > /dev/null 2>&1 \
     || curl -sf "http://localhost:$PORT/health" > /dev/null 2>&1; then
    echo "$LOG_PREFIX  Port $PORT: OK"
  else
    echo "$LOG_PREFIX  Port $PORT: FAILED"
    FAILED=1
  fi
done

if [ $FAILED -eq 1 ]; then
  echo "$LOG_PREFIX WARNING: Some services failed health check. Check PM2 logs."
  exit 1
fi

echo "$LOG_PREFIX Production deployment completed successfully at $(date)"
