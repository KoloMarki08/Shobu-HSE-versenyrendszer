#!/usr/bin/env bash
set -e

echo "=================================================================="
echo " TATAMI MASTER - AUTOMATIKUS DEBIAN VPS TELEPÍTŐ (tatamimaster.hu)"
echo "=================================================================="

# Ha nem rootként futtatják, sudo-val indítjuk újra
if [ "$EUID" -ne 0 ]; then
  echo "Root jogosultság szükséges, átváltás sudo-ra..."
  exec sudo bash "$0" "$@"
fi

export DEBIAN_FRONTEND=noninteractive

echo "[1/6] Alapcsomagok (Nginx, MariaDB, curl, unzip, openssl) telepítése..."
apt-get update -y
apt-get install -y nginx mariadb-server curl wget unzip ca-certificates libicu-dev openssl

echo "[2/6] MariaDB adatbázis-szerver indítása, 127.0.0.1 kötés és jogosultságok beállítása..."
mkdir -p /etc/mysql/mariadb.conf.d
cat >/etc/mysql/mariadb.conf.d/99-tatami-local.cnf <<'EOF'
[mysqld]
bind-address = 127.0.0.1
EOF

systemctl enable mariadb
systemctl restart mariadb

mkdir -p /etc/tatamimaster
chmod 700 /etc/tatamimaster
ENV_FILE="/etc/tatamimaster/tatamimaster.env"

DB_PASS=""
if [ -f "$ENV_FILE" ]; then
  DB_PASS="$(sed -n 's/^ConnectionStrings__DefaultConnection=.*Password=\([^;]*\);.*/\1/p' "$ENV_FILE" | head -n 1)"
fi
if [ -z "$DB_PASS" ]; then
  DB_PASS="$(openssl rand -hex 16)"
  cat >"$ENV_FILE" <<EOF
ConnectionStrings__DefaultConnection=Server=127.0.0.1;Database=shobu_verseny_db;User=tatami_app;Password=${DB_PASS};ConvertZeroDateTime=True;AllowZeroDateTime=True;
EOF
  chown root:root "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

mysql -u root <<EOF
CREATE DATABASE IF NOT EXISTS shobu_verseny_db CHARACTER SET utf8mb4 COLLATE utf8mb4_hungarian_ci;
CREATE USER IF NOT EXISTS 'tatami_app'@'127.0.0.1' IDENTIFIED BY '${DB_PASS}';
CREATE USER IF NOT EXISTS 'tatami_app'@'localhost' IDENTIFIED BY '${DB_PASS}';
ALTER USER 'tatami_app'@'127.0.0.1' IDENTIFIED BY '${DB_PASS}';
ALTER USER 'tatami_app'@'localhost' IDENTIFIED BY '${DB_PASS}';
GRANT ALL PRIVILEGES ON shobu_verseny_db.* TO 'tatami_app'@'127.0.0.1';
GRANT ALL PRIVILEGES ON shobu_verseny_db.* TO 'tatami_app'@'localhost';
FLUSH PRIVILEGES;
EOF

echo "[3/6] .NET 10.0 ASP.NET Core Runtime telepítése..."
if [ ! -x "/usr/share/dotnet/dotnet" ]; then
  DOTNET_TMP_DIR="$(mktemp -d)"
  chmod 700 "$DOTNET_TMP_DIR"
  curl -sSL https://dot.net/v1/dotnet-install.sh -o "$DOTNET_TMP_DIR/dotnet-install.sh"
  chmod +x "$DOTNET_TMP_DIR/dotnet-install.sh"
  "$DOTNET_TMP_DIR/dotnet-install.sh" --channel 10.0 --runtime aspnetcore --install-dir /usr/share/dotnet
  rm -rf "$DOTNET_TMP_DIR"
  ln -sf /usr/share/dotnet/dotnet /usr/bin/dotnet
fi

echo "[4/6] Projektfájlok bemásolása a /var/www/tatamimaster mappába..."
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p /var/www/tatamimaster/frontend
mkdir -p /var/www/tatamimaster/backend/App_Data

cp -r "$SCRIPT_DIR/index.html" "$SCRIPT_DIR/views" "$SCRIPT_DIR/CSS" "$SCRIPT_DIR/JS" /var/www/tatamimaster/frontend/
for f in jogi.html favicon.svg logo.svg logo.jpg eye-fill.svg eye-slash-fill.svg undo.svg redo.svg undo.png redo.png; do
  if [ -f "$SCRIPT_DIR/$f" ]; then
    cp "$SCRIPT_DIR/$f" /var/www/tatamimaster/frontend/
  fi
done

cp -r "$SCRIPT_DIR/linux-publish/"* /var/www/tatamimaster/backend/
chown -R www-data:www-data /var/www/tatamimaster
chmod -R 755 /var/www/tatamimaster/frontend
chmod -R 750 /var/www/tatamimaster/backend
chmod 700 /var/www/tatamimaster/backend/App_Data

echo "[5/6] C# Backend systemd szolgáltatás (tatamimaster.service) beállítása..."
cat >/etc/systemd/system/tatamimaster.service <<'EOF'
[Unit]
Description=Tatami Master Kyokushin Karate Versenyrendszer (.NET 10.0 API)
After=network.target mariadb.service

[Service]
WorkingDirectory=/var/www/tatamimaster/backend
ExecStart=/usr/share/dotnet/dotnet /var/www/tatamimaster/backend/Versenyrendszer.dll --urls "http://127.0.0.1:5008"
Restart=always
RestartSec=5
User=www-data
Environment=ASPNETCORE_ENVIRONMENT=Production
Environment=DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=false
EnvironmentFile=-/etc/tatamimaster/tatamimaster.env

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable tatamimaster.service
systemctl restart tatamimaster.service

echo "[6/6] Nginx webszerver és Reverse Proxy beállítása (tatamimaster.hu + 80.249.163.58)..."
cat >/etc/nginx/sites-available/tatamimaster <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      keep-alive;
}

server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name tatamimaster.hu www.tatamimaster.hu vps.tatamimaster.hu 80.249.163.58 _;

    root /var/www/tatamimaster/frontend;
    index index.html;

    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header Permissions-Policy "geolocation=(), microphone=(), camera=()" always;

    location ~* \.html$ {
        add_header Cache-Control "no-cache" always;
        try_files $uri =404;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:5008/api/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    location /hubs/ {
        proxy_pass http://127.0.0.1:5008/hubs/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
EOF

rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/tatamimaster /etc/nginx/sites-enabled/tatamimaster
nginx -t
systemctl enable nginx
systemctl restart nginx

echo "=================================================================="
echo " TELEPÍTÉS KÉSZ! A rendszer él:"
echo "   -> http://80.249.163.58"
echo "   -> http://tatamimaster.hu"
echo "=================================================================="
