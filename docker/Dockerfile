# SPDX-License-Identifier: AGPL-3.0-only
#
# HomeSDN on Debian 13 (trixie). docker/compose.yaml builds it straight from
# the GitHub repository; from a checkout, at the repo root:
#
#   docker build -f docker/Dockerfile -t homesdn .
#
# The image is made from a package, like a release: in a git checkout the
# first stage runs package.py (which writes the commit, branch and date into
# server/project.toml, shown in the footer); from an unpacked release (no
# .git) the files are already a package.

# ---- 1: the package ----
FROM debian:13-slim AS package
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 git \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN if [ -d .git ]; then \
      python3 package.py --dir /pkg; \
    else \
      mkdir /pkg && cp -a server web-ui docs start LICENSE AUTHORS /pkg/ && python3 /pkg/docs/build.py; \
    fi

# ---- 2: the image ----
FROM debian:13-slim

# Python 3.13 and paramiko (SSH to the APs; it brings cryptography, used for
# the server's own key), from Debian
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 python3-paramiko ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# its own user: the server needs no root (it only makes outgoing SSH / HTTPS
# connections and listens on an unprivileged port)
RUN useradd --system --home-dir /app --shell /usr/sbin/nologin homesdn

WORKDIR /app
COPY --from=package --chown=homesdn:homesdn /pkg/start /pkg/LICENSE /pkg/AUTHORS ./
COPY --from=package --chown=homesdn:homesdn /pkg/server/ server/
COPY --from=package --chown=homesdn:homesdn /pkg/web-ui/ web-ui/
COPY --from=package --chown=homesdn:homesdn /pkg/docs/ docs/

# data/ (your network, users, keys, history) is made by the server on its first
# start: keep it outside the image (compose.yaml: ./data next to it), so it
# survives new images
RUN mkdir data && chown homesdn:homesdn data && chmod 700 data
VOLUME /app/data

# it starts as root only to run as the data folder's owner (entrypoint.sh: no
# setting up of the folder needed); HomeSDN itself never runs as root
COPY docker/entrypoint.sh /usr/local/bin/homesdn-entrypoint
RUN chmod 755 /usr/local/bin/homesdn-entrypoint
ENTRYPOINT ["homesdn-entrypoint"]
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOME=/app
EXPOSE 8080

# 0.0.0.0:8080 inside the container: the command line wins over the listen
# addresses in settings.json (the published port decides who can reach it).
# compose.yaml uses the host's network (for discovery) and its own command instead
CMD ["./start", "--ip4", "0.0.0.0:8080"]
# stop it like Ctrl+C (in a container it runs as PID 1, which ignores SIGTERM)
STOPSIGNAL SIGINT

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/login', timeout=4)" || exit 1
