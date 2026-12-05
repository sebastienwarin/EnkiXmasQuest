FROM alpine:3.22 AS download

ARG POCKETBASE_VERSION=0.40.5
ARG TARGETARCH

RUN apk add --no-cache ca-certificates unzip wget \
    && case "${TARGETARCH}" in \
      amd64) PB_SHA256=1dbea1b01eb3dfe64953513859d01e759c96650c4e3264fa4eecd54b769382e4 ;; \
      arm64) PB_SHA256=570baa1c45d2fb92fc0073582b945ca0ece03cbf9837ccabf49a222f99dd02e3 ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && wget -q "https://github.com/pocketbase/pocketbase/releases/download/v${POCKETBASE_VERSION}/pocketbase_${POCKETBASE_VERSION}_linux_${TARGETARCH}.zip" -O /tmp/pocketbase.zip \
    && echo "${PB_SHA256}  /tmp/pocketbase.zip" | sha256sum -c - \
    && unzip /tmp/pocketbase.zip pocketbase -d /usr/local/bin \
    && chmod +x /usr/local/bin/pocketbase

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata \
    && mkdir -p /pb_data /pb_public
COPY --from=download /usr/local/bin/pocketbase /usr/local/bin/pocketbase
COPY pb_hooks/ /pb_hooks/
COPY pb_migrations/ /pb_migrations/
COPY healthcheck.sh /usr/local/bin/quest-healthcheck
RUN chmod +x /usr/local/bin/quest-healthcheck \
    && pocketbase --version | grep -F '0.40.5'

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["/usr/local/bin/quest-healthcheck"]
ENTRYPOINT ["pocketbase"]
CMD ["serve", "--http=0.0.0.0:8090", "--dir=/pb_data", "--publicDir=/pb_public", "--hooksDir=/pb_hooks", "--migrationsDir=/pb_migrations", "--automigrate=true"]
