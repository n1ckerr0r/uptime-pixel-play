#!/usr/bin/env bash
# Установка и обновление Uptime Pixel Play на чистом Ubuntu 22.04/24.04.
#
# Запуск на сервере (одна команда, повторный запуск = обновление до свежего кода из GitHub):
#   curl -fsSL https://raw.githubusercontent.com/n1ckerr0r/uptime-pixel-play/main/deploy/install.sh | sudo bash
#
# Что делает:
#   1. Останавливает и отключает старые приложения (свои systemd-сервисы, docker-контейнеры, pm2, uvicorn).
#      Файлы старых приложений НЕ удаляются — их можно вернуть: systemctl enable --now <имя>.
#   2. Ставит Node.js 22, nginx, certbot, sqlite3, git.
#   3. Забирает код из GitHub в /opt/uptime-pixel-play и собирает игру.
#   4. Запускает сервер рекордов как systemd-сервис uptime-api (порт 3001 только на localhost).
#   5. Настраивает nginx: игра + /api, и HTTPS-сертификат Let's Encrypt.
#   6. Каждую ночь копирует базу рекордов в /var/backups/uptime (хранит 14 дней).
#
# Переменные (необязательно): REPO, BRANCH, DOMAIN (по умолчанию <ip-через-дефисы>.sslip.io).
set -euo pipefail

REPO="${REPO:-https://github.com/n1ckerr0r/uptime-pixel-play.git}"
BRANCH="${BRANCH:-main}"
APP_DIR=/opt/uptime-pixel-play
DATA_DIR=/var/lib/uptime
APP_USER=uptime

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "Нужны права root: запусти через sudo" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
log "1/7 Останавливаю старые приложения"
# Свои systemd-сервисы: файлы в /etc/systemd/system, которые не принадлежат ни одному пакету.
for unit in /etc/systemd/system/*.service; do
  [ -e "$unit" ] || continue
  [ -L "$unit" ] && continue # ссылки — это алиасы системных сервисов
  name="$(basename "$unit")"
  case "$name" in
    uptime-api.service | snap.* | snapd* | cloud-* | yandex* | ssh* | systemd-*) continue ;;
  esac
  if dpkg -S "$unit" >/dev/null 2>&1; then continue; fi
  echo "  отключаю $name"
  systemctl disable --now "$name" || true
done
# Docker-контейнеры: останавливаем и снимаем автозапуск.
if command -v docker >/dev/null 2>&1; then
  ids="$(docker ps -q || true)"
  if [ -n "$ids" ]; then
    echo "  останавливаю docker-контейнеры: $(docker ps --format '{{.Names}}' | tr '\n' ' ')"
    # shellcheck disable=SC2086
    docker update --restart=no $ids >/dev/null || true
    # shellcheck disable=SC2086
    docker stop $ids >/dev/null || true
  fi
fi
# pm2 и запущенные руками python-серверы.
for u in root ubuntu; do
  id "$u" >/dev/null 2>&1 && sudo -u "$u" -H bash -lc 'command -v pm2 >/dev/null && pm2 kill' >/dev/null 2>&1 || true
done
pkill -f 'uvicorn|gunicorn|fastapi' || true

# ---------------------------------------------------------------------------
log "2/7 Ставлю пакеты"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y ca-certificates curl git nginx sqlite3 certbot python3-certbot-nginx
need_node=1
if command -v node >/dev/null 2>&1; then
  # Нужен Node >= 22.13: в нём встроенный SQLite работает без флагов.
  if node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'; then
    need_node=0
  fi
fi
if [ "$need_node" -eq 1 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
echo "  node $(node -v), npm $(npm -v)"

# ---------------------------------------------------------------------------
log "3/7 Забираю код из GitHub"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$APP_DIR" reset --hard "origin/$BRANCH"
else
  rm -rf "$APP_DIR"
  git clone --depth 1 --branch "$BRANCH" "$REPO" "$APP_DIR"
fi
chown -R "$APP_USER:" "$APP_DIR"
echo "  версия: $(git -C "$APP_DIR" log -1 --format='%h %s')"

# ---------------------------------------------------------------------------
log "4/7 Собираю игру (на слабом процессоре это пара минут)"
cd "$APP_DIR"
sudo -u "$APP_USER" -H npm ci --no-audit --no-fund
sudo -u "$APP_USER" -H npm run build

# ---------------------------------------------------------------------------
log "5/7 Запускаю сервер рекордов"
mkdir -p "$DATA_DIR"
chown "$APP_USER:" "$DATA_DIR"
install -m 644 deploy/uptime-api.service /etc/systemd/system/uptime-api.service
systemctl daemon-reload
systemctl enable uptime-api >/dev/null
systemctl restart uptime-api
for _ in $(seq 1 20); do
  curl -fsS http://127.0.0.1:3001/api/health >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:3001/api/health && echo "  сервер рекордов отвечает"

# ---------------------------------------------------------------------------
log "6/7 Настраиваю nginx и HTTPS"
IP="$(curl -fs -m 3 -H 'Metadata-Flavor: Google' \
  http://169.254.169.254/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip || true)"
[ -n "$IP" ] || IP="$(curl -fs -m 5 https://ifconfig.me || true)"
DOMAIN="${DOMAIN:-$(echo "$IP" | tr . -).sslip.io}"
echo "  адрес: $DOMAIN"
sed -e "s|__DOMAIN__|$DOMAIN|g" -e "s|__ROOT__|$APP_DIR/dist|g" deploy/nginx.conf >/etc/nginx/sites-available/uptime
# Старые сайты отключаем (их файлы остаются в sites-available).
find /etc/nginx/sites-enabled -mindepth 1 -maxdepth 1 ! -name uptime -exec rm -f {} +
ln -sf /etc/nginx/sites-available/uptime /etc/nginx/sites-enabled/uptime
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q 'Status: active'; then
  ufw allow 'Nginx Full' >/dev/null
fi
nginx -t
systemctl enable nginx >/dev/null
systemctl reload nginx || systemctl restart nginx
if certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect; then
  URL="https://$DOMAIN"
else
  echo "  HTTPS выпустить не удалось — сайт работает по http. Повтори запуск скрипта позже."
  URL="http://$DOMAIN"
fi

# ---------------------------------------------------------------------------
log "7/7 Настраиваю ежедневную копию базы"
install -m 755 deploy/backup.sh /usr/local/bin/uptime-backup
echo "17 4 * * * root /usr/local/bin/uptime-backup" >/etc/cron.d/uptime-backup

log "Готово!"
echo "  Игра:            $URL"
echo "  Проверка API:    $URL/api/health"
echo "  Логи сервера:    journalctl -u uptime-api -f"
echo "  Обновить игру:   запусти эту же команду ещё раз"
