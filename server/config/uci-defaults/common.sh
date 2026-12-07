#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only

# default hostname
uci set system.@system[0].hostname='DumbApOpenwrt'
uci set system.@system[0].zonename='Asia/Dubai'
uci set system.@system[0].timezone='GST-4'

#delete default interfaces

while uci show network | grep -q "=interface"; do
    uci delete network.@interface[0]
done

while uci show network | grep -q "=device"; do
    uci delete network.@device[0]
done
