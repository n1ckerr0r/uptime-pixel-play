# Выкладка на сервер

Сервер: Ubuntu 22.04/24.04 с публичным IP (у нас — ВМ `hw3-api-agent` в Яндекс Облаке, `153.51.165.164`).

## Первая установка и обновления

1. Запушь проект в GitHub (ветка `main`).
2. Выполни на своём компьютере одну команду:

```bash
ssh ubuntu@153.51.165.164 'curl -fsSL https://raw.githubusercontent.com/n1ckerr0r/uptime-pixel-play/main/deploy/install.sh | sudo bash'
```

Скрипт `deploy/install.sh`:

1. Останавливает и отключает старые приложения на сервере (свои systemd-сервисы, docker-контейнеры, pm2, uvicorn). Их файлы не удаляются — вернуть можно `sudo systemctl enable --now <имя>`.
2. Ставит Node.js 22, nginx, certbot, sqlite3, git.
3. Клонирует репозиторий в `/opt/uptime-pixel-play` и собирает игру (`npm ci && npm run build`).
4. Запускает сервер рекордов как сервис `uptime-api` (только на `127.0.0.1:3001`, база — `/var/lib/uptime/uptime.db`).
5. Настраивает nginx: статика игры + прокси `/api` → сервер рекордов, и выпускает HTTPS-сертификат Let's Encrypt.
6. Ставит ежедневную копию базы в `/var/backups/uptime` (хранится 14 дней).

**Обновление** — та же команда: скрипт заберёт свежий код из `main`, пересоберёт и перезапустит.

## Адрес

Своего домена нет, поэтому используется бесплатный `sslip.io`: адрес `https://153-51-165-164.sslip.io` сам указывает на IP сервера, и под него выпускается настоящий сертификат. Свой домен: `DOMAIN=game.example.ru` перед `bash` в команде выше (A-запись домена должна смотреть на IP сервера).

⚠️ У ВМ **динамический** IP: если её остановить и запустить, адрес поменяется и сайт переедет на другой sslip-адрес. Чтобы этого не было, в консоли Яндекс Облака сделай IP статическим (ВМ → «Сделать статическим»; это немного стоит) или купи домен.

## Полезное на сервере

```bash
journalctl -u uptime-api -f           # логи сервера рекордов
sudo systemctl restart uptime-api     # перезапуск
sudo /usr/local/bin/uptime-backup     # копия базы прямо сейчас
ls /var/backups/uptime                # копии
```

Восстановить базу из копии:

```bash
sudo systemctl stop uptime-api
sudo cp /var/backups/uptime/uptime-ГГГГ-ММ-ДД.db /var/lib/uptime/uptime.db
sudo chown uptime: /var/lib/uptime/uptime.db
sudo systemctl start uptime-api
```
