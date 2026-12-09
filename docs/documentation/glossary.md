# Glossary

**802.11k**: Lets a client ask the AP for its neighbours (other APs nearby),
and lets the AP ask the client what it hears. HomeSDN uses it to show *also
hears*.

**802.11r (fast transition, FT)**: Lets a client move between APs of the same
network without a full reconnect: no gap in a call or stream. Shown as
*802.11r* in the History.

**802.11v (BSS transition)**: Lets an AP ask a client to move to another AP.
usteer uses it to steer clients.

**Adopt**: Taking a discovered AP into HomeSDN (Network > Devices >
*Discovered*): it's added to `network.json` and set up by itself.

**Apply**: Pushing the changes to the APs. *Apply changes* pushes only what
changed; [pending changes](#pending-changes) are written to `network.json` only
once every AP they change took them.

**Band steering**: Moving dual-band clients from 2.4 GHz to 5 GHz when their
signal is good enough.

**Bridge**: How the APs pass wifi traffic to the wired network: as if the
devices were plugged into the switch. The APs don't route.

**Build id**: HomeSDN's id of a firmware image (version, device, packages,
setup), also written on the AP (`/etc/ap-setup`).

**Control plane**: The VLAN the APs are managed on: their address for HomeSDN,
and where new APs come up after a flash.

**Data version**: The version of a file's format in `data/` (`"data_version"`).
A newer HomeSDN converts older files when it starts; an older one doesn't start
with a newer file.

**DHCP reservation**: A setting in your router that always gives a device
(by its MAC address) the same address.

**Discovery**: How HomeSDN finds APs built by it on the network: they announce
themselves by mDNS (multicast) on the control plane; the server checks each over
SSH before listing it.

**Dumb AP**: An access point that only provides wifi and bridges it; routing,
DHCP and the internet connection stay on the main router.

**Factory image**: The firmware file you install from a device's stock
firmware. The **sysupgrade** image is the one for a device already on OpenWrt.

**Firewall zone**: A group of interfaces with policies (accept, reject, drop)
for traffic to the AP itself, from it, and between zones.

**Host key**: The AP's SSH identity. HomeSDN remembers it, and refuses a
changed one (except right after its own flash).

**mDNS**: Multicast DNS: devices announce services on the local network
without a DNS server (224.0.0.251, port 5353). OpenWrt's `umdns` does it on the APs.

**OpenWrt**: The Linux system the APs run.

**Pending changes**: Edits that were saved but aren't in `network.json` yet
(`data/network.pending.json`): see them in Apply > Pending changes, then apply
them (all or nothing) or discard them (or revert them one by one).

**Profile / type**: OpenWrt's id of a device model, e.g.
`tplink_archer-c6-v2`; needed to build its firmware.

**Roaming**: Clients moving between APs as they move around the house.

**Server id**: A random UUID a HomeSDN server makes once (`server_id` in
`data/settings.json`). Its images announce it, so APs of another HomeSDN on the
same network are told apart.

**Session**: One login: a browser or app logged in as a user, until it logs
out, isn't used for a while, or is ended (Profile, or Settings > Users).

**SSID**: The name of a wifi network, as devices see it.

**Tagged / untagged**: On a wired port, a *tagged* VLAN's packets carry its id;
an *untagged* one's don't (a port has at most one untagged VLAN). Your switch and
the APs must agree on which.

**usteer**: The OpenWrt service that steers clients between bands and APs,
running on every AP and talking to the others.

**VLAN**: A separate network on the same cables, told apart by its id
(1-4094).
