#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only

# default hostname
uci set system.@system[0].hostname='DumbApOpenwrt'
# the time zone (POSIX TZ) from network.json's wifi-defaults "time-zone"
# (firmware/first_boot.py); empty: OpenWrt's default, UTC
TIMEZONE='@TIMEZONE@'
uci -q delete system.@system[0].zonename
[ -n "$TIMEZONE" ] && uci set system.@system[0].timezone="$TIMEZONE"

#delete default interfaces

while uci show network | grep -q "=interface"; do
    uci delete network.@interface[0]
done

while uci show network | grep -q "=device"; do
    uci delete network.@device[0]
done
