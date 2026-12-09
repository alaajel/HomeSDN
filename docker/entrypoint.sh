#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
#
# Starts HomeSDN as the owner of its data folder (/app/data: ./data next to
# compose.yaml), never as root, so the folder works without setting anything up:
#   - new (Docker made it, root's): it's given to the image's homesdn user;
#   - made by you: HomeSDN runs as you, so its files stay yours on the host;
#   - anything inside owned by someone else (e.g. copied from an old volume) is
#     given to that same user, or HomeSDN couldn't read it.
# Started as another user (a "user:" in compose.yaml, docker run --user): runs
# as that user as it is, so the folder must already be that user's.
set -e
DATA=/app/data
if [ "$(id -u)" = 0 ]; then
    if [ "$(stat -c %u "$DATA")" = 0 ]; then
        chown homesdn:homesdn "$DATA"
    fi
    owner=$(stat -c %u "$DATA")
    group=$(stat -c %g "$DATA")
    chmod 700 "$DATA"                       # wifi passwords, SSH keys: only its owner
    if [ -n "$(find "$DATA" ! -uid "$owner" -print -quit)" ]; then
        chown -R "$owner:$group" "$DATA"
    fi
    exec setpriv --reuid="$owner" --regid="$group" --clear-groups "$@"
fi
if [ ! -w "$DATA" ] || [ ! -x "$DATA" ]; then
    echo "homesdn: can't write to $DATA as user $(id -u): remove \"user:\" from compose.yaml" \
         "(the image then sets the folder up by itself), or make the folder that user's" >&2
    exit 1
fi
exec "$@"
