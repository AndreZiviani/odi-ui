#!/bin/sh
# Run inside an isolated toolchain container, loopback only.
set -eu
mkdir -p /etc/config /etc/confd
printf 'admin:synthetic-password\n' > /etc/config/confd.auth
cp web/login.html web/login.js web/style.css /etc/confd/
status=/tmp/confd-pon-status
marker=/etc/config/login-pon-state.on
rm -f "$marker" "$status"
qemu-mips-static build/confd-pon-test 18080 > /tmp/confd-pon-test.log 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || :; rm -f "$marker" "$status" /tmp/confd-pon-counters /tmp/confd-pon-sw' EXIT
url=http://127.0.0.1:18080
n=0
while ! curl -fsS --max-time 1 "$url/login" >/dev/null 2>&1; do
    n=$((n+1)); [ "$n" -lt 50 ] || exit 1; sleep 0.1
done
code() { curl --max-time 5 -sS -o /tmp/confd-pon-body -D /tmp/confd-pon-head -w '%{http_code}' "$@"; }
check() { [ "$(code "$@")" = "$want" ]; }
printf 'state 5 (O5)\nprivate synthetic\n' > "$status"
want=204; check "$url/api/pon-state"; [ ! -s /tmp/confd-pon-body ]
grep -qi '^Cache-Control: no-store' /tmp/confd-pon-head
want=401; check -X POST -d 'name=login-pon-state.on&on=1' "$url/api/switch"
want=401; check "$url/api/status"; check "$url/api/init"
want=403; check -H 'Host: foreign.example' "$url/api/pon-state"
check -H 'Sec-Fetch-Site: cross-site' "$url/api/pon-state"
check -H 'Origin: http://foreign.example' "$url/api/pon-state"
check -u admin:synthetic-password -H 'Origin: http://foreign.example' -X POST -d 'name=login-pon-state.on&on=1' "$url/api/switch"
want=200; check -u admin:synthetic-password -X POST -d 'name=login-pon-state.on&on=1' "$url/api/switch"
[ -f "$marker" ]
check "$url/api/pon-state"
[ "$(cat /tmp/confd-pon-body)" = '{"state":"registered"}' ]
grep -qi '^Cache-Control: no-store' /tmp/confd-pon-head
printf 'state 3 (O3)\nprivate synthetic\n' > "$status"
check "$url/api/pon-state"; [ "$(cat /tmp/confd-pon-body)" = '{"state":"not_registered"}' ]
printf 'state 5 (O3)\n' > "$status"
check "$url/api/pon-state"; [ "$(cat /tmp/confd-pon-body)" = '{"state":"unknown"}' ]
# With the odi-oss status file, cmd=services gets past the check and runs
# omcicli; this container has none, which the answer says.
want=200; check -u admin:synthetic-password "$url/api/omci?cmd=services"
grep -q '"error":"no omcicli in this image"' /tmp/confd-pon-body
check -u admin:synthetic-password "$url/api/omci?cmd=vlan&me=/etc/passwd"
grep -q '"error":"no omcicli in this image"' /tmp/confd-pon-body
want=200; rm -f "$status"
check "$url/api/pon-state"; [ "$(cat /tmp/confd-pon-body)" = '{"state":"unknown"}' ]
want=400; check -u admin:synthetic-password "$url/api/omci?cmd=services"
check -u admin:synthetic-password "$url/api/omci?cmd=vlan"
want=403; check -H 'Sec-Fetch-Site: cross-site' "$url/api/pon-state"
# The error totals of /api/ponload, from a counters file as the driver writes
# it. The switch device here is a plain file, so every ioctl on it fails: the
# port members have to be absent, never zero.
ct=/tmp/confd-pon-counters
load() { [ "$(code -u admin:synthetic-password "$url/api/ponload")" = 200 ]; cat /tmp/confd-pon-body; }
: > /tmp/confd-pon-sw
printf 'ctr_ds_superframe 7\nctr_fec_now ds 0\nctr ds_bip_err_blocks 12\nctr ds_bip_err_bits 99\nctr ds_fec_corrected_cw 18446744073709551615\nctr ds_fec_uncorrectable_cw 0\nctr ds_gem_idle 5\n' > "$ct"
r=$(load)
case $r in '{"ok":true,"ds_bip_err":"12","ds_fec_uncorr":"0","ds_fec_corr":"18446744073709551615","ds_superframe":"7","ds_gem_idle":"5","ds_fec":"0","uptime":"'[0-9]*'"}') ;; *) echo "ponload errors: $r"; exit 1;; esac
# A driver without the superframe line: the totals still come.
printf 'ctr ds_bip_err_blocks 3\n' > "$ct"
r=$(load)
case $r in '{"ok":true,"ds_bip_err":"3","uptime":"'[0-9]*'"}') ;; *) echo "ponload old driver: $r"; exit 1;; esac
# No counters at all: nothing, and no uptime either.
rm -f "$ct"
[ "$(load)" = '{"ok":true}' ]
rm -f /tmp/confd-pon-sw
want=200; check -u admin:synthetic-password -X POST -d 'name=login-pon-state.on&on=0' "$url/api/switch"
[ ! -f "$marker" ]
want=204; check "$url/api/pon-state"
want=401; check "$url/api/status"; check "$url/api/init"
rm -f /etc/config/confd.auth
want=403; check -u admin:admin -X POST -d 'name=login-pon-state.on&on=1' "$url/api/switch"
[ ! -f "$marker" ]
want=204; check "$url/api/pon-state"
echo 'ok: public PON status off/on/missing/malformed; auth, origin and host checks; services and vlan behind the status file; ponload error totals'
