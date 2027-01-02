#!/usr/bin/env bash
#
# Run the real daemon under qemu, on a host port, with fixture data behind it.
#
# The only other way to look at this page is to flash a stick and open a
# browser, which is a slow loop for a CSS bug. This serves the ACTUAL binary --
# same routing, same asset table, same auth -- with stubs for /etc/scripts/flash
# and /bin/diag that answer in the shapes the device does.
#
# The diag stub answers each command separately, which matters: an earlier
# version replied to every `pon get transceiver *` with one block, and the page
# then showed the temperature as the Rx power. That was the fixture being wrong,
# not the page, and it took a screenshot to notice.
#
#   scripts/preview.sh                     -> http://127.0.0.1:18080
#   PREVIEW_TRIAL=1 scripts/preview.sh     -> the same, mid trial boot
#   PREVIEW_DEV=1 scripts/preview.sh       -> with confirm-arp (192.168.1.2) and breadcrumbs.on set
#   PREVIEW_FILES=1 scripts/preview.sh     -> with admin:admin saved, so the backup is served, and the
#                                             files a backup carries beside the settings
#   PREVIEW_MIB=dir scripts/preview.sh     -> `omcicli mib get <class>` answers from dir/<class>.txt,
#                                             a class with no file as an empty table. Read-only capture
#                                             from a stick (omcid answers this safely):
#     for c in 262 268 266 281 130 47 45 11 329 134 84 171; do
#       ssh root@192.168.1.1 "omcicli mib get $c" > dir/$c.txt; done
#   scripts/shot.mjs                       -> screenshots + console errors
#   docker rm -f odi-ui-preview            -> stop it
set -e
IMAGE=$(scripts/toolchain-image.sh)
docker rm -f odi-ui-preview >/dev/null 2>&1 || true
# --cap-add SYSLOG so the Tools tab has a kernel log to show: klogctl is
# refused in a default container. It reads the host VM's buffer, which is not
# what a stick would say but is the right SHAPE -- priority prefixes and all.
MIB_MOUNT=()
if [ -n "${PREVIEW_MIB:-}" ]; then MIB_MOUNT=(-v "$(cd "$PREVIEW_MIB" && pwd)":/mib:ro); fi
docker run -d --name odi-ui-preview -p 18080:18080 --cap-add SYSLOG -e PREVIEW_TRIAL -e PREVIEW_DEV -e PREVIEW_FILES \
  "${MIB_MOUNT[@]}" -v "$PWD":/src -w /src "$IMAGE" bash -c '
    mkdir -p /etc/confd /etc/config /etc/scripts
    # The flasher of an odi-oss image: what offers the slot restore.
    : > /etc/scripts/fwu.sh
    cp schema/*.tsv web/*.html web/*.css web/*.js /etc/confd/
    # No credential file on purpose: this is the state a freshly flashed or
    # factory-reset stick is in. Sign in as admin / admin: the page is then
    # the password step alone, and saving one there opens the rest, as
    # scripts/shot.mjs does.
    cat > /etc/scripts/flash <<"FLASH"
#!/bin/sh
case "$1" in
all) cat <<XML
<Dir Name="MIB_TABLE">
  <Value Name="VLAN_MANU_TAG_VID" Value="110"/>
  <Value Name="VLAN_CFG_TYPE" Value="1"/>
  <Value Name="VLAN_MANU_MODE" Value="1"/>
  <Value Name="DEVICE_TYPE" Value="0"/>
  <Value Name="LAN_IP_ADDR" Value="192.168.0.3"/>
  <Value Name="GPON_SN" Value="4F44490012345678"/>
  <Value Name="PON_VENDOR_ID" Value="ODI0"/>
  <Value Name="ELAN_MAC_ADDR" Value="00e04c123456"/>
  <Value Name="HW_HWVER" Value="HW-2.1"/>
  <Value Name="GPON_PLOAM_PASSWD" Value="31323334353637383930"/>
  <Value Name="OMCI_CUSTOM_BDP" Value="258"/>
  <Value Name="OMCI_CUSTOM_RDP" Value="4"/>
  <Value Name="OMCI_CUSTOM_MCAST" Value="0"/>
  <Value Name="OMCI_CUSTOM_ME" Value="65792"/>
</Dir>
<Dir Name="SW_PORT_TBL"> <!--index=1-->
  <Value Name="PVID" Value="1"/>
</Dir>
XML
;;
set) echo "$2=$3" ;;
# Empty, as on an image that has the key: the page asks before it offers it.
get) case "$2" in VLAN_MANU_OUTER_VID|ODI_OWN_LINE) echo "$2=" ;; esac ;;
default) echo "Reset CS to default configuration success."; echo "Please reboot system." ;;
esac
FLASH
    chmod +x /etc/scripts/flash
    cat > /bin/diag <<"DIAG"
#!/bin/sh
# /api/l2 asks with arguments, not on stdin (see src/status.c), and answers
# from the odi-oss listing, which carries a multicast group as well.
if [ "$1" = "l2-table" ]; then cat /src/scripts/fixtures/l2-table-odi-oss.txt; exit 0; fi
while read -r l; do
  printf "RTK.0> %s\n" "$l"
  case "$l" in
   *"transceiver rx-power"*)    printf "  Rx Power          : -18.42 dBm\n" ;;
   *"transceiver tx-power"*)    printf "  Tx Power          : 2.15 dBm\n" ;;
   *"transceiver temperature"*) printf "  Temperature       : 45.50 C\n" ;;
   *"transceiver voltage"*)     printf "  Voltage           : 3.28 V\n" ;;
   *"transceiver bias-current"*) printf "  Bias Current      : 14.05 mA\n" ;;
   *onu-state*)  printf "  Operation State(O5)\n" ;;
   *alarm-status*) printf "  LOS Alarm         : clear\n  LOF Alarm         : clear\n  LCDA Alarm        : clear\n  SF Alarm          : clear\n  SD Alarm          : clear\n  TF Alarm          : clear\n  DACT Alarm        : clear\n" ;;
   # Unindented, as diag prints them, and moving with the clock so the
   # rates between two polls are not zero.
   *"counter port all"*) t=$(date +%s); d=$((t * 152000 % 1000000000)); u=$((t * 31000 % 1000000000))
     # Unicast frames too: the page tells from them that traffic passes both ways.
     p=$((t * 130 % 1000000000)); q=$((t * 70 % 1000000000))
     printf "Port: 0\nifInOctets                         : %d\nifOutOctets                        : %d\nifInUcastPkts                      : %d\nifOutUcastPkts                     : %d\ndot1dTpPortInDiscards              : 0\n" $u $d $q $p
     printf "Port: 2\nifInOctets                         : %d\nifOutOctets                        : %d\nifInUcastPkts                      : %d\nifOutUcastPkts                     : %d\ndot1dTpPortInDiscards              : 0\n" $d $u $p $q ;;
   *l2-table*) cat /src/scripts/fixtures/l2-table.txt ;;
   *) printf "  ok\n" ;;
  esac
done
DIAG
    chmod +x /bin/diag
    # The omcicli stub. ME 84 and 171 come from scripts/fixtures/omci/, which
    # is real device output; the rest are hand-built and the ATTRIBUTE NAMES in
    # them are assumptions, not captures. So a screenshot of the Services tab
    # proves the layout and the frame parsing, and proves nothing about whether
    # this firmware really calls the ME 7 version attribute "Version". Only
    # scripts/capture-omci.sh against a real stick settles that.
    cat > /bin/omcicli <<"OMCICLI"
#!/bin/sh
# PREVIEW_MIB: a captured MIB, one file per class, answers every mib get.
if [ -d /mib ] && [ "$1 $2" = "mib get" ]; then
  if [ -f "/mib/$3.txt" ]; then cat "/mib/$3.txt"; else printf "0 rows\n"; fi
  exit 0
fi
frame() { printf "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\n%s\nXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\n" "$1"; }
case "$1 $2 $3" in
"mib get 84")  cat /src/scripts/fixtures/omci/84-VlanTagFilterData.txt ;;
"mib get 171") cat /src/scripts/fixtures/omci/171-ExtVlanTagOperCfgData.txt ;;
"mib get 7")
  frame SWImage
  printf "=================================\nEntityId: 0x0000\nVersion: ODI-260910-6861b53\nIsCommitted: 1\nIsActive: 1\nIsValid: 1\n=================================\n"
  printf "=================================\nEntityId: 0x0001\nVersion: V1.0-220923\nIsCommitted: 0\nIsActive: 0\nIsValid: 1\n=================================\n" ;;
"mib get 131")
  frame OltG
  printf "=================================\nEntityId: 0x0000\nOltVendorId: 0x414c434c\nEquipmentId: 0x00\nVersion: 0x00\nTime: 0x00\n=================================\n" ;;
"mib get 262")
  # What odi-oss omcid answered on a live stick for an entity the ONU
  # creates itself, before that was fixed in omcid: nothing at all.
  printf "0 rows\n" ;;
"mib get 268")
  # The odi-oss omcid shape (src/omci/respond/show.c, cli_row), which the
  # Services card used to misread as no GEM ports at all.
  for e in 1 2 3; do
    printf "268 GemPortCtp %s\n    PortID                   %04x\n    TcAdapterPtr             8000\n    Direction                03\n" "$e" $((1025 + e))
  done
  printf "3 rows\n" ;;
"get tables ") printf "class id: 2 OntData\nclass id: 7 SWImage\nclass id: 84 VlanTagFilterData\nclass id: 171 ExtVlanTagOperCfgData\n" ;;
"dump conn ") printf "no connection\n" ;;
"services  ")
  # Made-up rules: two VLANs on one GEM port, one on its own, and multicast,
  # with the totals of those ports counting in /proc/odi_gpon/flows below.
  r() { printf "service %s state=live dir=%s kind=forward uni_mask=1 rule_gen=%s us_gem=%s ds_gem=%s tcont_me=%s outer_action=%s inner_action=%s wan_outer=%s wan_inner=%s pon_outer=%s pon_inner=%s vlan_me=? gem_ctp_me=?\n" "$@"; }
  r id=0 3 5 1027 1027 32769 pass push none none none 110
  r id=1 3 4 1028 1028 32769 pass pass "?" 200 "?" 200
  r id=2 3 4 1028 1028 32769 pass pass "?" 300 "?" 300
  r id=3 2 7 "?" 1026 "?" pass pass none 1900 none 1900
  printf "summary live=4 pending=0 dry_run=0 rebuild_pending=0 refused=0\n" ;;
"state  ") printf "onu state  : O5\n" ;;
"mib get 281") printf "281 McastGemIwTp 1\n    GemCtpPtr                0001\n1 rows\n" ;;
*) printf "" ;;
esac
exit 0
OMCICLI
    chmod +x /bin/omcicli
    # A ping stub. The container has no /bin/ping, and its networking is not
    # the one a stick has, so this answers in the shape busybox ping does.
    cat > /bin/ping <<"PING"
#!/bin/sh
while [ $# -gt 1 ]; do shift; done
echo "PING $1 ($1): 56 data bytes"
echo "64 bytes from $1: seq=0 ttl=64 time=0.412 ms"
echo "64 bytes from $1: seq=1 ttl=64 time=0.388 ms"
echo "64 bytes from $1: seq=2 ttl=64 time=0.401 ms"
echo
echo "--- $1 ping statistics ---"
echo "3 packets transmitted, 3 packets received, 0% packet loss"
echo "round-trip min/avg/max = 0.388/0.400/0.412 ms"
PING
    chmod +x /bin/ping
    # An nv stub, so the Firmware tab shows the partition state a stick has.
    # Without it sw_active is unknown and every guard keyed on it opens up --
    # which is how the Write button came to be offered for both partitions.
    cat > /bin/nv <<"NV"
#!/bin/sh
case "$1 $2" in
"getenv sw_active")  echo "sw_active=0" ;;
"getenv "|"getenv")  printf "sw_active=0\nsw_commit=0\nsw_tryactive=2\nsw_version0=ODI-260910-6861b53\nsw_version1=V1.0-220923\n" ;;
"fallback "|"fallback") printf "Fallback environment: 1\nsw_active=0\nsw_commit=0\nsw_tryactive=2\n\n" ;;
"setenv"*)           ;;
esac
exit 0
NV
    chmod +x /bin/nv
    # PREVIEW_TRIAL=1 previews a trial boot: running slot 0, committed slot 1.
    if [ -n "$PREVIEW_TRIAL" ]; then sed -i "s/sw_commit=0/sw_commit=1/g" /bin/nv; fi
    # PREVIEW_FILES=1: a saved password and made-up files for the backup.
    if [ -n "$PREVIEW_FILES" ]; then
      printf "admin:admin" > /etc/config/confd.auth
      mkdir -p /etc/config/dropbear.d
      { printf "\000\000\000\013ssh-ed25519\000\000\000\100"; head -c 64 /dev/urandom; } > /etc/config/dropbear.d/ed25519
      echo "ssh-ed25519 AAAAC3preview you@laptop" > /etc/config/dropbear.d/authorized_keys
      head -c 2048 /dev/urandom > /etc/config/europa.data
      echo "stick.home.arpa" > /etc/config/confd.hosts
      echo "NTP_SERVER=192.168.1.2" > /etc/config/odi.conf
      : > /etc/config/confd.setup
    fi
    # PREVIEW_DEV=1 previews the two development files on the Firmware tab.
    if [ -n "$PREVIEW_DEV" ]; then echo 192.168.1.2 > /etc/config/confirm-arp; : > /etc/config/breadcrumbs.on; fi
    # The slot probe reads /proc/mtd and the first 64 bytes of each kernel
    # partition, and a container has neither. qemu-user looks a path up under
    # its -L prefix first, so these stand in for them: slot 0 carries an
    # odi-oss kernel header, slot 1 the stock one (name and build time taken
    # from the V1.0-220923 base uImage).
    Q=/qroot
    mkdir -p $Q/proc $Q/dev $Q/etc
    # What the image is made of, as odi-oss writes it at a build.
    printf "image=ODI-260910-6861b53\nbuilt=2026-09-10T12:00Z\nkernel=6.18.71\nexporter=v1.13.1\nconfd=v1.28.0\n" > $Q/etc/odi-build
    printf "dev:    size   erasesize  name\n" > $Q/proc/mtd
    n=0
    for p in boot:00040000 env:00002000 env2:00002000 config:0003c000 k0:0014c000 r0:00274000 k1:0014c000 r1:00274000; do
      printf "mtd%s: %s 00001000 \"%s\"\n" $n ${p#*:} ${p%:*} >> $Q/proc/mtd
      # Made-up bytes for the whole flash download.
      head -c $((0x${p#*:})) /dev/urandom > $Q/dev/mtd${n}ro
      n=$((n + 1))
    done
    uimage() { # name, build time as 8 hex digits
      { printf "\047\005\031\126\000\000\000\000"; printf "$(printf %s "$2" | sed "s/../\\\\x&/g")"
        head -c 20 /dev/zero; printf "%s" "$1"; head -c $((32 - ${#1})) /dev/zero; }
    }
    # What the stick diagram reads besides diag: the ONU-ID from the odi-oss
    # GPON driver, the host link and the host lane mode, and a stick-sized
    # /proc/meminfo. /proc/stat is the container own.
    mkdir -p $Q/proc/odi_gpon $Q/sys/module/odi_switch/parameters /var/run
    printf "MemTotal:          27508 kB\nMemFree:            9120 kB\nMemAvailable:      14792 kB\n" > $Q/proc/meminfo
    printf "state 5 (O5)\nin_state_s 11520\no7_hold keep 0 held 0\nonu_id 13\nonu_state_ms O5 90000000\nonu_transitions O5 O6 1\nonu_transitions O6 O5 1\n" > $Q/proc/odi_gpon/status
    # One drop, 12 s long, that ended when this O5 began.
    printf "200000.00 1.00\n" > $Q/proc/uptime
    printf "drops 1 kept 1 pre_ms 60000 post_ms 120000\ndrop 1 at_ms 188468000 age_s 11532 to O6 cause los side line events 2 lost 0 more 0 done\n  +0.000 state O5 O6 cause los side line\n  +12.000 state O6 O5 cause popup side olt\n" > $Q/proc/odi_gpon/drops
    printf "ctr_samples 11\nctr_ds_superframe 305491896\nctr_fec_now ds 1\nctr ds_bip_err_blocks 4\nctr ds_fec_uncorrectable_cw 0\nctr ds_fec_corrected_cw 1284\nctr ds_gem_idle 4843967295\n" > $Q/proc/odi_gpon/counters
    # The totals per GEM port, moving once a second as the driver counts them.
    # A new file by rename: a read never sees half of one.
    f=$Q/proc/odi_gpon/flows
    while :; do
      t=$(date +%s)
      printf "flow_ack_timeouts 0\nflow_saturated 0\nds 1 gem 1027 gem_frames %d bytes %d eth_rx 1 eth_fwd 1\nds 2 gem 1028 gem_frames %d bytes %d eth_rx 1 eth_fwd 1\nds 3 gem 1026 gem_frames %d bytes %d eth_rx 1 eth_fwd 1\nus 1 gem 1027 gem_frames %d eth_frames 1 bytes %d\nus 2 gem 1028 gem_frames %d eth_frames 1 bytes %d\n" \
        $t $((t * 48213000)) $t $((t * 12800)) $t $((t * 981000)) $t $((t * 2310400)) $t 77001 > $f.new
      mv $f.new $f
      sleep 1
    done &
    # The counters behind the shared PON section. The file stands still, so
    # the section shows "measuring".
    echo 1 > $Q/sys/module/odi_switch/parameters/host_link
    printf "setting=2500basex\nrunning=2500basex\nphase=steady\n" > /var/run/host-serdes
    uimage "Linux Kernel Image 6.18" 6aa29bc0 > $Q/dev/mtd4
    uimage "Linux Kernel Image" 632d9a47 > $Q/dev/mtd6
    exec qemu-mips-static -L $Q build/confd 18080'
sleep 2
curl -s -o /dev/null -w "daemon: HTTP %{http_code}\n" -u admin:admin http://127.0.0.1:18080/
