# SPDX-License-Identifier: AGPL-3.0-only

# Announce this AP on the control plane by mDNS (multicast 224.0.0.251:5353,
# OpenWrt's umdns): the server finds new APs this way (Devices: Discovered)
# and follows adopted ones whose address comes from DHCP. The announcement
# says "a HomeSDN AP of server SERVER_ID is here" (the id of the server that
# built this image, a UUID: another HomeSDN on the network ignores it); the
# server then checks it over SSH with its own key.
if [ -f /etc/config/umdns ]; then
    mkdir -p /etc/umdns
    cat > /etc/umdns/homesdn.json << 'EOF'
{ "homesdn": { "service": "_homesdn._tcp.local", "port": 22, "txt": [ "v=1", "server=@SERVER_ID@" ] } }
EOF
    # only on the control plane (CONTROL_IF: network-auto.sh)
    uci -q delete umdns.@umdns[0].network
    uci add_list umdns.@umdns[0].network="$CONTROL_IF"
    /etc/init.d/umdns enable
fi
