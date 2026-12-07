# SPDX-License-Identifier: AGPL-3.0-only

# setup ssh
uci set dropbear.@dropbear[0].PasswordAuth='off'
uci set dropbear.@dropbear[0].Port='22'
uci set dropbear.@dropbear[0].RootPasswordAuth='off'


mkdir -p /etc/dropbear

# keys are filled in by generate-uci.sh from ssh-keys/*.pub
cat >> /etc/dropbear/authorized_keys << 'EOF'
@SSH_KEYS@
EOF

chmod 600 /etc/dropbear/authorized_keys
