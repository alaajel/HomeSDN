# How-to

Common tasks, step by step. Each ends with **Apply** (the navbar's *Apply
changes*), which pushes what you saved to the APs.

## Add a new AP

**Already on OpenWrt:**

1. Plug it into your network so it's reachable on the control plane.
2. Network > Devices > **Add AP**: its name and its address on the control
   plane (VLAN n ★). **Save**.
3. If the server can't log in (*login refused* on the Devices page): turn on
   Settings > Server > *Also use this PC's SSH keys* (if this machine's key works
   on the AP), or add the server's public key (Settings > Server) to the AP's
   `/etc/dropbear/authorized_keys`. The server adds its own key then.
4. **Detect** its type (Network > Devices) and **Save**.
5. **Apply changes**: the AP gets everything.

**Still on its stock firmware:**

1. Firmware > **Build for another device**: find the device, build.
2. Downloads: take the **factory** file and install it through the vendor's web page.
3. Plug it into the control plane. A minute after it starts it shows under
   Network > Devices > **Discovered** (it announces itself; the server checks it
   over SSH with its own key first). Give it a name and press **Adopt**.
4. Reserve the address it shows in your router (it keeps its DHCP address).
   With automatic setup on, it gets everything by itself; otherwise press **Apply changes**.

If it doesn't show up (the server isn't on the control plane's network, e.g. a
router in between, or Docker without host networking): Network > Devices >
**Add AP** with its address, **Detect**, **Save**, **Apply changes**.

## Replace a broken AP

1. Give the new AP the old one's address (DHCP reservation, or set it on the AP).
2. A different model: its type can't be changed, so remove the old AP in
   Network > Devices (✕, **Save**), then add the new one (**Add AP** or adopt
   it), **Detect** its type, **Save**. The same model: nothing to change.
3. Its SSH host key is new: Devices > **Forget key** on that AP (admins).
4. Apply > **Or choose yourself**: all steps, that AP, **Apply selected**
   (or flash it from the Firmware page: it's then set up by itself).

## Rename or remove an AP

- **Rename**: Network > Devices, change its name, **Save**. Wifi networks
  limited to it follow the new name. Apply: its hostname changes.
- **Remove**: ✕ on its row, **Save**. HomeSDN stops managing it; the AP keeps
  its settings until you reset or reflash it.

## Take the VLANs from your router

When your OpenWrt router already has your networks (lan, guest, iot):

1. Network > **Import from router**: its address, `root`, its password (or none
   when it has HomeSDN's SSH key), **Read router**.
2. Check what it would change, then **Use these**.
3. Look over the VLANs and Firewall pages, **Save**, **Apply changes**.

## Add a guest or IoT network

1. Network > VLANs > **Add VLAN** (e.g. 20), Mode **none** (the APs only bridge
   it), **WAN tagged** on. Your router must have that VLAN and serve it (DHCP,
   firewall).
2. Network > Wi-Fi networks > **Add network**: its SSID, VLAN 20, a password,
   **Isolated** on (guests can't reach each other).
3. **Save**, **Apply changes** (the VLAN step restarts the network on the APs).

## Turn a wifi network off at night

Network > Wi-Fi networks > **More options** on it > *Cron jobs*, one line each
(they run as root on the APs, so only an admin can change them):

```
0 23 * * * uci set wireless.kids.disabled=1 && uci commit wireless && wifi reload
0 7 * * * uci set wireless.kids.disabled=0 && uci commit wireless && wifi reload
```

(`kids` is the network's **Name**: on the AP it's the name of its
`wireless` section for its first band. Its other bands are `kids_5ghz`,
`kids_6ghz` or `kids_2ghz`, shown under **More options**: on two bands, set
both in the same line, `uci set wireless.kids.disabled=1 && uci set
wireless.kids_5ghz.disabled=1 && ...`.) **Save**, **Apply changes**: the lines are installed on
every AP that has the network. `wifi reload` briefly restarts the AP's other
networks too. The APs need the right time: they get it by NTP from the internet.

`wifi down` and `wifi up` don't work for this: they take a radio (`radio0`),
not a network, and turn off every network on it.

## Move the APs to another management network

1. Network > VLANs: make sure the new VLAN exists, static (with its network and
   gateway) or dhcp, in a zone whose input and output are ACCEPT (SSH).
2. Network > Devices: give every AP an address on it.
3. Network > VLANs > **Control plane**: pick it (it asks first). **Save**.
4. **Apply changes**. HomeSDN must be able to reach the APs on the new VLAN.
5. Rebuild firmware before the next flash (it's built for the new control plane).

## Upgrade OpenWrt on the APs

1. Firmware: pick the new **version**; **Build** each device type (or let the
   flash build it).
2. **Flash...** one AP and check it comes back (Apply > *After flashing*), then the
   others, or **Flash all...**.
3. Each AP is set up again by itself once it's back.

Flashing wipes the AP: wifi is off on it for a few minutes.

## Plan the channels

1. Network > Channels > **Plan**: finds which APs cover the same area and picks
   channels and widths so neighbours don't share one.
2. **Save plan**, then **Apply changes** (the radios step).

## Give someone limited access

Settings > Users > **Add a user** with only the permissions they need, e.g.
`overview` and `history` to watch, `reboot` to restart APs, `wifi` to change wifi
passwords. See [How it works](how-it-works.md#logins-and-permissions).

## Log out a lost phone or a shared computer

Click your name at the top right: your **Profile** lists your sessions (each
browser or app logged in as you, where from, when last used). **End** the one
you don't want, or **Log out everywhere else**. An admin can end anyone's under
Settings > Users > Sessions, e.g. for someone who left (removing the user, or
setting a new password, ends theirs too).

## Change your password

Your **Profile** (click your name at the top right) > **Change password**. Your
other sessions are logged out; this one stays.

## Forgot the admin password

On the HomeSDN machine:

```sh
python3 server/auth.py list               # the users
python3 server/auth.py passwd NAME        # set a new password (asks for it)
```

Their open logins end. See [Command line](command-line.md).

## Uninstall

Stop HomeSDN (and remove its service, if you made one), then delete its folder.
`data/` holds your configuration, keys and history: back it up first if you may
want them again. The APs keep running with their last settings.
