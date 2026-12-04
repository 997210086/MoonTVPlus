#!/usr/bin/env bash

set -euo pipefail

read -r secret
read -r emby_token
secret="${secret%$'\r'}"
emby_token="${emby_token%$'\r'}"

template=/tmp/nginx-emby-relay.conf.template
target=/etc/nginx/sites-available/emby-relay

sed \
  -e "s#__MOONTV_EMBY_SECRET__#__moontv_emby_${secret}#g" \
  -e "s#__EMBY_AUTH_TOKEN__#${emby_token}#g" \
  "$template" > "$target"
chmod 600 "$target"

nginx -t
systemctl restart nginx

host_name="emby.38-14-193-154.sslip.io"
base_url="https://${host_name}/__moontv_emby_${secret}"
resolve_arg="${host_name}:443:127.0.0.1"

relay_status="$(curl -sS -o /dev/null -w '%{http_code}' \
  --http1.1 --resolve "$resolve_arg" "$base_url/System/Info/Public" -k)"
views_status="$(curl -sS -o /tmp/emby-relay-views.json -w '%{http_code}' \
  --http1.1 --resolve "$resolve_arg" \
  "$base_url/Users/ce10bcaf8fa94b8f8ff059b7f063b9cc/Views" -k)"
views_count="invalid"
if [[ "$views_status" == "200" ]]; then
  views_count="$(python3 -c \
    'import json; print(len(json.load(open("/tmp/emby-relay-views.json")).get("Items", [])))')"
fi

echo "relay_http=${relay_status}"
echo "views_http=${views_status}"
echo "views=${views_count}"
if [[ "$views_status" != "200" ]]; then
  head -c 300 /tmp/emby-relay-views.json
  echo
  exit 1
fi
