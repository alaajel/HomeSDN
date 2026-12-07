# SPDX-License-Identifier: AGPL-3.0-only

# a marker of what this AP was flashed with, made when the image was built:
#   build  the image's id (version, device type, packages and this setup)
#   setup  the fingerprint of this script (SSH keys, control plane, setup code)
# The server reads it to show what each AP really runs. A wipe
# (sysupgrade -n) removes it with everything else.
printf 'build=%s\nsetup=%s\n' '@BUILD_ID@' '@SETUP_ID@' > /etc/ap-setup

uci commit
/etc/init.d/system reload
/etc/init.d/network reload
wifi reload
/etc/init.d/firewall reload
/etc/init.d/dropbear reload

