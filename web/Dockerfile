FROM nginx:1.28-alpine

COPY deploy/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/40-quest-config.sh /docker-entrypoint.d/40-quest-config.sh
COPY admin/*.html admin/*.css admin/*.mjs admin/runtime-config.json /usr/share/nginx/html/admin/
COPY ble-test/*.html ble-test/*.css ble-test/*.js ble-test/*.LICENSE /usr/share/nginx/html/ble-test/
COPY team/*.html team/*.css team/*.mjs /usr/share/nginx/html/team/
COPY control-center/*.html control-center/*.css control-center/*.mjs /usr/share/nginx/html/control-center/
COPY control-center/symbol-registry-v2.json /usr/share/nginx/html/control-center/symbol-registry-v2.json
COPY control-center/audio.json /usr/share/nginx/html/control-center/audio.json
COPY control-center/assets/audio/ /usr/share/nginx/html/control-center/assets/audio/
COPY control-center/assets/team-qr.png /usr/share/nginx/html/control-center/assets/team-qr.png
COPY control-center/assets/logo.svg /usr/share/nginx/html/control-center/assets/logo.svg
RUN chmod +x /docker-entrypoint.d/40-quest-config.sh \
    && rm /usr/share/nginx/html/index.html /usr/share/nginx/html/50x.html

ENV POCKETBASE_URL=https://pocketbase.example.invalid/
ENV NGINX_ENVSUBST_FILTER=^QUEST_CONNECT_SOURCE$
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
