#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
#
# Build the HomeSDN image, tagged homesdn:latest (the name docker/compose.yaml
# and "docker run homesdn" use).
#
#   docker/build.sh                  from this checkout, its files as they are (the
#                                    footer shows its commit; "modified" with
#                                    uncommitted changes)
#   docker/build.sh --github [REF]   from the GitHub repository: master, or a
#                                    branch or tag (v0.2.0)
#   docker/build.sh --tag NAME       another name than homesdn:latest
#
# Uses docker, or podman when docker isn't installed or can't be used by you.
# Your data/ is never in the image (docker/Dockerfile.dockerignore).
set -eu

# run from anywhere: the repository is the folder above this script's
cd "$(dirname "$(readlink -f "$0")")/.."

TAG=homesdn:latest
SOURCE=checkout
REF=master
while [ $# -gt 0 ]; do
    case "$1" in
        --github)
            SOURCE=github
            if [ $# -gt 1 ] && [ "${2#-}" = "$2" ]; then REF=$2; shift; fi ;;
        --tag)
            [ $# -gt 1 ] || { echo "build.sh: --tag needs a name, e.g. homesdn:0.3.0" >&2; exit 2; }
            TAG=$2; shift ;;
        -h|--help)
            sed -n '3,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *)
            echo "build.sh: unknown option $1 (see docker/build.sh --help)" >&2; exit 2 ;;
    esac
    shift
done

# the engine: docker when it answers, else podman
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    ENGINE=docker
elif command -v podman >/dev/null 2>&1; then
    ENGINE=podman
else
    echo "build.sh: neither docker nor podman can be used here (docker installed but refused? add yourself" \
         "to the docker group, or install podman)" >&2
    exit 1
fi

if [ "$SOURCE" = github ]; then
    URL=$(sed -n 's/^source_url = "\(.*\)"$/\1/p' server/project.toml)
    [ -n "$URL" ] || { echo "build.sh: no source_url in server/project.toml" >&2; exit 1; }
    CONTEXT="$URL.git#$REF"
else
    CONTEXT=.
fi
echo "building $TAG from ${SOURCE} ($CONTEXT) with $ENGINE"

if [ "$ENGINE" = docker ]; then
    # (.git kept in a GitHub build: the footer shows the commit)
    docker build -f docker/Dockerfile -t "$TAG" --build-arg BUILDKIT_CONTEXT_KEEP_GIT_DIR=1 "$CONTEXT"
elif [ "$SOURCE" = github ]; then
    # the docker format: the image's HEALTHCHECK and STOPSIGNAL are docker's
    podman build --format docker -f docker/Dockerfile -t "$TAG" "$CONTEXT"
else
    # (podman is told the ignore file itself: data/ stays out of the build)
    podman build --format docker -f docker/Dockerfile --ignorefile docker/Dockerfile.dockerignore -t "$TAG" .
fi

echo "built $TAG: \"docker compose up -d\" (without --build) in docker/ starts it," \
     "see docs/documentation/installation.md#docker"
