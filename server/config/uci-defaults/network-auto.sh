# SPDX-License-Identifier: AGPL-3.0-only


# Auto-detect the port layout from /etc/board.json (works for swconfig, DSA
# and plain single/multi NIC boards) and put every port (WAN included) into a
# single bridge on the control-plane VLAN, which gets its address via DHCP.
# The values below come from network.json when the image is built
# (firmware/first_boot.py); "Apply changes" sets up the other VLANs later.
. /usr/share/libubox/jshn.sh

CONTROL_VLAN='@CONTROL_VLAN@'      # the control-plane VLAN id
WAN_TAGGED='@WAN_TAGGED@'          # 1 = the uplink (wan) port carries it with a tag
LAN_TAGGED='@LAN_TAGGED@'          # 1 = the lan ports carry it with a tag
CONTROL_ZONE='@CONTROL_ZONE@'      # its firewall zone (from firewall-zones; accepts input, for SSH)
ZONE_INPUT='@ZONE_INPUT@'
ZONE_OUTPUT='@ZONE_OUTPUT@'
ZONE_FORWARD='@ZONE_FORWARD@'
CONTROL_IF="vlan${CONTROL_VLAN}"

# a port (or device) as it joins the control VLAN: tagged -> <port>.<vlan>
tagged_for() {
    if [ "$1" = wan ]; then [ "$WAN_TAGGED" = 1 ]; else [ "$LAN_TAGGED" = 1 ]; fi
}

BRIDGE_PORTS=""
add_bridge_port() {
    [ -n "$1" ] || return
    case " $BRIDGE_PORTS " in
        *" $1 "*) ;;
        *) BRIDGE_PORTS="${BRIDGE_PORTS:+$BRIDGE_PORTS }$1" ;;
    esac
}

# delete switch_vlans because sw makes wan and lan vlans
while uci -q get network.@switch_vlan[0] >/dev/null; do
    uci delete network.@switch_vlan[0]
done

json_init
json_load_file /etc/board.json

HAS_SWITCH=0
if json_is_a switch object; then
    json_select switch
    json_get_keys switches
    for sw in $switches; do
        json_select "$sw"
        json_is_a ports array || { json_select ..; continue; }
        json_select ports
        json_get_keys port_idxs

        cpu_num=""
        cpu_dev=""
        front_ports=""
        for idx in $port_idxs; do
            json_select "$idx"
            num=""
            device=""
            role=""
            json_get_vars num device role
            if [ -n "$device" ]; then
                # port wired to the SoC; use the first one
                if [ -z "$cpu_num" ]; then
                    cpu_num="$num"
                    cpu_dev="$device"
                fi
            elif tagged_for "$role"; then
                front_ports="${front_ports:+$front_ports }${num}t"
            else
                front_ports="${front_ports:+$front_ports }$num"
            fi
            json_select ..
        done
        json_select ..   # ports
        json_select ..   # $sw

        [ -n "$cpu_num" ] || continue
        HAS_SWITCH=1

        # the control VLAN: every front port (tagged or not, per role), CPU tagged
        uci add network switch_vlan
        uci set network.@switch_vlan[-1].device="$sw"
        uci set network.@switch_vlan[-1].vlan="$CONTROL_VLAN"
        uci set network.@switch_vlan[-1].ports="${front_ports} ${cpu_num}t"

        add_bridge_port "${cpu_dev}.${CONTROL_VLAN}"
    done
    json_select ..   # switch
fi

# DSA / plain NIC boards (skip on swconfig, there lan/wan are eth0.1/eth0.2)
if [ "$HAS_SWITCH" = 0 ] && json_is_a network object; then
    json_select network
    for role in lan wan; do
        json_is_a "$role" object || continue
        json_select "$role"
        if json_is_a ports array; then
            json_get_values ports ports
        else
            ports=""
            json_get_var ports device
        fi
        for p in $ports; do
            if tagged_for "$role"; then add_bridge_port "${p}.${CONTROL_VLAN}"; else add_bridge_port "$p"; fi
        done
        json_select ..
    done
    json_select ..
fi

# last resort
if [ -z "$BRIDGE_PORTS" ]; then
    if tagged_for lan; then BRIDGE_PORTS="eth0.${CONTROL_VLAN}"; else BRIDGE_PORTS="eth0"; fi
fi

# bridge device
uci set network.${CONTROL_IF}dev='device'
uci set network.${CONTROL_IF}dev.type='bridge'
uci set network.${CONTROL_IF}dev.name="br-${CONTROL_IF}"
for p in $BRIDGE_PORTS; do
    uci add_list network.${CONTROL_IF}dev.ports="$p"
done

# create the interface
uci set network.${CONTROL_IF}='interface'
uci set network.${CONTROL_IF}.device="br-${CONTROL_IF}"
uci set network.${CONTROL_IF}.proto='dhcp'

# The server manages the firewall zones (network.json "firewall-zones"):
# OpenWrt's own zones and forwardings go, with the rules of zones that are
# gone (OpenWrt's are all for wan); the control VLAN's zone is made here,
# "Apply changes" sets up the rest.
for t in zone forwarding; do
    while uci -q get firewall.@$t[0] >/dev/null; do
        uci delete firewall.@$t[0]
    done
done
other_zone() { [ -n "$1" ] && [ "$1" != "*" ] && [ "$1" != "$CONTROL_ZONE" ]; }
i=0
while uci -q get firewall.@rule[$i] >/dev/null; do
    if other_zone "$(uci -q get firewall.@rule[$i].src)" || other_zone "$(uci -q get firewall.@rule[$i].dest)"; then
        uci delete firewall.@rule[$i]
    else
        i=$((i+1))
    fi
done
uci set firewall.zone_${CONTROL_ZONE}='zone'
uci set firewall.zone_${CONTROL_ZONE}.name="$CONTROL_ZONE"
uci set firewall.zone_${CONTROL_ZONE}.input="$ZONE_INPUT"
uci set firewall.zone_${CONTROL_ZONE}.output="$ZONE_OUTPUT"
uci set firewall.zone_${CONTROL_ZONE}.forward="$ZONE_FORWARD"
uci add_list firewall.zone_${CONTROL_ZONE}.network="$CONTROL_IF"
