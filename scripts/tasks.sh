#!/usr/bin/env bash

set -euo pipefail

# Helpers for the Taskfile. Configured via environment variables:
#   IMAGE      Docker image to run
#   CONTAINER  container name
#   HOST_PORT  port published on the host
#   HOST_IP    LAN address for the certificate (detected when empty)

function host_ip() {
    if command -v ip >/dev/null; then
        ip route get 1.1.1.1 | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }'
    elif command -v ipconfig >/dev/null; then
        ipconfig getifaddr en0
    fi
}

function run() {
    local ip=${HOST_IP:-}

    if [[ -z $ip ]]; then
        ip=$(host_ip)
    fi
    if [[ -z $ip ]]; then
        echo 'Cannot detect the LAN address; set HOST_IP in the .env file.' >&2
        exit 1
    fi

    docker rm --force "$CONTAINER" >/dev/null 2>&1 || true
    docker run \
        --detach \
        --name "$CONTAINER" \
        --restart unless-stopped \
        --publish "$HOST_PORT:8080" \
        --env "CP_CERT_SAN=IP:$ip" \
        --volume cloudpets-certs:/app/certs \
        --volume cloudpets-data:/app/data \
        "$IMAGE" >/dev/null

    echo "Open https://$ip:$HOST_PORT on the phone"
}

function main() {
    local cmd=${1:-}

    case $cmd in
        run) run ;;
        *)
            echo "Usage: $0 {run}" >&2
            exit 1
            ;;
    esac
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    main "$@"
fi
