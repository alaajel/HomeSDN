# SPDX-License-Identifier: AGPL-3.0-only

# make sure radios were detected
[ -s /etc/config/wireless ] || wifi config

# delete default openwrt access points
while uci show wireless | grep -q "=wifi-iface"; do
    uci delete wireless.@wifi-iface[0]
done

# the country from network.json's "wireless-country" (firmware/first_boot.py):
# it decides the channels and power allowed. Empty: OpenWrt's default (the
# world-wide rules) until the first apply sets it
COUNTRY='@COUNTRY@'

# setup the channel and country on every detected radio
# (band per radio: uci get wireless.<radio>.band -> 2g / 5g / 6g)
for radio in $(uci show wireless | sed -n 's/^wireless\.\([^.=]*\)=wifi-device$/\1/p'); do
    uci set wireless.$radio.channel='auto'
    [ -n "$COUNTRY" ] && uci set wireless.$radio.country="$COUNTRY"
done
