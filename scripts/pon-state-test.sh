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
trap 'kill "$pid" 2>/dev/null || :; rm -f "$marker" "$status" /tmp/confd-pon-counters /tmp/confd-pon-sw /tmp/confd-pon-flows' EXIT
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
# The totals per GEM port, from the file as the driver writes it: 64 bits pass
# whole, and the tallies are not flows.
fl=/tmp/confd-pon-flows
flows() { [ "$(code -u admin:synthetic-password "$url/api/flows")" = 200 ]; cat /tmp/confd-pon-body; }
is_flows() {
    r=$(flows)
    got=$(printf '%s' "$r" | sed -n 's/^{"ok":true,"flows":\[\(.*\)\],"uptime":"[0-9]*"}$/<\1>/p')
    [ "$got" = "<$1>" ] || { echo "flows, $2: $r"; exit 1; }
}
want=401; check "$url/api/flows"
[ "$(flows)" = '{"ok":true}' ] || { echo "flows without the file: $(flows)"; exit 1; }
printf 'flow_ack_timeouts 0\nflow_saturated 1\nds 0 gem 4095 gem_frames 10 bytes 800 eth_rx 10 eth_fwd 10\nds 2 gem 1805 gem_frames 1 bytes 18446744073709551615 eth_rx 1 eth_fwd 1\nus 1 gem 1805 gem_frames 7 eth_frames 6 bytes 995009012\n' > "$fl"
is_flows '["ds","0","4095","800"],["ds","2","1805","18446744073709551615"],["us","1","1805","995009012"]' 'as the driver writes it'
# An image that never set up a service: a list, and an empty one.
printf 'flow_ack_timeouts 0\nflow_saturated 0\n' > "$fl"
is_flows '' 'no flow'
# Lines of another shape are left out, and what follows them is still read.
{
    printf 'ds 1 gem 1805 gem_frames 1 eth_rx 1\nds x gem 1805 bytes 1\nds 1 gem  bytes 1\nds 1 gem 18050 bytes 1\nds 1234 gem 1 bytes 1\n'
    printf 'ds 1 gem 5 bytes -7\nds 1 gem 5 bytes 7"],["x\nds 1 gem 5 bytes 184467440737095516150\nds 1 gem 5 bytes \nds\n\ndx 1 gem 5 bytes 1\n'
    printf 'us 1 gem 5 bytes\n9 bytes 3\nus 3 gem 9 new_field 4 bytes 12\n'
    head -c 9000 /dev/zero | tr '\0' 'a'
    printf '\nus 4 gem 9 bytes 13\nus 5 gem 9 bytes 14'
} > "$fl"
is_flows '["us","3","9","12"],["us","4","9","13"]' 'hostile and cut lines'
# Every flow the driver can have, each number at its longest, still fits.
n=18446744073709551615
{
    printf 'flow_ack_timeouts 4294967295\nflow_saturated 4294967295\n'
    i=0; while [ $i -lt 64 ]; do echo "ds $i gem 4095 gem_frames $n bytes $n eth_rx $n eth_fwd $n"; i=$((i+1)); done
    i=0; while [ $i -lt 64 ]; do echo "us $i gem 4095 gem_frames $n eth_frames $n bytes $n"; i=$((i+1)); done
} > "$fl"
r=$(flows)
[ "$(printf '%s' "$r" | grep -o "\"4095\",\"$n\"\]" | wc -l)" -eq 128 ] || { echo "flows, 128 at their longest: $r"; exit 1; }
# More than the buffer holds: whole lines only, and valid to its end.
cat "$fl" "$fl" > "$fl.2"; mv "$fl.2" "$fl"
case $(flows) in *'"4095","'$n'"]],"uptime":"'[0-9]*'"}') ;; *) echo "flows, too long a file is not cut at a line"; exit 1;; esac
rm -f "$fl"
want=200; check -u admin:synthetic-password -X POST -d 'name=login-pon-state.on&on=0' "$url/api/switch"
[ ! -f "$marker" ]
want=204; check "$url/api/pon-state"
want=401; check "$url/api/status"; check "$url/api/init"
rm -f /etc/config/confd.auth
want=403; check -u admin:admin -X POST -d 'name=login-pon-state.on&on=1' "$url/api/switch"
[ ! -f "$marker" ]
want=204; check "$url/api/pon-state"
echo 'ok: public PON status off/on/missing/malformed; auth, origin and host checks; services and vlan behind the status file; ponload error totals; flows whole/none/hostile/cut'
