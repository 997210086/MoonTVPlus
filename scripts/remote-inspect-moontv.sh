#!/usr/bin/env bash
set -euo pipefail

echo "=== system ==="
hostname
uptime
free -h
df -h /

echo "=== nginx files ==="
find /etc/nginx/sites-available /etc/nginx/sites-enabled /etc/nginx/conf.d -maxdepth 2 -type f -o -type l 2>/dev/null | sort

echo "=== moontv nginx ==="
if [ -f /etc/nginx/sites-available/moontv ]; then
  sed -n '1,240p' /etc/nginx/sites-available/moontv
fi

echo "=== nginx summary ==="
nginx -T 2>/dev/null | grep -E 'server_name|listen|ssl_certificate|proxy_pass|proxy_set_header (Upgrade|Connection|Host|X-Forwarded-Proto)' | head -160 || true

echo "=== certificates ==="
certbot certificates 2>/dev/null || true
find /etc/letsencrypt/live -maxdepth 2 -type f -o -type l 2>/dev/null | sort || true

echo "=== listeners ==="
ss -lntp | head -40

echo "=== routing ==="
ip route
curl -sS -o /dev/null -w 'worker_direct code=%{http_code} dns=%{time_namelookup} tcp=%{time_connect} tls=%{time_appconnect} ttfb=%{time_starttransfer} total=%{time_total} ip=%{remote_ip}\n' https://moontv-plus.997210086.workers.dev/api/server-config || true
