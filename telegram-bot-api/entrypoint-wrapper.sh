#!/bin/sh
set -e

if [ -e /usr/local/lib/libmimalloc-preload.so ]; then
  export LD_PRELOAD="/usr/local/lib/libmimalloc-preload.so${LD_PRELOAD:+:$LD_PRELOAD}"
fi

exec /docker-entrypoint.sh "$@"
