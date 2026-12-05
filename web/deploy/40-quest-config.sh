#!/bin/sh
set -eu

# A deliberately narrow URL grammar prevents JS and nginx configuration injection.
case "$POCKETBASE_URL" in
    ""|*[!A-Za-z0-9:/._%~-]*)
        echo "POCKETBASE_URL must be an HTTPS URL without credentials, query or fragment" >&2
        exit 1
        ;;
esac
if ! printf '%s\n' "$POCKETBASE_URL" | grep -Eq '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9_./%~-]*)?$'; then
    echo "POCKETBASE_URL must be an HTTPS URL without credentials, query or fragment" >&2
    exit 1
fi
authority="${POCKETBASE_URL#https://}"
authority="${authority%%/*}"
case "$authority" in
    *:*)
        port="${authority##*:}"
        if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
            echo "POCKETBASE_URL must use a port between 1 and 65535" >&2
            exit 1
        fi
        ;;
esac
export QUEST_CONNECT_SOURCE
QUEST_CONNECT_SOURCE="$(printf '%s' "$POCKETBASE_URL" | sed -E 's#^(https://[^/]+).*#\1#')"
printf '{"POCKETBASE_URL":"%s"}\n' "$POCKETBASE_URL" \
    > /usr/share/nginx/html/admin/runtime-config.json
# The standard entrypoint renders templates before this script. Render again
# with only our allowlisted variable, leaving nginx's own variables untouched.
envsubst '${QUEST_CONNECT_SOURCE}' < /etc/nginx/templates/default.conf.template \
    > /etc/nginx/conf.d/default.conf
