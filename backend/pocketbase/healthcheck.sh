#!/bin/sh
set -eu
wget -q -T 3 -O /dev/null http://127.0.0.1:8090/api/health
exec wget -q -T 3 -O /dev/null http://127.0.0.1:8090/api/quest/public/snapshot
