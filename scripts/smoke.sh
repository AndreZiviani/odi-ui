#!/usr/bin/env bash
#
# Run the daemon and talk HTTP to it, without a stick.
#
# The binary is big-endian MIPS; qemu-user-static in the toolchain image
# executes it on the build host. That is enough to exercise the whole request
# path -- reading a request, authenticating it, parsing a form body, validating
# a value -- which is the part of this daemon where a mistake is SILENT on real
# hardware. The write path runs against a stand-in /etc/scripts/flash (below)
# that answers in the shapes the daemon parses, so a write is read back; what
# the real flash does with it is not tested here.
#
# Every case here is a bug this has actually had.
#
#   scripts/smoke.sh          (via make smoke; runs itself inside the container)

set -euo pipefail
cd "$(dirname "$0")/.."

BIN=build/confd
PORT=18080
# Deliberately NOT the built-in default: with both the same, every check below
# passes whether the fallback works, is broken, or is ignored.
AUTH='admin:s3cret'

if [ "${IN_CONTAINER:-0}" != 1 ]; then
	# --cap-add SYSLOG so /api/log can actually be tested. klogctl is refused
	# in a default container (no CAP_SYSLOG, and the Docker VM sets
	# dmesg_restrict=1), and without the capability that route answers "the
	# kernel would not hand over its log buffer" here while working fine on
	# a stick -- a check that always fails teaches nothing. The container
	# reads the host VM's ring buffer; the assertion is only that bytes came
	# back, and nothing is written to it. /dev/kmsg, read-only, for the same
	# reason: it is how confd reads the log on the odi-oss kernel, with times.
	IMAGE=$(scripts/toolchain-image.sh) || exit 1
	docker run --rm --cap-add SYSLOG --device /dev/kmsg:/dev/kmsg:r -v "$PWD":/src -w /src "$IMAGE" \
		env IN_CONTAINER=1 scripts/smoke.sh
	exit $?
fi

[ -x "$BIN" ] || { echo "no $BIN -- run 'make confd' first" >&2; exit 1; }

# The daemon reads absolute paths. We are root in the container, so give it the
# real ones rather than teaching it about a prefix it would only need for tests.
mkdir -p /etc/confd /etc/config
cp schema/keys.tsv schema/meta.tsv schema/consumers.tsv schema/features.tsv schema/settings.tsv /etc/confd/
cp web/*.html web/*.css web/*.js /etc/confd/
printf '%s' "$AUTH" > /etc/config/confd.auth
chmod 600 /etc/config/confd.auth

# A stand-in for /etc/scripts/flash, so the write path runs end to end rather
# than stopping at a missing binary. It answers in the two shapes the daemon
# parses: `flash all <store>` prints the config XML, `flash set K V` echoes
# "K=V" the way the real one echoes its own xmlconfig read-back. That is enough
# to exercise write_key's read-back comparison and to give /api/values
# something real to return.
mkdir -p /etc/scripts
cat > /etc/scripts/flash <<'FLASH'
#!/bin/sh
case "$1" in
all)
	# /etc/config/failstore names a store whose dump fails the way the odi-oss
	# script does without its file: one line on stderr and exit 1.
	# /etc/config/emptystore names one that prints nothing and exits 0.
	if [ "$(cat /etc/config/failstore 2>/dev/null)" = "$2" ]; then
		echo "flash: /var/config/lastgood_$2.xml is not there -- is the config partition mounted?" >&2
		exit 1
	fi
	[ "$(cat /etc/config/emptystore 2>/dev/null)" = "$2" ] && exit 0
	# /etc/config/padcs holds a row count: the cs store then starts with that
	# many table rows, the way a stick that ran a router firmware keeps its WAN
	# table, and the hs store carries GPON_SN, so a cut shows as a missing key.
	if [ -f /etc/config/padcs ]; then
		case "$2" in
		cs) awk -v n="$(cat /etc/config/padcs)" 'BEGIN { for (i = 0; i < n; i++)
			printf "<Dir Name=\"ATM_VC_TBL\"> <!--index=%d-->\n  <Value Name=\"pppUser\" Value=\"\"/>\n</Dir>\n", i }' ;;
		hs) echo '<Value Name="GPON_SN" Value="ODIX00000001"/>' ;;
		esac
	fi
	# /etc/config/xmlstore makes a store one <Config> element, as on a stick.
	if [ -f /etc/config/xmlstore ]; then
		printf '<Config Name="ROOT">\n<Value Name="GPON_SN" Value="ODIX00000001"/>\n</Config>\n'
		exit 0
	fi
	# /etc/config/identkeys adds identity and secret keys, for the values test.
	[ -f /etc/config/identkeys ] && cat <<'IDENT'
<Value Name="GPON_SN" Value="ODIXSECRET01"/>
<Value Name="MAC_KEY" Value="MACKEYSECRET"/>
<Value Name="HW_HWVER" Value="HWVERSECRET"/>
<Value Name="GPON_PLOAM_PASSWD" Value="PLOAMSECRET"/>
<Value Name="LOID_PASSWD" Value="LOIDSECRET"/>
<Value Name="USER_PASSWORD" Value="USERPWSECRET"/>
<Value Name="HW_SERIAL_NO" Value="HWSERIALSECRET"/>
<Value Name="OMCI_FIXED_ME" Value="FIXEDMESECRET"/>
<Dir Name="EPON_LLID_TBL"> <!--index=0-->
  <Value Name="macAddr" Value="LLIDMACSECRET"/>
</Dir>
IDENT
	cat <<'XML'
<Dir Name="MIB_TABLE">
  <Value Name="VLAN_MANU_TAG_VID" Value="110"/>
  <Value Name="VLAN_CFG_TYPE" Value="1"/>
  <Value Name="LAN_IP_ADDR" Value="192.168.1.1"/>
  <Value Name="PON_VENDOR_ID" Value="ODI0"/>
</Dir>
<Dir Name="SW_PORT_TBL"> <!--index=1-->
  <Value Name="PVID" Value="1"/>
</Dir>
<Dir Name="EPON_LLID_TBL">
</Dir>
		<Value Name="NTP_SERVER" Value="192.168.0.2"/>
XML
	;;
get)
	# The stored value of one key, as `flash get` prints it: from the same XML.
	# A key the store does not hold is GET fail. and exit 1, as on the stick.
	# A key in /etc/config/getfake ("K=V" lines) wins: a test stores one there.
	# /etc/config/getfail names a key whose get fails the way a flash that
	# could not run does: a line with an = of its own on stderr, exit 1.
	if [ "$(cat /etc/config/getfail 2>/dev/null)" = "$2" ]; then
		echo "flash: busy, lock=192.168.1.2" >&2
		exit 1
	fi
	grep "^$2=" /etc/config/getfake 2>/dev/null && exit 0
	v=$("$0" all cs | sed -n "s/.*Name=\"$2\" Value=\"\([^\"]*\)\".*/$2=\1/p" | head -n 1)
	[ -n "$v" ] || { echo "GET fail." >&2; exit 1; }
	echo "$v"
	;;
set)
	# /etc/config/setfail names a key whose write fails, as the real flash
	# fails a key its store does not have.
	if [ "$(cat /etc/config/setfail 2>/dev/null)" = "$2" ]; then
		echo "flash: no such key: $2" >&2
		exit 1
	fi
	echo "$2=$3"
	;;
default)
	# The real script rewrites /var/config/lastgood.xml from the built-in MIB
	# defaults and says this. Only the cs store is ever asked for -- the route
	# hardcodes it, and this refuses anything else so that stays testable.
	[ "$2" = cs ] || { echo "Restore to default configurationg fail."; exit 1; }
	echo "Reset CS to default configuration success."
	echo "Please reboot system."
	;;
esac
FLASH
chmod +x /etc/scripts/flash

# The daemon reads /sys/class/hwmon, which cannot be stubbed here, so its second
# argument moves that directory (src/main.c); a directory that does not exist is
# a stick without the sensor.
HWMON=/tmp/hwmon-stub
rm -rf "$HWMON"
qemu-mips-static "$BIN" "$PORT" "$HWMON" &
DAEMON=$!
trap 'kill $DAEMON 2>/dev/null || true' EXIT

for _ in $(seq 40); do
	curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$PORT/api/schema" && break
	sleep 0.25
done

pass=0
fail=0
check() {  # check <name> <expected> <actual>
	if [ "$2" = "$3" ]; then
		pass=$((pass + 1))
		printf '  ok    %s\n' "$1"
	else
		fail=$((fail + 1))
		printf '  FAIL  %s\n        expected %s, got %s\n' "$1" "$2" "$3"
	fi
}

code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
err() { case "$1" in *"$2"*) echo yes ;; *) echo "no: $1" ;; esac; }

# A stand-in for /bin/omcicli. The route builds its argv from the query string,
# so the stub ECHOES what it was given before printing a dump: that is what
# makes "the entity id reaches the command" a check that can fail, rather than
# an assumption. Real omcicli is not runnable here -- it talks to omci_app.
# A stand-in for /bin/diag. It reads commands on stdin the way the real one
# does, because that batching is the whole reason status is one fork rather
# than seven -- and until now nothing here exercised it at all: /api/status and
# /api/l2 were both untested, and a missing /bin/diag reads as "diag failed",
# which is indistinguishable from a stick with a broken one.
#
# The l2-table reply is the REAL capture in scripts/fixtures/, not something
# shaped to match the parser.
cat > /bin/diag <<'DIAG'
#!/bin/sh
# argv form first: the l2 route uses it because diag never returns when that
# command is fed on stdin. If this stub only handled stdin, the route could go
# back to stdin and the check would still pass.
case "$1" in
l2-table) cat /src/scripts/fixtures/l2-table.txt; exit 0 ;;
esac
while read -r l; do
	printf "RTK.0> %s\n" "$l"
	case "$l" in
	*"transceiver rx-power"*)    printf "  Rx Power          : -18.42 dBm\n" ;;
	*"transceiver tx-power"*)    printf "  Tx Power          : 2.15 dBm\n" ;;
	*"transceiver temperature"*) printf "  Temperature       : 45.50 C\n" ;;
	*"transceiver voltage"*)     printf "  Voltage           : 3.28 V\n" ;;
	*"transceiver bias-current"*) printf "  Bias Current      : 14.05 mA\n" ;;
	*onu-state*)                 printf "  Operation State(O5)\n" ;;
	*alarm-status*)              printf "  LOS Alarm         : clear\n" ;;
	*"counter port all"*)        printf "Port: 0\n  ifInOctets : 1\nPort: 2\n  ifInOctets : 2\n" ;;
	*l2-table*)                  cat /src/scripts/fixtures/l2-table.txt ;;
	*)                           printf "  ok\n" ;;
	esac
done
DIAG
chmod +x /bin/diag

# An nv stub. Without one sw_active is unknown, and the guard that refuses to
# write the RUNNING partition has nothing to compare against -- so the check
# below would pass whether that guard works or is absent.
cat > /bin/nv <<'NV'
#!/bin/sh
echo "$*" >> /tmp/nv.calls
# `nv commit`: odi-oss nv answers every outcome with "nv: commit <slot>: ...";
# /tmp/nv.vendor makes it the stock nv, which prints usage and knows no commit.
if [ "$1" = commit ]; then
	[ -f /tmp/nv.vendor ] && { echo "Usage: nv getenv [parameter_name]"; exit 1; }
	[ -f /tmp/nv.crash ] && { echo "boom"; exit 2; }
	[ -f /tmp/nv.refuse ] && { echo "nv: commit $2: that is not the slot this kernel was booted from (root= in /proc/cmdline), nothing written"; exit 1; }
	echo "nv: commit $2: committed in both copies, read back"
	exit 0
fi
# `nv fallback`, the other environment copy: /tmp/nv.fbcommit holds its
# sw_commit; without the file there is no valid second copy (exit 1, as the
# odi-oss nv says it), and /tmp/nv.vendor is the stock nv, which has no verb.
# /tmp/nv.fbunread is a copy the odi-oss nv could not read in full (exit 3),
# /tmp/nv.fbcrash an nv that fails with words it has for nothing else, and
# /tmp/nv.fbhang an nv that does not answer in time. /tmp/nv.fbline holds an
# exit status to give with the line for no valid second copy, which only
# exit 1 makes a known answer; /tmp/nv.fbkill is an nv killed by a signal
# after that line; /tmp/nv.fbbig a dump of about 5.5 KB with sw_commit last,
# which the buffer of confd holds, /tmp/nv.fbhuge one of about 9 KB, more
# than any odi-oss nv prints, which fills it before sw_commit, and
# /tmp/nv.fbjunk an exit 0 with words that are not the key.
# /tmp/nv.fbraw holds the exact answer of an exit 0, keyed or not, or of
# the exit status /tmp/nv.fbrawrc holds.
if [ "$1" = fallback ]; then
	[ -f /tmp/nv.vendor ] && { echo "Usage: nv getenv [parameter_name]"; exit 1; }
	[ -f /tmp/nv.fbunread ] && { echo "nv: fallback: a copy of the environment could not be read in full, so which one U-Boot uses is not known; run it again"; exit 3; }
	[ -f /tmp/nv.fbcrash ] && { echo "nv: fallback: something else went wrong"; exit 1; }
	[ -f /tmp/nv.fbline ] && { echo "nv: no valid second copy of the environment"; exit "$(cat /tmp/nv.fbline)"; }
	[ -f /tmp/nv.fbkill ] && { echo "nv: no valid second copy of the environment"; kill -9 $$; }
	[ -f /tmp/nv.fbhang ] && exec sleep 5
	[ -f /tmp/nv.fbraw ] && { cat /tmp/nv.fbraw; exit "$(cat /tmp/nv.fbrawrc 2>/dev/null || echo 0)"; }
	if [ -f /tmp/nv.fbbig ] || [ -f /tmp/nv.fbhuge ]; then
		[ -n "${2:-}" ] && exit 0
		echo "Fallback environment: 2"
		n=120
		[ -f /tmp/nv.fbhuge ] && n=200
		i=0
		while [ "$i" -lt "$n" ]; do echo "pad$i=0123456789012345678901234567890123456789"; i=$((i + 1)); done
		printf 'sw_commit=0\n\n'
		exit 0
	fi
	[ -f /tmp/nv.fbjunk ] && { echo "nv: something that is not a value"; exit 0; }
	[ -f /tmp/nv.fbcommit ] || { echo "nv: no valid second copy of the environment"; exit 1; }
	fb="sw_commit=$(cat /tmp/nv.fbcommit)"
	if [ -n "${2:-}" ]; then echo "$fb" | grep "^$2="; else printf 'Fallback environment: 2\n%s\n\n' "$fb"; fi
	exit 0
fi
# The running partition: 0, or what /tmp/nv.active holds; /tmp/nv.noactive
# leaves sw_active out of the environment altogether.
# /tmp/nv.tryactive holds a pending trial's slot (2, none, by default).
# /tmp/nv.commit holds sw_commit (0 by default).
# /tmp/nv.pad holds a count of pad lines of 45 bytes after sw_active, the
# first line: 120 put the other sw_* lines past 4 KB, 200 past the buffer of
# confd, which then holds sw_active alone.
act=0
[ -f /tmp/nv.active ] && act=$(cat /tmp/nv.active)
try=2
[ -f /tmp/nv.tryactive ] && try=$(cat /tmp/nv.tryactive)
com=0
[ -f /tmp/nv.commit ] && com=$(cat /tmp/nv.commit)
sw=""
[ -f /tmp/nv.noactive ] || sw="sw_active=$act\n"
dump() {
	printf "${sw}"
	if [ -f /tmp/nv.pad ]; then
		# Read once: a cat per line took about the 2 s confd gives nv.
		i=0
		n=$(cat /tmp/nv.pad)
		while [ "$i" -lt "$n" ]; do echo "pad$i=0123456789012345678901234567890123456789"; i=$((i + 1)); done
	fi
	printf "sw_commit=$com\nsw_tryactive=$try\nsw_version0=a\nsw_version1=b\n"
}
case "$1 $2" in
"getenv ") dump ;;
"getenv")  dump ;;
getenv\ *) dump | grep "^$2=" ;;
esac
# /tmp/nv.getfail: the value is printed, then nv fails anyway; for every
# getenv when the file holds 1, else only for the key it names.
if [ -f /tmp/nv.getfail ]; then
	k=$(cat /tmp/nv.getfail)
	[ "$k" = 1 ] || [ "$k" = "$2" ] && exit 1
fi
exit 0
NV
chmod +x /bin/nv

# The refresh the commit route runs afterwards. /tmp/slot-state.fail makes it
# exit non-zero.
cat > /etc/scripts/slot-state.sh <<'SLOTSTATE'
#!/bin/sh
echo refreshed >> /tmp/slot-state.calls
[ -f /tmp/slot-state.fail ] && exit 1
exit 0
SLOTSTATE
chmod +x /etc/scripts/slot-state.sh
# What the real one writes at boot, here for a committed image. With the
# script there, confd takes this for an odi-oss stick and turns a password
# file as typed into a hash only when this file says the image is committed.
mkdir -p /var/run
COMMITTED='running=1
sw_active=1
sw_tryactive=
primary_copy=1
primary_sw_commit=1
fallback_copy=2
fallback_sw_commit=1
next_boot=1
uncommitted=0
other_slot=0
other_slot_check=ok
other_slot_detail=
'
printf '%s' "$COMMITTED" > /var/run/odi-slot

cat > /bin/omcicli <<'OMCICLI'
#!/bin/sh
echo "ARGV: $*"
[ "$1 $2 $3" = "mib get 84" ] && cat /src/scripts/fixtures/omci/84-VlanTagFilterData.txt
# An older omcid prints provisioned secrets unmasked; a daemon that masks them
# would show ** here. The route must not depend on which one is installed.
case "$3" in 148|157|307|0148|65530|LoIdAuth|loidauth|AuthSecMethod|authsecmethod|LargeString|all) echo "Secret: 0x53454352455431 SECRET1" ;; esac
# `omcicli voip`: the masked view by default, the password only with --secrets.
if [ "$1" = voip ]; then
	if [ "$2" = "--secrets" ]; then
		echo "port 0x201 (voice CTP 0x1)"
		echo "  sip user 0x1: aor 15551235678, display name Example"
		echo "  sip user login 0x3: username voipuser, password SIPPASS9, realm example.net"
	else
		echo "port 0x201 (voice CTP 0x1)"
		echo "  sip user 0x1: aor MASKED, display name MASKED"
		echo "  sip user login 0x3: username MASKED, password set (8 bytes), realm example.net"
	fi
	echo "  sip agent 0x1"
	echo "    proxy sip:proxy.example.net"
	echo "  voice vlan 100 priority 5 (IP host 0x1)"
	echo "  line status config done (14)"
fi
exit 0
OMCICLI
chmod +x /bin/omcicli

echo "== auth"
check "no credential is refused"    401 "$(code "http://127.0.0.1:$PORT/api/schema")"
check "wrong credential is refused" 401 "$(code -u admin:wrong "http://127.0.0.1:$PORT/api/schema")"
check "right credential is served"  200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"

# HTTP/1.1, and revalidation of what changes only with the image: an ETag, a
# 304 with no body for a matching If-None-Match, the credential still asked
# for. What the device holds stays no-store.
U="http://127.0.0.1:$PORT"
H=$(curl -s -i -u "$AUTH" "$U/api/schema" | tr -d '\r')
check "http: answers HTTP/1.1" yes "$(err "$H" 'HTTP/1.1 200 OK')"
check "http: and still closes the connection" yes "$(err "$H" 'Connection: close')"
check "cache: schema may be kept if revalidated" yes "$(err "$H" 'Cache-Control: private, no-cache')"
tag=$(printf '%s\n' "$H" | sed -n 's/^ETag: //p')
check "cache: schema has a quoted tag" yes "$(printf '%s' "$tag" | grep -qE '^"[0-9a-f]{8}"$' && echo yes || echo "no: $tag")"
check "cache: the same tag on the next request" "$tag" \
	"$(curl -s -i -u "$AUTH" "$U/api/schema" | tr -d '\r' | sed -n 's/^ETag: //p')"
check "cache: the tag answers 304" 304 "$(code -u "$AUTH" -H "If-None-Match: $tag" "$U/api/schema")"
check "cache: and the 304 has no body" 0 \
	"$(curl -s -u "$AUTH" -H "If-None-Match: $tag" "$U/api/schema" | wc -c | tr -d ' ')"
check "cache: another tag gets the body" 200 "$(code -u "$AUTH" -H 'If-None-Match: "00000000"' "$U/api/schema")"
check "cache: a 304 still needs the credential" 401 "$(code -H "If-None-Match: $tag" "$U/api/schema")"
check "cache: meta has its own tag" no \
	"$([ "$(curl -s -i -u "$AUTH" "$U/api/meta" | tr -d '\r' | sed -n 's/^ETag: //p')" = "$tag" ] && echo yes || echo no)"
atag=$(curl -s -i -u "$AUTH" "$U/app.js" | tr -d '\r' | sed -n 's/^ETag: //p')
check "cache: an asset answers 304 to its tag" 304 "$(code -u "$AUTH" -H "If-None-Match: $atag" "$U/app.js")"
# Static files are streamed in chunks, so no buffer size limits them: an
# override of 200 KB (three chunks, the last one short) is served whole, with
# its length, a stable tag and a bodyless 304. Only STATIC_MAX (4 MiB) in
# src/http.c refuses a file, with a 500 and not a cut 200.
mkdir -p /etc/config/confd
big=/tmp/smoke-big.css
head -c 200000 /dev/urandom > "$big"
cp "$big" /etc/config/confd/style.css
check "static: a file over 64 KiB is served" 200 "$(code -u "$AUTH" "$U/style.css")"
curl -s -i -u "$AUTH" -o /tmp/smoke-big.resp "$U/style.css"
check "static: its Content-Length is the file size" 200000 \
	"$(tr -d '\r' < /tmp/smoke-big.resp | sed -n '1,/^$/s/^Content-Length: //p')"
curl -s -u "$AUTH" -o /tmp/smoke-big.out "$U/style.css"
check "static: the body is the file, byte for byte" yes \
	"$(cmp -s "$big" /tmp/smoke-big.out && echo yes || echo no)"
btag=$(tr -d '\r' < /tmp/smoke-big.resp | sed -n 's/^ETag: //p')
check "static: it has a quoted tag" yes "$(printf '%s' "$btag" | grep -qE '^"[0-9a-f]{8}"$' && echo yes || echo "no: $btag")"
check "static: the same tag on the next request" "$btag" \
	"$(curl -s -i -u "$AUTH" "$U/style.css" | tr -d '\r' | sed -n 's/^ETag: //p')"
check "static: the tag answers 304" 304 "$(code -u "$AUTH" -H "If-None-Match: $btag" "$U/style.css")"
check "static: and the 304 has no body" 0 \
	"$(curl -s -u "$AUTH" -H "If-None-Match: $btag" "$U/style.css" | wc -c | tr -d ' ')"
# The tag follows the bytes: the same length with one byte changed.
{ head -c 199999 "$big"; printf 'Z'; } > /etc/config/confd/style.css
check "static: another file of the same size has another tag" no \
	"$([ "$(curl -s -i -u "$AUTH" "$U/style.css" | tr -d '\r' | sed -n 's/^ETag: //p')" = "$btag" ] && echo yes || echo no)"
# The edges of the bound: 4,194,304 bytes are served, one more is refused.
head -c 4194304 /dev/zero | tr '\0' 'a' > /etc/config/confd/style.css
check "static: a file of exactly 4 MiB is served" 200 "$(code -u "$AUTH" "$U/style.css")"
check "  whole" 4194304 "$(curl -s -u "$AUTH" "$U/style.css" | wc -c | tr -d ' ')"
head -c 4194305 /dev/zero | tr '\0' 'a' > /etc/config/confd/style.css
check "static: a file of 4 MiB and one byte is a 500, not a cut 200" 500 "$(code -u "$AUTH" "$U/style.css")"
check "  and the answer says what is served" yes \
	"$(err "$(curl -s -u "$AUTH" "$U/style.css")" 'confd serves files of at most 4,194,304 bytes')"
rm -f /etc/config/confd/style.css "$big" /tmp/smoke-big.resp /tmp/smoke-big.out
check "  and the stylesheet is served again without it" 200 "$(code -u "$AUTH" "$U/style.css")"
# make assets runs in this image, whose python is a small one, and CI runs it
# on a tag only.
rm -rf /tmp/pack && cp -r web /tmp/pack
check "gzip: this image can pack the release assets" yes \
	"$(python3 scripts/bundle.py /tmp/pack >/tmp/pack.log 2>&1 && [ -s /tmp/pack/app.js.gz ] && echo yes || cat /tmp/pack.log)"
rm -rf /tmp/pack /tmp/pack.log

# The release assets hold some files compressed only (scripts/bundle.py), as
# NAME.gz. confd sends the stored bytes and compresses nothing itself.
head_of() { curl -s -D - -o /dev/null -u "$AUTH" "$@" | tr -d '\r'; }
header() { sed -n "s/^$1: //p"; }
plain_tag=$(head_of "$U/style.css" | header ETag)
printf 'body { color: red }\n' > /tmp/smoke.css
gzip -9nc /tmp/smoke.css > /tmp/smoke.css.gz
gzsize=$(wc -c < /tmp/smoke.css.gz | tr -d ' ')
mv /etc/confd/style.css /tmp/style.css.keep
cp /tmp/smoke.css.gz /etc/confd/style.css.gz
gz=$(head_of -H 'Accept-Encoding: gzip, deflate' "$U/style.css")
check "gzip: a file stored compressed is served" "HTTP/1.1 200 OK" "$(printf '%s\n' "$gz" | head -n 1)"
check "  says so" gzip "$(printf '%s\n' "$gz" | header Content-Encoding)"
check "  and what it varies on" Accept-Encoding "$(printf '%s\n' "$gz" | header Vary)"
check "  keeps its type" text/css "$(printf '%s\n' "$gz" | header Content-Type)"
check "  with the stored length" "$gzsize" "$(printf '%s\n' "$gz" | header Content-Length)"
check "  and the stored bytes" yes \
	"$(curl -s -u "$AUTH" -H 'Accept-Encoding: gzip' "$U/style.css" | cmp -s - /tmp/smoke.css.gz && echo yes || echo no)"
check "  which curl --compressed reads" "body { color: red }" "$(curl -s --compressed -u "$AUTH" "$U/style.css")"
gztag=$(printf '%s\n' "$gz" | header ETag)
check "gzip: its tag is not the tag of the plain file" no "$([ "$gztag" = "$plain_tag" ] && echo yes || echo no)"
check "gzip: the tag answers 304" 304 \
	"$(code -u "$AUTH" -H 'Accept-Encoding: gzip' -H "If-None-Match: $gztag" "$U/style.css")"
check "gzip: a client that names no encoding gets it" gzip "$(head_of "$U/style.css" | header Content-Encoding)"
check "gzip: one that takes no gzip is told so" 406 "$(code -u "$AUTH" -H 'Accept-Encoding: identity' "$U/style.css")"
check "  in words" yes "$(err "$(curl -s -u "$AUTH" -H 'Accept-Encoding: br' "$U/style.css")" 'curl --compressed')"
check "gzip: the sign-in page gets the stylesheet without a credential" 200 \
	"$(code -H 'Accept-Encoding: gzip' "$U/style.css")"
printf 'body { color: blue }\n' > /etc/config/confd/style.css
check "gzip: a plain override wins" "body { color: blue }" "$(curl -s -u "$AUTH" "$U/style.css")"
check "  sent as it is" "" "$(head_of -H 'Accept-Encoding: gzip' "$U/style.css" | header Content-Encoding)"
rm /etc/config/confd/style.css
printf 'body { color: green }\n' | gzip -9n > /etc/config/confd/style.css.gz
check "gzip: a compressed override wins too" "body { color: green }" "$(curl -s --compressed -u "$AUTH" "$U/style.css")"
rm /etc/config/confd/style.css.gz /etc/confd/style.css.gz /tmp/smoke.css /tmp/smoke.css.gz
mv /tmp/style.css.keep /etc/confd/style.css
check "cache: values stay no-store" yes "$(err "$(curl -s -i -u "$AUTH" "$U/api/values")" 'Cache-Control: no-store')"
check "cache: status stays no-store" yes "$(err "$(curl -s -i -u "$AUTH" "$U/api/status")" 'Cache-Control: no-store')"
# The start-up bundles: /api/static is every image file the single routes
# answer, under one tag; /api/init is what the device holds, no-store. Each
# member is the single route's answer byte for byte (the same emitter), so a
# text match is the check; the container's python has no json module.
SB=$(curl -s -u "$AUTH" "$U/api/static")
for k in schema meta consumers settings features baseline defaults; do
	check "static: $k is what /api/$k answers" yes "$(err "$SB" "\"$k\":$(curl -s -u "$AUTH" "$U/api/$k")")"
done
check "static: one object, schema first" yes "$(err "${SB%%:*}" '{"schema"')"
stag=$(curl -s -i -u "$AUTH" "$U/api/static" | tr -d '\r' | sed -n 's/^ETag: //p')
check "static: answers 304 to its tag" 304 "$(code -u "$AUTH" -H "If-None-Match: $stag" "$U/api/static")"
check "static: a 304 still needs the credential" 401 "$(code -H "If-None-Match: $stag" "$U/api/static")"
IB=$(curl -s -i -u "$AUTH" "$U/api/init" | tr -d '\r')
check "init: no-store" yes "$(err "$IB" 'Cache-Control: no-store')"
IJ=$(curl -s -u "$AUTH" "$U/api/init")
check "init: values is what /api/values answers" yes "$(err "$IJ" "{\"values\":$(curl -s -u "$AUTH" "$U/api/values"),\"firmware\":{\"running\":")"
# Up to the uptime, which may tick between the two requests.
HL=$(curl -s -u "$AUTH" "$U/api/hostlink")
check "init: hostlink is what /api/hostlink answers" yes "$(err "$IJ" ",\"hostlink\":${HL%%,\"uptime\"*},\"uptime\":")"
check "init: needs the credential" 401 "$(code "$U/api/init")"
check "the credential file is in force" false \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p')"

# Changing the credential from the UI. This is the way out of the built-in
# default, so it has to work on a stick that has no file at all -- the state
# every factory-reset stick is in.
echo "== setting the credential"
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "the default is reported while it is in force" true \
	"$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p')"
check "a password can be set with no file present" yes \
	"$(err "$(curl -s -u admin:admin -X POST -d 'user=op&password=hunter22' "http://127.0.0.1:$PORT/api/password")" '"ok":true')"
check "the name in use is told once a password is saved" op \
	"$(curl -s -u op:hunter22 "http://127.0.0.1:$PORT/api/firmware" | sed -n 's/.*"authuser":"\([^"]*\)".*/\1/p')"
check "the file was created 0600" 600 \
	"$(stat -c '%a' /etc/config/confd.auth 2>/dev/null)"
check "the new credential works" 200 \
	"$(code -u op:hunter22 "http://127.0.0.1:$PORT/api/schema")"
check "no temp file is left beside the credential" no \
	"$([ -e /etc/config/confd.auth.new ] && echo yes || echo no)"
# The same credential saved again is not written again: a button pressed
# twice costs the flash nothing. A rename would give the file a new inode.
before=$(stat -c '%i' /etc/config/confd.auth)
check "saving the same credential again answers ok" yes \
	"$(err "$(curl -s -u op:hunter22 -X POST -d 'current=hunter22&user=op&password=hunter22' "http://127.0.0.1:$PORT/api/password")" '"ok":true')"
# With a password of its own in force, a change names it again in current.
check "a change without the current password is refused" 403 \
	"$(code -u op:hunter22 -X POST -d 'user=op&password=hunter99' "http://127.0.0.1:$PORT/api/password")"
check "a change with a wrong current password is refused" 403 \
	"$(code -u op:hunter22 -X POST -d 'current=hunter21&user=op&password=hunter99' "http://127.0.0.1:$PORT/api/password")"
check "  and says why" yes \
	"$(err "$(curl -s -u op:hunter22 -X POST -d 'current=nope&user=op&password=hunter99' "http://127.0.0.1:$PORT/api/password")" 'the current password is wrong')"
check "  and the old password is still the one in force" 200 \
	"$(code -u op:hunter22 "http://127.0.0.1:$PORT/api/schema")"
check "and leaves the file as it was" "$before" "$(stat -c '%i' /etc/config/confd.auth)"
# Unless the file is not private: then the save writes it again, 0600.
chmod 644 /etc/config/confd.auth
curl -s -u op:hunter22 -X POST -d 'current=hunter22&user=op&password=hunter22' "http://127.0.0.1:$PORT/api/password" >/dev/null
check "the same credential in a file others can read is written again, 0600" 600 \
	"$(stat -c '%a' /etc/config/confd.auth)"
check "the default stops working once one is set" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "and the default is no longer reported" false \
	"$(curl -s -u op:hunter22 "http://127.0.0.1:$PORT/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p')"

# A credential that cannot be expressed in the file format is REFUSED, not
# quietly rewritten into one that can: a mangled credential is one nobody can
# log in with, on a device where finding that out means a site visit.
for bad in 'user=a:b&password=hunter22' 'user=&password=hunter22' \
           'user=op&password=abc' 'user=op&password=' 'user=op' 'password=x'; do
	check "refuses $bad" 400 \
		"$(code -u op:hunter22 -X POST -d "current=hunter22&$bad" "http://127.0.0.1:$PORT/api/password")"
done
check "a newline in the password is refused" 400 \
	"$(code -u op:hunter22 -X POST -d 'current=hunter22&user=op&password=one%0Atwo' "http://127.0.0.1:$PORT/api/password")"

# "Default" means that no credential was set: no file, or an empty one. A
# file somebody wrote is theirs, admin:admin included, and the page, the
# banner and every route that refuses the default ask the same check. With
# no file, saving admin:admin is a save like any other: the file is written
# (the same-credential skip compares with the file, and there is none) and
# the default is no longer reported.
rm -f /etc/config/confd.auth
check "with no file, admin:admin can be saved" yes \
	"$(err "$(curl -s -u admin:admin -X POST -d 'user=admin&password=admin' "http://127.0.0.1:$PORT/api/password")" '"ok":true')"
check "  and is written to the file as a hash, 0600" "admin:\$pbkdf2-sha256\$ 600" \
	"$(cut -c1-21 /etc/config/confd.auth) $(stat -c '%a' /etc/config/confd.auth)"
check "  and is not reported as the default" false \
	"$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p')"
check "  nor as saved on a safe-mode boot, which this is not" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/firmware")" '"authsaved":false')"
mv /etc/config/confd.auth.kept /etc/config/confd.auth

# The fallback. A stick flashed with an image that has never had a credential
# file written -- which is every stick after a factory reset, since
# /etc/config IS the partition that gets erased -- must still be reachable.
# It falls back to a WEAKER credential, never to none, so the refusals above
# must all still hold with no file present.
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "with no file, the default credential works" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "with no file, no credential is still refused" 401 \
	"$(code "http://127.0.0.1:$PORT/api/schema")"
check "with no file, a wrong credential is still refused" 401 \
	"$(code -u admin:wrong "http://127.0.0.1:$PORT/api/schema")"
check "with no file, the file's credential no longer works" 401 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
check "the page is told the default is in force" true \
	"$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p')"

# An empty file is how anyone clears a password, and treating it as "accept
# nothing" would lock the operator out of the device they were changing it on.
: > /etc/config/confd.auth
check "an empty file falls back rather than locking out" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"

# A file that is there but cannot be read is not an absent one: falling back
# would put admin:admin in force on a stick whose owner set a password. A
# directory in its place makes the read fail (EISDIR) the way an I/O error
# would; every login is refused until it reads again.
rm -f /etc/config/confd.auth && mkdir /etc/config/confd.auth
check "an unreadable credential file does not fall back to the default" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "and it refuses the real credential too, rather than guess" 401 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
rmdir /etc/config/confd.auth

# And a real credential must still WIN over the default once it exists,
# otherwise the fallback would be a permanent second key.
mv /etc/config/confd.auth.kept /etc/config/confd.auth
check "a real credential overrides the default" 200 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
check "and the default stops working once it does" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"

# The file holds a salted, slow hash of the password, not the password. A
# file that holds the password as typed keeps working, for good: it is what
# every stick updated from an earlier release has, and what DESIGN.md says to
# write by hand. It becomes the hashed form at the first sign-in that proves
# the password, and at no other time.
echo "== the credential file holds a hash"
A=/etc/config/confd.auth
B="http://127.0.0.1:$PORT"
typed() { printf '%s' "$1" > $A; chmod "${2:-600}" $A; }
# The exact line: user, the tag, the count, 32 hex of salt, 64 hex of hash,
# and no newline after it.
hashed() { grep -cxE "$1"':\$pbkdf2-sha256\$16000\$[0-9a-f]{32}\$[0-9a-f]{64}' $A | sed 's/^1$/yes/'; }
# PBKDF2-HMAC-SHA256 by another implementation, from nothing but hashlib
# sha256: the python of the toolchain image is a minimal one.
KDF='import hashlib, os, sys
def kdf(pw, salt, n):
    k = (pw if len(pw) <= 64 else hashlib.sha256(pw).digest()).ljust(64, b"\0")
    i0 = hashlib.sha256(bytes(c ^ 0x36 for c in k))
    o0 = hashlib.sha256(bytes(c ^ 0x5c for c in k))
    def mac(m):
        i, o = i0.copy(), o0.copy()
        i.update(m)
        o.update(i.digest())
        return o.digest()
    u = mac(salt + b"\0\0\0\1")
    t = int.from_bytes(u, "big")
    for _ in range(n - 1):
        u = mac(u)
        t ^= int.from_bytes(u, "big")
    return t.to_bytes(32, "big").hex()
'
# Whether the hash in the file is that of a password.
hash_of() { python3 -I -c "$KDF"'
user, rest = open(sys.argv[1]).read().split(":", 1)
_, tag, it, salt, want = rest.split("$")
print("yes" if tag == "pbkdf2-sha256" and kdf(sys.argv[2].encode(), bytes.fromhex(salt), int(it)) == want else "no")' $A "$1"; }
# A line as confd would write it, made here: user, password, count.
line_for() { python3 -I -c "$KDF"'
salt = os.urandom(16)
print(sys.argv[1] + ":$pbkdf2-sha256$" + sys.argv[3] + "$" + salt.hex() + "$" +
      kdf(sys.argv[2].encode(), salt, int(sys.argv[3])), end="")' "$@"; }
signin() { code -X POST -H "Origin: $B" --data "$1" "$B/api/login"; }
# The session cookie a sign-in with this form body gets.
session_of() { curl -s -D - -o /dev/null -X POST -H "Origin: $B" --data "$1" "$B/api/login" |
	sed -n 's/^Set-Cookie: odi_session=\([0-9a-f]\{32\}\);.*/\1/p'; }
# A Basic header from raw bytes, for what curl -u cannot say: printf format.
basic_raw() { printf 'Authorization: Basic %s' "$(printf "$1" | base64 | tr -d '\n')"; }
defaultauth() { curl -s "$@" "$B/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p'; }

typed "$AUTH" 644
check "a wrong password against a file as typed is refused" 401 "$(code -u admin:wrong "$B/api/schema")"
check "  on the sign-in form too" 401 "$(signin 'user=admin&password=wrong')"
check "  and neither made it a hash" "$AUTH" "$(cat $A)"
check "the password as typed signs in with Basic" 200 "$(code -u "$AUTH" "$B/api/schema")"
check "  and the file is the hashed form from then on" yes "$(hashed admin)"
check "  written 0600, whatever it was" 600 "$(stat -c '%a' $A)"
check "  with no temp file left beside it" no "$([ -e $A.new ] && echo yes || echo no)"
check "  and the hash is PBKDF2-HMAC-SHA256 of the password, made again in python" yes "$(hash_of "${AUTH#*:}")"
first=$(cat $A)
before=$(stat -c '%i' $A)
check "the same password still signs in" 200 "$(code -u "$AUTH" "$B/api/schema")"
check "  on the form as well" 200 "$(signin "user=${AUTH%%:*}&password=${AUTH#*:}")"
check "  a wrong one does not" 401 "$(code -u admin:wrong "$B/api/schema")"
check "  nor the default" 401 "$(code -u admin:admin "$B/api/schema")"
check "  nor the right password under another name" 401 "$(code -u "root:${AUTH#*:}" "$B/api/schema")"
check "  nor the text that is in the file" 401 "$(code -u "$first" "$B/api/schema")"
check "  and the right one still does, after the wrong ones" 200 "$(code -u "$AUTH" "$B/api/schema")"
check "a hashed file is not written again by a sign-in" "$before" "$(stat -c '%i' $A)"
check "a hashed file that is not the default is not reported as it" false "$(defaultauth -u "$AUTH")"

typed "$AUTH"
check "the password as typed signs in on the form" 200 "$(signin "user=${AUTH%%:*}&password=${AUTH#*:}")"
check "  and that made it a hash too" yes "$(hashed admin)"
check "  with a salt of its own" no "$([ "$first" = "$(cat $A)" ] && echo yes || echo no)"
check "  that Basic signs in against" 200 "$(code -u "$AUTH" "$B/api/schema")"

# A stick that cannot write the file (a full partition; here a directory
# where the temp file goes) keeps the file it has, and it keeps working.
typed "$AUTH"
mkdir $A.new
check "when the hash cannot be written the password as typed still signs in" 200 "$(code -u "$AUTH" "$B/api/schema")"
check "  again" 200 "$(code -u "$AUTH" "$B/api/schema")"
check "  and the file is as it was" "$AUTH" "$(cat $A)"
rmdir $A.new

# A file made somewhere else: another count, a newline after it, capitals in
# the hex. The count is in the line so that the default can be raised later.
{ line_for op hunter22 1000; echo; } > $A
check "a hashed line with another count signs in" 200 "$(code -u op:hunter22 "$B/api/schema")"
check "  and refuses a wrong password" 401 "$(code -u op:hunter23 "$B/api/schema")"
check "  and is left as it is" 1 "$(grep -c '^op:\$pbkdf2-sha256\$1000\$' $A)"
line_for op hunter22 160000 | awk -F'$' -v OFS='$' '{ $4 = toupper($4); $5 = toupper($5); printf "%s", $0 }' > $A
check "  (the line made here has them)" 1 "$(grep -cE '\$160000\$[0-9A-F]{32}\$[0-9A-F]{64}$' $A)"
check "the highest count a line may ask for, hex in capitals" 200 "$(code -u op:hunter22 "$B/api/schema")"

# Saving from the page stores the hash, and the same password saved again is
# still not written again, though every hash of it differs by its salt.
# From a session: a Basic header would prove the password first and make
# the hash before the save was looked at, and the save would have nothing
# left to do.
typed op:hunter22
tok=$(session_of 'user=op&password=hunter22')
typed op:hunter22
check "a session leaves a file as typed alone" op:hunter22 "$(curl -s -o /dev/null -H "Cookie: odi_session=$tok" "$B/api/schema"; cat $A)"
check "a save over a file as typed answers ok" yes \
	"$(err "$(curl -s -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST -d 'current=hunter22&user=op&password=hunter22' "$B/api/password")" '"ok":true')"
check "  and stores the hash" yes "$(hashed op)"
before=$(stat -c '%i' $A)
check "the same password saved again answers ok" yes \
	"$(err "$(curl -s -u op:hunter22 -X POST -d 'current=hunter22&user=op&password=hunter22' "$B/api/password")" '"ok":true')"
check "  and leaves the hashed file as it was" "$before" "$(stat -c '%i' $A)"
check "another password is written" yes \
	"$(err "$(curl -s -u op:hunter22 -X POST -d 'current=hunter22&user=op&password=hunter23' "$B/api/password")" '"ok":true')"
check "  as a hash of that one" yes "$(hash_of hunter23)"
check "  and is the one in force" 200 "$(code -u op:hunter23 "$B/api/schema")"
check "  the old one is not" 401 "$(code -u op:hunter22 "$B/api/schema")"

# The warning about the default password is about a stick with no file. A
# file that says admin:admin, as a hash or as typed, was written by
# somebody and is their credential. Asked from a session too, which says
# nothing about the password in the file.
typed "$AUTH"
tok=$(session_of "user=${AUTH%%:*}&password=${AUTH#*:}")
line_for admin admin 16000 > $A
check "a hashed admin:admin is not reported as the default, to a session" false "$(defaultauth -H "Cookie: odi_session=$tok")"
check "  nor to Basic" false "$(defaultauth -u admin:admin)"
typed admin:admin
check "admin:admin as typed is not reported as the default, to a session" false "$(defaultauth -H "Cookie: odi_session=$tok")"
check "  and the file is still as typed: asking proved nothing" admin:admin "$(cat $A)"
check "  it signs in" 200 "$(code -u admin:admin "$B/api/schema")"
check "  becomes a hash" yes "$(hashed admin)"
check "  and is not reported as the default then either" false "$(defaultauth -u admin:admin)"
# No file and an empty file are the default; a file that cannot be read is
# not, and is not a credential that was set either (the routes that want
# one refuse, see the secrets below).
rm -f $A
check "with no file the default is reported, to the session as well" "true true" \
	"$(defaultauth -H "Cookie: odi_session=$tok") $(defaultauth -u admin:admin)"
: > $A
check "with an empty file too" "true true" "$(defaultauth -H "Cookie: odi_session=$tok") $(defaultauth -u admin:admin)"
rm -f $A && mkdir $A
check "a file that cannot be read is not reported as the default" false "$(defaultauth -H "Cookie: odi_session=$tok")"
rmdir $A

# A line that starts like a hash and is not a whole one. Nobody signs in:
# not with the password it was made from, not with the default, and not with
# the text of the line, which whoever has read the file knows. A count that
# would take minutes is refused, not run.
good=$(line_for op hunter22 16000)
salt=$(printf '%s' "$good" | cut -d'$' -f4)
sum=$(printf '%s' "$good" | cut -d'$' -f5)
bad=0
while IFS= read -r l; do
	printf '%s' "$l" > $A
	for c in op:hunter22 admin:admin "$l"; do
		t=$(curl -s -o /dev/null -w '%{http_code} %{time_total}' -u "$c" "$B/api/schema")
		[ "${t%% *}" = 401 ] && awk -v t="${t#* }" 'BEGIN { exit !(t < 2.5) }' || { bad=$((bad + 1)); echo "        $t for $c against $l"; }
	done
	[ "$(signin 'user=op&password=hunter22')" = 401 ] || bad=$((bad + 1))
	[ "$(cat $A)" = "$l" ] || bad=$((bad + 1))
done <<LINES
op:\$pbkdf2-sha256\$
op:\$pbkdf2-sha256\$16000
op:\$pbkdf2-sha256\$16000\$$salt
op:\$pbkdf2-sha256\$16000\$$salt\$
op:\$pbkdf2-sha256\$0\$$salt\$$sum
op:\$pbkdf2-sha256\$\$$salt\$$sum
op:\$pbkdf2-sha256\$160001\$$salt\$$sum
op:\$pbkdf2-sha256\$9999999\$$salt\$$sum
op:\$pbkdf2-sha256\$4294983296\$$salt\$$sum
op:\$pbkdf2-sha256\$16e3\$$salt\$$sum
op:\$pbkdf2-sha256\$-16000\$$salt\$$sum
op:\$pbkdf2-sha256\$16000\$${salt%??}\$$sum
op:\$pbkdf2-sha256\$16000\$${salt}00\$$sum
op:\$pbkdf2-sha256\$16000\$${salt%?}g\$$sum
op:\$pbkdf2-sha256\$16000\$$salt\$${sum%??}
op:\$pbkdf2-sha256\$16000\$$salt\$${sum}00
op:\$pbkdf2-sha256\$16000\$$salt\$${sum%?}g
op:\$pbkdf2-sha256\$16000\$$salt\$$sum\$
op:\$pbkdf2-sha256\$16000\$$salt\$$sum extra
LINES
check "a damaged hashed line lets nobody in, at once, and is left alone" 0 "$bad"
printf '%s' "$good" > $A
check "the same line whole signs in" 200 "$(code -u op:hunter22 "$B/api/schema")"
# Another tag is a password as typed, as it always was: only the tag confd
# writes is read as a hash.
typed 'op:$6$notours'
check "a password that looks like some other hash is a password" 200 "$(code -u 'op:$6$notours' "$B/api/schema")"

# HMAC pads a short key with zeros, so PBKDF2 cannot tell a password from the
# same password with a NUL after it. Sent first, to a line nothing has been
# proven against yet, that spelling was the one remembered, and the password
# itself was refused from then on. Each case starts from a new line.
line_for op hunter22 16000 > $A
check "a password with a NUL after it is refused" 401 "$(code -H "$(basic_raw 'op:hunter22\000')" "$B/api/schema")"
check "  and the password itself signs in after it" 200 "$(code -u op:hunter22 "$B/api/schema")"
check "  and still does not with the NUL" 401 "$(code -H "$(basic_raw 'op:hunter22\000')" "$B/api/schema")"
line_for op hunter22 16000 > $A
check "  nor with two, or one inside, or a tab" 401401401 \
	"$(code -H "$(basic_raw 'op:hunter22\000\000')" "$B/api/schema")$(code -H "$(basic_raw 'op:hun\000ter22')" "$B/api/schema")$(code -H "$(basic_raw 'op:hunter22\t')" "$B/api/schema")"
check "  nor on the form with a control character" 401 "$(signin 'user=op&password=hunter22%01')"
check "  and the password itself signs in after those" 200 "$(code -u op:hunter22 "$B/api/schema")"
line_for admin admin 16000 > $A
check "admin:admin with a NUL is refused against its hash" 401 "$(code -H "$(basic_raw 'admin:admin\000')" "$B/api/schema")"
check "  and admin:admin signs in after it" 200 "$(code -u admin:admin "$B/api/schema")"
# A file as typed is compared byte for byte and has no such second spelling.
# One with a control character in it keeps signing in and is not hashed.
printf 'op:hun\tter22' > $A
check "a typed password with a tab in it still signs in" 200 "$(code -H "$(basic_raw 'op:hun\tter22')" "$B/api/schema")"
check "  and is left as typed" 'op:hun	ter22' "$(cat $A)"

# A firmware trial that is not committed yet: the other slot may hold a confd
# that reads the file as the password, so a sign-in leaves the file alone
# until the image is committed. An explicit save still stores the hash.
mkdir -p /var/run
typed op:hunter22
printf '%s\n' running=1 next_boot=0 uncommitted=1 other_slot=0 > /var/run/odi-slot
check "during a trial the password as typed signs in" 200 "$(code -u op:hunter22 "$B/api/schema")"
check "  on the form too" 200 "$(signin 'user=op&password=hunter22')"
check "  and the file stays as typed" op:hunter22 "$(cat $A)"
printf '%s\n' running=1 next_boot= uncommitted= other_slot=0 > /var/run/odi-slot
check "  also when the state of the trial is not known" op:hunter22 "$(code -u op:hunter22 "$B/api/schema" >/dev/null; cat $A)"
printf '%s\n' running=1 uncommitted=01 > /var/run/odi-slot
check "  or reads like nothing slot-state.sh writes" op:hunter22 "$(code -u op:hunter22 "$B/api/schema" >/dev/null; cat $A)"
printf '%s\n' running=1 next_boot=0 uncommitted=1 other_slot=0 > /var/run/odi-slot
check "  a save from the page stores the hash all the same" yes \
	"$(curl -s -u op:hunter22 -X POST -d 'current=hunter22&user=op&password=hunter22' "$B/api/password" >/dev/null; hashed op)"
# Committed is what the file has to say, whole and once. Anything less is
# not evidence, and the file stays as typed: the trial is in the U-Boot
# environment whether or not slot-state.sh has run yet at this boot.
typed op:hunter22
staytyped() { check "$1" op:hunter22 "$(code -u op:hunter22 "$B/api/schema" >/dev/null; cat $A)"; }
rm -f /var/run/odi-slot
staytyped "no state file on an image that has slot-state.sh: not yet"
: > /var/run/odi-slot
staytyped "  an empty one"
printf '%s\n' running=1 next_boot=1 other_slot=0 > /var/run/odi-slot
staytyped "  one without the line"
printf '%s\n' running=1 uncommitted=0 uncommitted=1 > /var/run/odi-slot
staytyped "  one that says both"
printf '%s\n' running=1 uncommitted=1 uncommitted=0 > /var/run/odi-slot
staytyped "  in either order"
printf '%s\n' running=1 uncommitted=0 uncommitted=0 > /var/run/odi-slot
staytyped "  or the same thing twice"
printf 'running=1\nuncommitted=0' > /var/run/odi-slot
staytyped "  one cut before the end of the line"
printf 'running=1\nuncommitted=0\n\000rest\n' > /var/run/odi-slot
staytyped "  one with a NUL in it"
{ printf 'uncommitted=0\n'; head -c 1100 /dev/zero | tr '\0' 'x'; echo; } > /var/run/odi-slot
staytyped "  one too long to be read whole"
printf '%s\n' running=1 xuncommitted=0 > /var/run/odi-slot
staytyped "  one where the line only ends like it"
printf '%s\n' running=1 next_boot=1 uncommitted=0 other_slot=0 > /var/run/odi-slot
check "once it says committed, the next sign-in makes the hash" yes "$(code -u op:hunter22 "$B/api/schema" >/dev/null; hashed op)"
# An image with neither the script nor the file has no trial to wait for.
typed op:hunter22
rm -f /var/run/odi-slot
mv /etc/scripts/slot-state.sh /etc/scripts/slot-state.sh.kept
check "with no slot-state.sh and no state file a sign-in makes the hash" yes "$(code -u op:hunter22 "$B/api/schema" >/dev/null; hashed op)"
typed op:hunter22
printf '%s\n' running=1 uncommitted=1 > /var/run/odi-slot
staytyped "  but a state file that says trial is believed without the script too"
mv /etc/scripts/slot-state.sh.kept /etc/scripts/slot-state.sh
printf '%s' "$COMMITTED" > /var/run/odi-slot

# What confd writes it must be able to read. A username typed into the file
# can be longer than the page allows, and with 136 characters the hashed line
# is the 255 bytes that are refused as too long: written, it let nobody in.
# With 135 it is the longest line there is; from 136 on the file stays as
# typed and keeps working.
u135=$(head -c 135 /dev/zero | tr '\0' u)
typed "$u135:hunter22"
check "a username of 135 characters as typed signs in" 200 "$(code -u "$u135:hunter22" "$B/api/schema")"
check "  its hashed line is 254 bytes, the longest that is read" "yes 254" "$(hashed "$u135") $(wc -c < $A | tr -d ' ')"
check "  and signs in" 200 "$(code -u "$u135:hunter22" "$B/api/schema")"
check "  also on the form" 200 "$(signin "user=$u135&password=hunter22")"
typed "u$u135:hunter22"
check "one of 136 signs in" 200 "$(code -u "u$u135:hunter22" "$B/api/schema")"
check "  and is left as typed, since its hash would not fit" "u$u135:hunter22" "$(cat $A)"
check "  with no temp file" no "$([ -e $A.new ] && echo yes || echo no)"
check "  and keeps signing in" 200 "$(code -u "u$u135:hunter22" "$B/api/schema")"

# A wrong password against a line nothing is known about holds the next
# check back; it does not refuse it. The right password straight after a
# wrong one signs in.
line_for op hunter22 16000 > $A
check "a wrong password against a new hashed line" 401 "$(code -u op:wrong "$B/api/schema")"
check "  does not keep the right one out" 200 "$(code -u op:hunter22 "$B/api/schema")"

# read_file fills its buffer without saying that the file was longer. A line
# cut at 255 bytes used to be the credential: its prefix signed in. Now a
# file that fills the buffer is refused whole.
long=$(python3 -I -c 'print("op:" + "x" * 300, end="")')
printf '%s' "$long" > $A
check "a line too long to read whole lets nobody in: not its first 255 bytes" 401 \
	"$(code -u "$(printf '%s' "$long" | cut -c1-255)" "$B/api/schema")"
check "  not the default" 401 "$(code -u admin:admin "$B/api/schema")"
check "  and it is left alone" "$long" "$(cat $A)"
printf '%s' "$long" | cut -c1-255 | tr -d '\n' > $A
check "  nor one of exactly 255 bytes, which cannot be told from a cut one" 401 \
	"$(code -u "$(cat $A)" "$B/api/schema")"
printf '%s' "$long" | cut -c1-254 | tr -d '\n' > $A
check "a line of 254 bytes is read whole and signs in" 200 "$(code -u "$(printf '%s' "$long" | cut -c1-254)" "$B/api/schema")"
check "  and becomes a hash of all of it" yes "$(hash_of "$(printf '%s' "$long" | cut -c4-254)")"
printf '%s' "$long" > $A
tok=$(typed op:hunter22; session_of 'user=op&password=hunter22'; printf '%s' "$long" > $A)
check "a save over a line too long is written" yes \
	"$(curl -s -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST -d 'current=hunter22&user=op&password=hunter22' "$B/api/password" >/dev/null; hashed op)"

# A shorter line after a longer one that began the same way.
typed op:hunter22extra
check "a longer password as typed" 200 "$(code -u op:hunter22extra "$B/api/schema")"
typed op:hunter22
check "  then a shorter one that it began with: that one signs in" 200 "$(code -u op:hunter22 "$B/api/schema")"
check "  and the longer no longer does" 401 "$(code -u op:hunter22extra "$B/api/schema")"

# The file written by hand while the hash of the old password is being made:
# the rename must not put that hash over the new line. A named pipe stands
# in for the file, so that each read of it can be given its own content:
# the read that the sign-in is checked against, then the one made just
# before the write, which finds another line. Had the write gone ahead, the
# rename would have replaced the pipe with a file. The pause lets the first
# read see its end before the second writer opens the pipe.
rm -f $A && mkfifo $A
( printf 'op:hunter22' > $A; sleep 1; printf 'op:changed1' > $A ) &
feeder=$!
check "a sign-in against the line as it was" 200 "$(code --max-time 10 -u op:hunter22 "$B/api/schema")"
check "  does not write its hash over a line changed meanwhile" pipe "$([ -p $A ] && echo pipe || echo "replaced: $(cat $A)")"
check "  and takes the hash it had staged away again" no "$([ -e $A.new ] && echo yes || echo no)"
# Unblock whichever side is still waiting on the pipe, then put a file back.
kill $feeder 2>/dev/null || true
[ -p $A ] && timeout 2 sh -c ": > $A" 2>/dev/null || true
rm -f $A
typed "$AUTH"
check "the server still answers after it" 200 "$(code --max-time 10 -u "$AUTH" "$B/api/schema")"

# What runs PBKDF2 and what does not, counted: build/confd-kdfcount is the
# same daemon with one addition, a byte appended to a file for each PBKDF2.
# In it the pause after a wrong password that cost one is 4 s at least.
echo "== where the slow hash runs"
KBIN=build/confd-kdfcount
KC=/tmp/confd-kdf-count
[ -x "$KBIN" ] || { echo "no $KBIN -- run 'make confd' first" >&2; exit 1; }
KPORT=$((PORT + 1))
K="http://127.0.0.1:$KPORT"
line_for op hunter22 16000 > $A
rm -f $KC
qemu-mips-static "$KBIN" "$KPORT" "$HWMON" &
KDAEMON=$!
trap 'kill $DAEMON $KDAEMON 2>/dev/null || true' EXIT
for _ in $(seq 40); do
	[ "$(code "$K/login")" = 200 ] && break
	sleep 0.25
done
kdfs() { if [ -f $KC ]; then wc -c < $KC | tr -d ' '; else echo 0; fi; }
# The routes that answer without a credential asked only whether a session
# was there, and went on to Basic, and so to PBKDF2, when there was none.
for _ in 1 2 3; do
	code -u op:hunter22 "$K/login" >/dev/null
	code -u op:wrong "$K/login" >/dev/null
	code -u op:wrong -X POST "$K/api/logout" >/dev/null
	code -u op:wrong "$K/login.js" >/dev/null
done
check "the sign-in page and sign-out never run it, whatever Basic header they get" 0 "$(kdfs)"
check "  and answer as before" "200 401" "$(code -u op:wrong "$K/login") $(code -u op:wrong -X POST "$K/api/logout")"
check "a NUL spelling is refused before it" "401 0" "$(code -H "$(basic_raw 'op:hunter22\000')" "$K/api/schema") $(kdfs)"
check "the first right password runs it once" "200 1" "$(code -u op:hunter22 "$K/api/schema") $(kdfs)"
for _ in 1 2 3 4 5; do code -u op:hunter22 "$K/api/schema" >/dev/null; done
check "five more requests with it run none" 1 "$(kdfs)"
check "nor the form" "200 1" "$(code -X POST -H "Origin: $K" --data 'user=op&password=hunter22' "$K/api/login") $(kdfs)"
check "nor a wrong password, once the right one is known" "401 1" "$(code -u op:wrong "$K/api/schema") $(kdfs)"
check "nor asking whether it is the default" "false 1" \
	"$(curl -s -u op:hunter22 "$K/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p') $(kdfs)"
check "nor the password asked again for the secrets" 1 \
	"$(code -u op:hunter22 -X POST --data 'password=hunter22' "$K/api/voip/secrets" >/dev/null; kdfs)"
# Another line: nothing is known about it. A wrong password costs one
# PBKDF2, and the next check that would cost one waits out a pause first (4 s
# from the end of the last in this build, of which the answer to the wrong
# password has used one). It is held back, not refused: the right password
# signs in when its turn comes.
timed() { curl -s -o /dev/null -w '%{http_code} %{time_total}' "$@"; }
waited() { awk -v t="${1#* }" -v min="$2" 'BEGIN { print (t >= min) ? "waited" : "did not wait: " t }'; }
line_for op hunter23 16000 > $A
check "against a new line a wrong password runs it once" "401 2" "$(code -u op:wrong "$K/api/schema") $(kdfs)"
r=$(timed -u op:wrong2 "$K/api/schema")
check "  a second one straight after runs it too" "401 3" "${r%% *} $(kdfs)"
check "    after the pause" waited "$(waited "$r" 2.5)"
r=$(timed -u op:hunter23 "$K/api/schema")
check "  the right one straight after signs in" "200 4" "${r%% *} $(kdfs)"
check "    after the pause as well" waited "$(waited "$r" 1.5)"
r=$(timed -u op:hunter23 "$K/api/schema")
check "  and from then on at once, with none" "200 4" "${r%% *} $(kdfs)"
check "    " "did not wait" "$(waited "$r" 1.0 | cut -c1-12)"
# A session outlives a change of the line. The page then asks whether the
# default is in force, and the answer is whether there is a file: nothing
# is tried against the new hash, also when it is one of admin:admin.
ktok=$(curl -s -D - -o /dev/null -X POST -H "Origin: $K" --data 'user=op&password=hunter23' "$K/api/login" |
	sed -n 's/^Set-Cookie: odi_session=\([0-9a-f]\{32\}\);.*/\1/p')
line_for admin admin 16000 > $A
check "a session asking whether a new line is the default runs none" "false 4" \
	"$(curl -s -H "Cookie: odi_session=$ktok" "$K/api/firmware" | sed -n 's/.*"defaultauth":\([a-z]*\).*/\1/p') $(kdfs)"
# A file as typed is compared as it is; the one PBKDF2 is the hash made of it.
typed op:hunter22
check "a wrong password against a file as typed runs none" "401 4" "$(code -u op:wrong "$K/api/schema") $(kdfs)"
check "the right one runs the one that makes the hash" "200 5 yes" "$(code -u op:hunter22 "$K/api/schema") $(kdfs) $(hashed op)"
check "  and the next request none" "200 5" "$(code -u op:hunter22 "$K/api/schema") $(kdfs)"
kill $KDAEMON 2>/dev/null || true
trap 'kill $DAEMON 2>/dev/null || true' EXIT
rm -f $KC
typed "$AUTH"

echo "== ssh keys"
rm -f /etc/config/dropbear.d/authorized_keys
check "no file lists no keys" '{"path":"/etc/config/dropbear.d/authorized_keys","keys":[]}' \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/sshkeys")"
check "a line that is not a key is refused" 400 \
	"$(code -u "$AUTH" -X POST --data-urlencode 'key=hello world' "http://127.0.0.1:$PORT/api/sshkeys")"
check "an empty key is refused" 400 \
	"$(code -u "$AUTH" -X POST -d 'key=' "http://127.0.0.1:$PORT/api/sshkeys")"
K1='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGxJq2sL3o5p8Qh1u7v9wXyZaBcDeFgHiJkLmNoPqRsT laptop'
K2='ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQADChEYHyYtNDtCSVBXXmVsc3qBiI+WnaSrsrnAx87V3OPq8fj/Bg0UGyIpMDc+RUxTWmFob3Z9hIuSmaCnrrW8w8rR2N/m7fT7AgkQFx4lLDM6QUhPVl1ka3J5gIeOlZyjqrG4v8bN1Nvi6fD3/gUMExohKC82PURLUllgZ251fIOKkZifpq20u8LJ0Nfe5ezz+gEIDxYdJCsyOUBHTlVcY2pxeH+GjZSboqmwt77FzNPa4ejv9v0ECxIZICcuNTxDSlFYX2ZtdHuCiZCXnqWss7rByM/W3eTr8vkABw4VHCMqMTg/Rk1UW2JpcHd+hYyTmqGor7a9xMvS2eDn7vX8 desk'
check "a key is added" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
check "and a second one" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "key=$K2" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
check "the file has both, one per line, mode 600" "2 600" \
	"$(wc -l < /etc/config/dropbear.d/authorized_keys | tr -d ' ') $(stat -c '%a' /etc/config/dropbear.d/authorized_keys)"
check "the list carries both with their line numbers" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/sshkeys")" '{"i":0,"line":"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGxJq2sL3o5p8Qh1u7v9wXyZaBcDeFgHiJkLmNoPqRsT laptop"},{"i":1,"line":"ssh-rsa')"
check "deleting the first leaves the second at line 0" yes \
	"$(curl -s -u "$AUTH" -X POST -d 'delete=0' "http://127.0.0.1:$PORT/api/sshkeys" >/dev/null; err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/sshkeys")" '"keys":[{"i":0,"line":"ssh-rsa')"
check "deleting a line that is not there is 404" 404 \
	"$(code -u "$AUTH" -X POST -d 'delete=7' "http://127.0.0.1:$PORT/api/sshkeys")"
check "delete with a non-number is refused, not read as line 0" 400 \
	"$(code -u "$AUTH" -X POST -d 'delete=abc' "http://127.0.0.1:$PORT/api/sshkeys")"
check "delete with trailing junk is refused too" 400 \
	"$(code -u "$AUTH" -X POST -d 'delete=0x' "http://127.0.0.1:$PORT/api/sshkeys")"
check "and the key is still there" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/sshkeys")" '"keys":[{"i":0,"line":"ssh-rsa')"
# Written by rename: a leftover temp file from an interrupted write is replaced,
# never followed, and nothing is left behind afterwards.
echo stale > /tmp/planted
ln -sf /tmp/planted /etc/config/dropbear.d/authorized_keys.new
check "a key is added past a stale temp file that is a link" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
check "the link target was not written" stale "$(cat /tmp/planted)"
check "no temp file is left beside the keys" no \
	"$([ -e /etc/config/dropbear.d/authorized_keys.new ] || [ -L /etc/config/dropbear.d/authorized_keys.new ] && echo yes || echo no)"
check "the key file holds both lines" 2 "$(wc -l < /etc/config/dropbear.d/authorized_keys | tr -d ' ')"
rm -f /tmp/planted
KF=/etc/config/dropbear.d/authorized_keys
# The file holds K2, then K1. A delete that names the line as it was listed
# removes it only while the file still reads so: a list from before another
# change (a second tab, an edit over ssh) names by number what is now another
# key.
check "a delete naming the text of another line is refused" 409 \
	"$(code -u "$AUTH" -X POST -d 'delete=0' --data-urlencode "line=$K1" "http://127.0.0.1:$PORT/api/sshkeys")"
check "and nothing was removed" 2 "$(wc -l < $KF | tr -d ' ')"
check "a delete naming the line as it reads removes it" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'delete=0' --data-urlencode "line=$K2" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
check "and the other key is what is left" "$K1" "$(cat $KF)"
# A file larger than the daemon's buffer, as one written by hand over ssh can
# be. The daemon kept what fit: the list was short, and a delete wrote the file
# back without the rest.
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo "${K2% desk} host$i"; done > $KF
big=$(wc -c < $KF | tr -d ' ')
check "a key file larger than the buffer is not listed cut" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/sshkeys")" 'larger than confd can hold')"
check "a delete from it is refused" 500 \
	"$(code -u "$AUTH" -X POST -d 'delete=0' "http://127.0.0.1:$PORT/api/sshkeys")"
check "and so is an add" 500 \
	"$(code -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")"
check "and the file is as it was ($big bytes)" "$big" "$(wc -c < $KF | tr -d ' ')"
# A file that cannot be read is not an empty one: an add replaced it with the
# one new key. A link to itself is a read error a root process still gets.
rm -f $KF
ln -s authorized_keys $KF
check "a key file that cannot be read is not listed as empty" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/sshkeys")" 'could not read authorized_keys')"
check "an add to it is refused" 500 \
	"$(code -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")"
check "and it was not replaced" yes "$([ -L $KF ] && echo yes || echo no)"
rm -f $KF
# The page cannot grow the file past what it reads back: 4094 bytes fit, and
# this file has no newline at its end, so the add writes two more than the key.
pad=$((4094 - 2 - ${#K1}))
printf '#%*s' $((pad - 1)) '' > $KF
check "a key that fills the file to the last byte that fits is added" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
check "and the file, now 4094 bytes, still lists" "4094 yes" \
	"$(wc -c < $KF | tr -d ' ') $(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/sshkeys")" '{"i":1,"line":"ssh-ed25519')"
printf '#%*s' "$pad" '' > $KF
check "one byte more and the add is refused as full" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")" 'authorized_keys is full')"
rm -f $KF
printf '%s\n' "$K1" > $KF
check "without a credential the keys are not readable" 401 \
	"$(code "http://127.0.0.1:$PORT/api/sshkeys")"
# A key is root over ssh: the factory credential, which everybody knows, adds
# none. Listing and removing stay open; neither gives anyone access.
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "adding a key is refused while the factory password is in force" 403 \
	"$(code -u admin:admin -X POST --data-urlencode "key=$K2" "http://127.0.0.1:$PORT/api/sshkeys")"
check "and the refusal says what to do" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data-urlencode "key=$K2" "http://127.0.0.1:$PORT/api/sshkeys")" 'Set a password under System, Access')"
check "the file is unchanged" 1 "$(wc -l < $KF | tr -d ' ')"
check "the keys are still listed with it" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/sshkeys")" '"keys":[{"i":0')"
check "and one can still be removed" yes \
	"$(err "$(curl -s -u admin:admin -X POST -d 'delete=0' --data-urlencode "line=$K1" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
# admin:admin in a file was set by somebody: the key is added.
printf 'admin:admin' > /etc/config/confd.auth
check "with admin:admin saved in the file a key is added" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data-urlencode "key=$K2" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
mv /etc/config/confd.auth.kept /etc/config/confd.auth
rm -f /etc/config/dropbear.d/authorized_keys

echo "== request framing"
# The bug: headers and body in separate segments made the body arrive empty,
# and handle_write answered {"results":[],"apply":"none"} with no error at all.
split_post=$(python3 - "$PORT" "$AUTH" <<'PY'
import base64, socket, sys, time
port, auth = int(sys.argv[1]), sys.argv[2]
body = b"VLAN_MANU_TAG_VID=100"
cred = base64.b64encode(auth.encode()).decode()
s = socket.create_connection(("127.0.0.1", port), timeout=10)
s.sendall(
    b"POST /api/config HTTP/1.0\r\n"
    b"Authorization: Basic " + cred.encode() + b"\r\n"
    b"Content-Type: application/x-www-form-urlencoded\r\n"
    b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n")
time.sleep(0.4)          # a second segment, exactly as a browser sends it
s.sendall(body)
out = b""
while True:
    d = s.recv(4096)
    if not d:
        break
    out += d
print(out.decode("utf-8", "replace").split("\r\n\r\n", 1)[-1])
PY
)
case "$split_post" in
*'"name":"VLAN_MANU_TAG_VID"'*) r=seen ;;
*) r="not seen: $split_post" ;;
esac
check "body in a second segment is read" seen "$r"

# The other half: a body too large used to be truncated mid-value and written.
big=$(python3 -c 'print("&".join("PON_VENDOR_ID=" + "x"*500 for _ in range(60)))')
check "an oversized body is refused, not trimmed" 413 \
	"$(code -u "$AUTH" -X POST --data "$big" "http://127.0.0.1:$PORT/api/config")"

# A Content-Length that is not a number used to be read as 0: the request was
# served as one with no body and the body was not read. Of two that disagree
# the first was believed. Sent raw, since curl will not send most of these.
# cl <method> <header line>...: the status, and the body of the answer. The
# body sent is VLAN_MANU_TAG_VID=100, 21 bytes, or $CLBODY.
cl() { python3 -I - "$PORT" "$AUTH" "$@" <<'PY'
import base64, os, socket, sys
port, auth, method, lines = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4:]
body = os.environ.get("CLBODY", "VLAN_MANU_TAG_VID=100").encode() if method == "POST" else b""
s = socket.create_connection(("127.0.0.1", port), timeout=10)
s.sendall((method + (" /api/config" if body else " /api/schema") + " HTTP/1.1\r\nHost: 127.0.0.1\r\n"
           "Authorization: Basic " + base64.b64encode(auth.encode()).decode() + "\r\n" +
           "".join(l + "\r\n" for l in lines) + "\r\n").encode() + body)
out = b""
try:
    while True:
        d = s.recv(4096)
        if not d:
            break
        out += d
except OSError:
    pass
head, _, rest = out.decode("utf-8", "replace").partition("\r\n\r\n")
print((head.split(" ") + ["none", "none"])[1], rest.replace("\n", " "))
PY
}
clcode() { r=$(cl "$@"); echo "${r%% *}"; }
for v in 'abc' '' '+21' '-21' '21abc' '21, 21' '21,21' '0x15' '2 1' '21;'; do
	check "Content-Length: [$v] is refused" 400 "$(clcode POST "Content-Length: $v")"
done
check "  and says what was wrong" yes "$(err "$(cl POST 'Content-Length: abc')" 'bad Content-Length')"
check "  on a GET too" 400 "$(clcode GET 'Content-Length: abc')"
check "  before the credential is looked at" 400 "$(AUTH=admin:wrong clcode POST 'Content-Length: abc')"
for h in 'Content-Length: 21' 'Content-Length:21' 'Content-Length:    21' 'Content-Length: 21  ' \
         "Content-Length:$(printf '\t')21$(printf '\t')" 'content-LENGTH: 21' 'Content-Length: 0021'; do
	check "[$h] is a length of 21" yes "$(err "$(cl POST "$h")" '200 {"results":[{"name":"VLAN_MANU_TAG_VID"')"
done
# A number too large is a well-formed request that is too big: 413, and the
# sum never wraps into a small one (2^32 + 21 would be 21).
for v in 99999999999999999999999 4294967317 33554433; do
	check "Content-Length: $v is too large, not bad" 413 "$(clcode POST "Content-Length: $v")"
done
check "  and its digits are still checked after the cut" 400 "$(clcode POST 'Content-Length: 99999999999999999999x')"
check "two Content-Length that disagree are refused" 400 "$(clcode POST 'Content-Length: 21' 'Content-Length: 20')"
check "  whichever comes first" 400 "$(clcode POST 'Content-Length: 0' 'Content-Length: 21')"
check "  with other headers between them" 400 "$(clcode POST 'Content-Length: 21' 'X-Other: 1' 'content-length: 5')"
check "  and when the second is not a number" 400 "$(clcode POST 'Content-Length: 21' 'Content-Length: x')"
check "  and when both are too large: they still disagree" 400 "$(clcode POST 'Content-Length: 99999999999' 'Content-Length: 88888888888')"
check "  or differ only past where the sum is cut" 400 "$(clcode POST 'Content-Length: 99999999991' 'Content-Length: 99999999992')"
check "  the same too large one twice is too large" 413 "$(clcode POST 'Content-Length: 99999999999' 'Content-Length: 99999999999')"
check "  21 and 0021 are the same length" yes \
	"$(err "$(cl POST 'Content-Length: 21' 'Content-Length: 0021')" '200 {"results":[{"name":"VLAN_MANU_TAG_VID"')"
check "  21 and 210 are not" 400 "$(clcode POST 'Content-Length: 21' 'Content-Length: 210')"
# A CR alone does not end a line: what follows it on the line was not read.
check "a bare CR after the digits is refused" 400 "$(clcode POST "$(printf 'Content-Length: 21\rX-Rest: 1')")"
check "  and one before them" 400 "$(clcode POST "$(printf 'Content-Length:\r21')")"
check "the same Content-Length twice is one length" yes \
	"$(err "$(cl POST 'Content-Length: 21' 'Content-Length: 21')" '200 {"results":[{"name":"VLAN_MANU_TAG_VID"')"
check "a header that only ends in the name is not it" yes \
	"$(err "$(cl POST 'X-Content-Length: abc' 'Content-Length: 21')" '200 {"results":[{"name":"VLAN_MANU_TAG_VID"')"
check "a GET with no Content-Length is served" 200 "$(clcode GET)"
# No chunk parser: a body in a Transfer-Encoding is refused, not taken for
# no body, and not handed to the route with its chunk sizes in it.
check "Transfer-Encoding: chunked is refused" 501 "$(clcode POST 'Transfer-Encoding: chunked')"
check "  and says to send a Content-Length" yes "$(err "$(cl POST 'Transfer-Encoding: chunked')" 'send the body with a Content-Length')"
check "  with a Content-Length beside it too" 501 "$(clcode POST 'Content-Length: 21' 'Transfer-Encoding: chunked')"
check "  whatever coding it names" 501 "$(clcode POST 'transfer-encoding: gzip')"
check "  as curl sends it" 501 \
	"$(code -u "$AUTH" -X POST -H 'Transfer-Encoding: chunked' --data 'VLAN_MANU_TAG_VID=100' "http://127.0.0.1:$PORT/api/config")"
check "  with an empty value" 501 "$(clcode POST 'Transfer-Encoding:' 'Content-Length: 21')"
check "  and an empty one does not hide a second" 501 "$(clcode POST 'Transfer-Encoding:' 'Content-Length: 21' 'Transfer-Encoding: chunked')"
check "  a header that only ends in the name is not it" 200 "$(clcode POST 'X-Transfer-Encoding: chunked' 'Content-Length: 21')"
# The body is the bytes Content-Length names. What arrived after them in the
# same segment used to be parsed with them, so a field past the declared
# length was applied, and with a length of 0 or none the whole body was.
r=$(CLBODY='VLAN_MANU_TAG_VID=100&PON_VENDOR_ID=EVIL' cl POST 'Content-Length: 21')
check "a field past the declared length is not applied" no "$(case "$r" in *PON_VENDOR_ID*) echo yes ;; *) echo no ;; esac)"
check "  the one inside it is" yes "$(err "$r" '200 {"results":[{"name":"VLAN_MANU_TAG_VID"')"
r=$(CLBODY='VLAN_MANU_TAG_VID=100&PON_VENDOR_ID=EVIL' cl POST 'Content-Length: 17')
check "  a length that ends inside a field cuts the field there" yes "$(err "$r" '"name":"VLAN_MANU_TAG_VID","ok":false')"
check "    and what was cut off is not in the error either" no "$(case "$r" in *PON_VENDOR_ID*) echo yes ;; *) echo no ;; esac)"
check "with a length of 0 nothing sent after the headers is applied" yes \
	"$(err "$(CLBODY='VLAN_MANU_TAG_VID=100' cl POST 'Content-Length: 0')" '200 {"results":[]')"
check "  nor with no length at all" yes \
	"$(err "$(CLBODY='VLAN_MANU_TAG_VID=100' cl POST)" '200 {"results":[]')"

echo "== sessions"
L="http://127.0.0.1:$PORT"
HTML='Accept: text/html,application/xhtml+xml'
challenged() { case "$1" in *WWW-Authenticate*) echo yes ;; *) echo no ;; esac; }
check "a browser opening the page without a session goes to /login" yes \
	"$(err "$(curl -s -D - -o /dev/null -H "$HTML" "$L/")" 'Location: /login')"
check "  and is not challenged, so no browser password dialog" no \
	"$(challenged "$(curl -s -D - -o /dev/null -H "$HTML" "$L/")")"
check "a fetch with no credential gets a bare 401" no \
	"$(challenged "$(curl -s -D - -o /dev/null "$L/api/schema")")"
check "a wrong Basic header is challenged" yes \
	"$(challenged "$(curl -s -D - -o /dev/null -u admin:wrong "$L/api/schema")")"
t=$(curl -s -o /dev/null -w '%{time_total}' "$L/api/schema")
check "a request with no credential is not delayed" yes "$(awk -v t="$t" 'BEGIN { print (t < 0.8) ? "yes" : "no" }')"
check "the sign-in page needs no credential" 200 "$(code "$L/login")"
check "  nor its script" 200 "$(code "$L/login.js")"
check "  nor the stylesheet" 200 "$(code "$L/style.css")"
check "  and keeps its query" 200 "$(code "$L/login?out=1")"
check "nothing else is served without one" 401 "$(code "$L/app.js")"
tok_of() { printf '%s' "$1" | sed -n 's/^Set-Cookie: odi_session=\([0-9a-f]\{32\}\);.*/\1/p'; }
li() { curl -s -D - -o /tmp/login.body -X POST -H "Origin: $L" --data "$1" "$L/api/login"; }
r=$(li 'user=admin&password=wrong')
check "a wrong password is 401" yes "$(err "$r" '401 Unauthorized')"
check "  and says so" yes "$(err "$(cat /tmp/login.body)" 'wrong username or password')"
check "  and sets no cookie" no "$(case "$r" in *Set-Cookie*) echo yes ;; *) echo no ;; esac)"
check "  and does not challenge" no "$(challenged "$r")"
t=$(curl -s -o /dev/null -w '%{time_total}' -X POST -H "Origin: $L" --data 'user=admin&password=wrong' "$L/api/login")
check "  and costs a second" yes "$(awk -v t="$t" 'BEGIN { print (t >= 0.9) ? "yes" : "no" }')"
check "a wrong username is refused too" 401 \
	"$(code -X POST -H "Origin: $L" --data "user=root&password=${AUTH#*:}" "$L/api/login")"
check "a foreign page cannot sign in" 403 \
	"$(code -X POST -H 'Origin: http://evil.example' --data "user=${AUTH%%:*}&password=${AUTH#*:}" "$L/api/login")"
check "  nor a null Origin" 403 \
	"$(code -X POST -H 'Origin: null' --data "user=${AUTH%%:*}&password=${AUTH#*:}" "$L/api/login")"
r=$(li "user=${AUTH%%:*}&password=${AUTH#*:}")
tok=$(tok_of "$r")
check "the right password gets a 32-hex session cookie" 32 "${#tok}"
check "  HttpOnly and SameSite=Strict" yes "$(err "$r" 'odi_session='"$tok"'; Path=/; HttpOnly; SameSite=Strict')"
C="Cookie: odi_session=$tok"
check "the session opens the API" 200 "$(code -H "$C" "$L/api/schema")"
check "  and the page" 200 "$(code -H "$C" -H "$HTML" "$L/")"
check "  among other cookies" 200 "$(code -H "Cookie: a=b; odi_session=$tok; c=d" "$L/api/schema")"
# A session outlives a credential file that stops reading: the routes that
# refuse the default must not take "not the default" for a password set.
mv /etc/config/confd.auth /etc/config/confd.auth.kept && mkdir /etc/config/confd.auth
check "with the credential unreadable a session gets no backup" 503 "$(code -H "$C" "$L/api/backup")"
check "  and adds no key" 503 \
	"$(code -H "$C" -X POST -H "Origin: $L" --data-urlencode "key=$K2" "$L/api/sshkeys")"
check "  and says why" yes \
	"$(err "$(curl -s -H "$C" -X POST -H "Origin: $L" --data-urlencode "key=$K2" "$L/api/sshkeys")" 'password file cannot be read')"
rmdir /etc/config/confd.auth && mv /etc/config/confd.auth.kept /etc/config/confd.auth
check "a signed-in browser is sent on from /login" yes \
	"$(err "$(curl -s -D - -o /dev/null -H "$C" "$L/login")" 'Location: /')"
last=${tok: -1}
if [ "$last" = 0 ]; then near=${tok%?}1; else near=${tok%?}0; fi
check "a token one digit off is refused" 401 "$(code -H "Cookie: odi_session=$near" "$L/api/schema")"
check "a token one digit too long is refused" 401 "$(code -H "Cookie: odi_session=${tok}0" "$L/api/schema")"
check "a session write still refuses a foreign Origin" 403 \
	"$(code -H "$C" -X POST -H 'Origin: http://evil.example' -d 'what=omci' "$L/api/apply")"
check "  and a null Origin" 403 "$(code -H "$C" -X POST -H 'Origin: null' -d 'what=omci' "$L/api/apply")"
# A Chromium form POST under Referrer-Policy: no-referrer sends Origin: null.
r=$(curl -s -D - -o /dev/null -H "$C" -X POST -H 'Origin: null' "$L/api/logout")
check "sign out from the page's form (Origin: null) goes to /login?out=1" yes "$(err "$r" 'Location: /login?out=1')"
check "  and clears the cookie" yes "$(err "$r" 'odi_session=; Path=/; Max-Age=0')"
check "  and the session is gone" 401 "$(code -H "$C" "$L/api/schema")"
check "sign out with no session still lands on /login" yes \
	"$(err "$(curl -s -D - -o /dev/null -X POST "$L/api/logout")" 'Location: /login?out=1')"
login_tok() { tok_of "$(li "user=${AUTH%%:*}&password=${AUTH#*:}")"; }
first=$(login_tok)
for i in 1 2 3 4 5 6 7 8; do newest=$(login_tok); done
check "a ninth session drops the least recently used" 401 "$(code -H "Cookie: odi_session=$first" "$L/api/schema")"
check "  and keeps the newest" 200 "$(code -H "Cookie: odi_session=$newest" "$L/api/schema")"
a=$(login_tok)
b=$(login_tok)
check "a password change from a session" 200 \
	"$(code -H "Cookie: odi_session=$a" -X POST -H "Origin: $L" --data "current=${AUTH#*:}&user=admin&password=n3wpass" "$L/api/password")"
check "  keeps that session" 200 "$(code -H "Cookie: odi_session=$a" "$L/api/schema")"
check "  and ends the others" 401 "$(code -H "Cookie: odi_session=$b" "$L/api/schema")"
check "  and Basic takes the new password" 200 "$(code -u admin:n3wpass "$L/api/schema")"
printf '%s' "$AUTH" > /etc/config/confd.auth

echo "== csrf"
check "cross-origin POST is refused" 403 \
	"$(code -u "$AUTH" -X POST -H 'Origin: http://evil.example' \
		--data 'action=reboot' "http://127.0.0.1:$PORT/api/firmware")"
check "same-origin POST is allowed" 200 \
	"$(code -u "$AUTH" -X POST -H "Origin: http://127.0.0.1:$PORT" \
		--data 'LAN_IP_ADDR=192.168.1.1' "http://127.0.0.1:$PORT/api/config")"
check "no Origin still works (curl, scripts)" 200 \
	"$(code -u "$AUTH" -X POST --data 'LAN_IP_ADDR=192.168.1.1' \
		"http://127.0.0.1:$PORT/api/config")"

echo "== host name and foreign pages"
U="http://127.0.0.1:$PORT"
hcode() { curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" -H "Host: $1" "$U/api/schema"; }
check "an IPv4 Host is answered" 200 "$(hcode 192.168.1.1)"
check "an IPv4 Host with a port is answered" 200 "$(hcode 192.168.1.1:8080)"
check "an IPv6 literal Host is answered" 200 "$(hcode '[fe80::1]')"
check "a single-label Host is answered" 200 "$(hcode odi)"
check "a .lan Host is answered" 200 "$(hcode stick.lan)"
check "a public name is refused (DNS rebinding)" 403 "$(hcode rebind.example.com)"
check "a public name with a port is refused" 403 "$(hcode rebind.example.com:80)"
check "a look-alike IP-prefixed name is refused" 403 "$(hcode 192.168.1.1.example.com)"
check "a fully qualified single label is refused" 403 "$(hcode stick.)"
check "a rebound name gets no credential prompt" 403 \
	"$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: rebind.example.com' "$U/api/schema")"
printf 'stick.example.org\n' > /etc/config/confd.hosts
check "a name listed in confd.hosts is answered" 200 "$(hcode Stick.Example.org)"
check "an unlisted name is still refused" 403 "$(hcode other.example.org)"
rm -f /etc/config/confd.hosts

# The host-name editor (/api/hosts). The list is read on every request, so a
# name added here is answered at once, with no restart, and refused again once
# removed.
H="$U/api/hosts"
hpost() { curl -s -u "$AUTH" -X POST "$@" "$H"; }
check "no file lists no names" '{"path":"/etc/config/confd.hosts","max":16,"hosts":[]}' \
	"$(curl -s -u "$AUTH" "$H")"
check "without a credential the list is not readable" 401 "$(code "$H")"
check "a name is added" yes "$(err "$(hpost --data-urlencode 'name=Stick.Example.NET')" '"ok":true,"name":"stick.example.net"')"
check "it is stored in lower case" "stick.example.net" "$(cat /etc/config/confd.hosts)"
check "the file is mode 644" 644 "$(stat -c %a /etc/config/confd.hosts)"
check "no temp file is left behind" no "$([ -e /etc/config/confd.hosts.new ] && echo yes || echo no)"
check "the new name is answered at once, no restart" 200 "$(hcode stick.example.net)"
check "also with a port and in upper case" 200 "$(hcode STICK.example.net:8080)"
check "the list shows it" yes "$(err "$(curl -s -u "$AUTH" "$H")" '"hosts":[{"i":0,"name":"stick.example.net"}]')"
check "a duplicate is refused" 400 "$(code -u "$AUTH" -X POST --data-urlencode 'name=STICK.example.net' "$H")"
check "a wildcard is refused and the refusal says why" yes \
	"$(err "$(hpost --data-urlencode 'name=*.example.net')" 'no wildcards')"
check "an IP literal is refused" 400 "$(code -u "$AUTH" -X POST --data-urlencode 'name=192.168.1.5' "$H")"
check "a name with a port is refused" 400 "$(code -u "$AUTH" -X POST --data-urlencode 'name=a.example.net:81' "$H")"
check "a refused name changed nothing" "stick.example.net" "$(cat /etc/config/confd.hosts)"
check "a request with no name is refused" 400 "$(code -u "$AUTH" -X POST -d 'x=1' "$H")"
check "a cross-site POST is refused" 403 \
	"$(code -u "$AUTH" -X POST -H 'Origin: http://evil.example.net' --data-urlencode 'name=evil.example.net' "$H")"
check "and added nothing" "stick.example.net" "$(cat /etc/config/confd.hosts)"
# A hand-written file: comments, blank lines, CRLF and upper case are kept
# readable, and a comment keeps its entry number.
printf '# my names\r\n\r\nOLD.Example.com\r\nsecond.example.com\n' > /etc/config/confd.hosts
check "a comment counts, so the names are entries 1 and 2" yes \
	"$(err "$(curl -s -u "$AUTH" "$H")" '"hosts":[{"i":1,"name":"OLD.Example.com"},{"i":2,"name":"second.example.com"}]')"
check "an entry that changed since the list was read is not removed (409)" 409 \
	"$(code -u "$AUTH" -X POST -d 'delete=1' --data-urlencode 'name=other.example.com' "$H")"
check "delete takes a number only" 400 "$(code -u "$AUTH" -X POST -d 'delete=abc' "$H")"
check "no such entry is a 404" 404 "$(code -u "$AUTH" -X POST -d 'delete=9' "$H")"
check "an entry is removed" yes "$(err "$(hpost -d 'delete=1' --data-urlencode 'name=OLD.Example.com')" '"ok":true')"
check "the comment and the other name are kept" "# my names
second.example.com" "$(cat /etc/config/confd.hosts)"
check "a removed name is refused again, no restart" 403 "$(hcode old.example.com)"
check "the other one is still answered" 200 "$(hcode second.example.com)"
check "removing the last name leaves no names" yes \
	"$(err "$(hpost -d 'delete=1')" '"ok":true')"
check "and the stick answers its address as before" 200 "$(hcode 127.0.0.1)"
# The factory password adds nothing (a name widens who can address the stick),
# and removing stays open.
printf 'one.example.com\n' > /etc/config/confd.hosts
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "adding is refused while the factory password is in force" 403 \
	"$(code -u admin:admin -X POST --data-urlencode 'name=two.example.com' "$H")"
check "listing still works" yes "$(err "$(curl -s -u admin:admin "$H")" '"name":"one.example.com"')"
check "removing still works" yes "$(err "$(curl -s -u admin:admin -X POST -d 'delete=0' "$H")" '"ok":true')"
mv /etc/config/confd.auth.kept /etc/config/confd.auth
# Capacity: 16 names, and the file is read into 1 KB.
rm -f /etc/config/confd.hosts
check "a file that went missing lists no names, not the last list read" '"hosts":[]' \
	"$(curl -s -u "$AUTH" "$H" | grep -o '"hosts":\[\]')"
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do
	hpost --data-urlencode "name=h$i.example.com" > /dev/null
done
check "sixteen names are held" 16 "$(wc -l < /etc/config/confd.hosts | tr -d ' ')"
check "the seventeenth is refused" yes "$(err "$(hpost --data-urlencode 'name=h17.example.com')" 'the list is full')"
check "the last is still answered" 200 "$(hcode h16.example.com)"
rm -f /etc/config/confd.hosts
# Names of 115 characters: eight fit under 1000 bytes, a ninth does not.
long60=$(printf 'b%.0s' $(seq 1 60))
long40=$(printf 'c%.0s' $(seq 1 40))
for i in 1 2 3 4 5 6 7 8; do
	hpost --data-urlencode "name=$long60.$long40.$i.example.com" > /dev/null
done
check "eight long names are held" 8 "$(wc -l < /etc/config/confd.hosts | tr -d ' ')"
check "the size limit stops a list before the buffer does" yes \
	"$(err "$(hpost --data-urlencode "name=$long60.$long40.9.example.com")" 'the list is full')"
check "the file stays small enough to be read whole" yes "$([ "$(wc -c < /etc/config/confd.hosts)" -le 1000 ] && echo yes || echo no)"
check "its last name is answered" 200 "$(hcode "$long60.$long40.8.example.com")"
rm -f /etc/config/confd.hosts
check "a fetch from another site is refused" 403 \
	"$(code -u "$AUTH" -H 'Sec-Fetch-Site: cross-site' -H 'Sec-Fetch-Mode: no-cors' \
		-H 'Sec-Fetch-Dest: image' "$U/api/diag")"
check "a fetch from a sibling port is refused" 403 \
	"$(code -u "$AUTH" -H 'Sec-Fetch-Site: same-site' -H 'Sec-Fetch-Mode: cors' "$U/api/values")"
check "a followed link (top-level navigation) is allowed" 200 \
	"$(code -u "$AUTH" -H 'Sec-Fetch-Site: cross-site' -H 'Sec-Fetch-Mode: navigate' \
		-H 'Sec-Fetch-Dest: document' "$U/")"
check "a followed link to an API route is refused" 403 \
	"$(code -u "$AUTH" -H 'Sec-Fetch-Site: cross-site' -H 'Sec-Fetch-Mode: navigate' \
		-H 'Sec-Fetch-Dest: document' "$U/api/diag")"
# The address redirect (web/netaddr.js): the page on the old address looks for
# the new one with a cross-site no-cors fetch and no credential, then navigates
# there. The probe must get an HTTP answer that says nothing, at once (not the
# one-second delay of a failed sign-in, which would stall the single thread
# every two seconds); the navigation must land on the ordinary sign-in.
probe=$(curl -s -o /tmp/probe.body -w '%{http_code} %{time_total}' -H 'Sec-Fetch-Site: cross-site' \
	-H 'Sec-Fetch-Mode: no-cors' -H 'Sec-Fetch-Dest: empty' "$U/?probe=1700000000000")
check "the redirect probe, with no credential, gets a 403" 403 "${probe%% *}"
check "and it says nothing about the stick" "cross-site request refused" "$(tr -d '\n' < /tmp/probe.body)"
check "and it is not delayed like a failed sign-in" yes \
	"$(awk -v t="${probe#* }" 'BEGIN { print (t < 0.8) ? "yes" : "no" }')"
nav=$(curl -s -D - -o /dev/null -H 'Sec-Fetch-Site: cross-site' -H 'Sec-Fetch-Mode: navigate' \
	-H 'Sec-Fetch-Dest: document' -H 'Accept: text/html' "$U/")
check "the redirect navigation, with no credential, lands on the sign-in page" yes \
	"$(err "$nav" 'Location: /login')"
check "the page after the redirect is the same sign-in: 303, not a token path" 303 \
	"$(code -H 'Sec-Fetch-Site: cross-site' -H 'Sec-Fetch-Mode: navigate' -H 'Sec-Fetch-Dest: document' \
		-H 'Accept: text/html' "$U/?t=abcdef")"
check "a followed link to /api/netaddr is refused" 403 \
	"$(code -u "$AUTH" -H 'Sec-Fetch-Site: cross-site' -H 'Sec-Fetch-Mode: navigate' \
		-H 'Sec-Fetch-Dest: document' "$U/api/netaddr")"
check "the redirect probe never reaches the page or the API" 403 \
	"$(code -u "$AUTH" -H 'Sec-Fetch-Site: cross-site' -H 'Sec-Fetch-Mode: no-cors' -H 'Sec-Fetch-Dest: empty' "$U/api/netaddr")"
long=$(python3 -c 'print("a"*130)')
check "a Host filling the buffer is refused, not judged by its prefix" 403 "$(hcode "$long.example.com")"
check "a long label whose cut prefix has no dot is refused" 403 "$(hcode "$long")"
check "a prefix cut at .lan is refused" 403 "$(hcode "$(python3 -c 'print("a"*123)').lan.evil.example")"
check "a same-origin fetch is allowed" 200 \
	"$(code -u "$AUTH" -H 'Sec-Fetch-Site: same-origin' -H 'Sec-Fetch-Mode: cors' "$U/api/schema")"
hdrs=$(curl -s -D - -o /dev/null -u "$AUTH" "$U/api/schema")
check "responses forbid framing" yes "$(err "$hdrs" 'X-Frame-Options: DENY')"
check "responses forbid sniffing" yes "$(err "$hdrs" 'X-Content-Type-Options: nosniff')"
check "responses carry frame-ancestors none" yes "$(err "$hdrs" "frame-ancestors 'none'")"
hdrs=$(curl -s -D - -o /dev/null "$U/api/schema")
check "a 401 carries the headers too" yes "$(err "$hdrs" 'X-Frame-Options: DENY')"

echo "== validation"
post() { curl -s -u "$AUTH" -X POST --data "$1" "http://127.0.0.1:$PORT/api/config"; }
# The flash stand-in keeps nothing a write sends, so a check that depends on a
# value being stored says so: /etc/config/getfake is what flash get answers
# first. store_set K V stores one, and an empty V forgets it.
store_set() {
	touch /etc/config/getfake
	grep -v "^$1=" /etc/config/getfake > /etc/config/getfake.new || true
	[ -z "$2" ] || echo "$1=$2" >> /etc/config/getfake.new
	mv /etc/config/getfake.new /etc/config/getfake
}

check "a refused SerDes key is refused" yes \
	"$(err "$(post 'LAN_SDS_MODE=4')" 'refused')"
check "an out-of-range VLAN is refused" yes \
	"$(err "$(post 'VLAN_MANU_TAG_VID=99999')" 'outside the range')"
check "an in-range VLAN passes validation" yes \
	"$(err "$(post 'VLAN_MANU_TAG_VID=100')" '"name":"VLAN_MANU_TAG_VID"')"
# VLAN_CFG_TYPE, not PON_MODE: PON_MODE is an identity key and is refused one
# rung earlier, which tests the confirmation gate rather than the option list.
check "a value outside an option list is refused" yes \
	"$(err "$(post 'VLAN_CFG_TYPE=9')" 'not one of the values')"
check "a value inside the option list is written" yes \
	"$(err "$(post 'VLAN_CFG_TYPE=1')" '"ok":true,"value":"1"')"
check "a bad octet is refused" yes \
	"$(err "$(post 'LAN_IP_ADDR=1.2.3.999')" 'not valid for its type')"
check "a good address is written" yes \
	"$(err "$(post 'LAN_IP_ADDR=192.168.1.1')" '"ok":true,"value":"192.168.1.1"')"
# A write that flash fails answers with what flash said, and does not quote
# the value the key before it in the same batch read back.
echo VLAN_MANU_TAG_PRI > /etc/config/setfail
batch=$(post 'VLAN_CFG_TYPE=1&VLAN_MANU_TAG_PRI=3')
rm -f /etc/config/setfail
check "a write flash fails passes on flash's own reason" yes \
	"$(err "$batch" '"name":"VLAN_MANU_TAG_PRI","ok":false,"error":"flash: no such key: VLAN_MANU_TAG_PRI"}')"
check "and quotes nothing from the key before it" yes \
	"$(case "$batch" in *"holds '1'"*) echo "no: $batch" ;; *) echo yes ;; esac)"

echo "== apply classification"
# consumers.tsv is authoritative where it has a row. The daemon used to ignore
# the file entirely and call everything that was not restart:omci a reboot.
check "a restart:omci key says so" yes \
	"$(err "$(post 'VLAN_MANU_TAG_VID=110')" '"apply":"restart:omci"')"
# settings.tsv, this image own table, decides what a write needs: the actions
# the page runs (network) or offers (omci, reboot), and whether a key is read
# by nothing here at all.
check "an omcid key needs the omci action" yes \
	"$(err "$(post 'VLAN_MANU_TAG_VID=110')" '"needs":["omci"]')"
check "a management address needs the network action" yes \
	"$(err "$(post 'LAN_IP_ADDR=192.168.1.1')" '"needs":["network"]')"
check "and is no longer reported as untraced" yes \
	"$(err "$(post 'LAN_IP_ADDR=192.168.1.1')" '"untraced":false')"
check "a key only the stock firmware reads is reported as such" yes \
	"$(err "$(post 'DNS1=1.1.1.1')" '"needs":[],"stock":true')"
check "a batch reports every action it needs" yes \
	"$(err "$(post 'LAN_IP_ADDR2=192.168.100.1&VLAN_MANU_TAG_PRI=0')" '"needs":["network","omci"]')"
check "SYSLOG_SERVER needs the syslog action" yes \
	"$(err "$(post 'SYSLOG_SERVER=192.168.1.5:514')" '"needs":["syslog"]')"
# A host name is judged against the DNS_SERVERS in force, which is empty here.
store_set DNS_SERVERS ''
check "a host name is refused while DNS_SERVERS is empty" yes \
	"$(err "$(post 'NTP_SERVER=pool.ntp.org')" 'A host name needs a DNS server')"
check "DNS_SERVERS needs the dns action" yes \
	"$(err "$(post 'DNS_SERVERS=192.168.1.2')" '"needs":["dns"]')"
# A failed `flash get` is not a stored value, even when its message holds an =
# and a dotted quad: read_key needs exit 0 and a first line that starts KEY=.
store_set DNS_SERVERS 192.168.1.2
echo DNS_SERVERS > /etc/config/getfail
check "a failed flash get is not read as a stored DNS_SERVERS" yes \
	"$(err "$(post 'NTP_SERVER=pool.ntp.org')" 'A host name needs a DNS server')"
rm -f /etc/config/getfail
store_set DNS_SERVERS 192.168.1.2
check "NTP_SERVER needs the ntp action" yes \
	"$(err "$(post 'NTP_SERVER=pool.ntp.org')" '"needs":["ntp"]')"
check "IGMP_SNOOPING needs the igmp action" yes \
	"$(err "$(post 'IGMP_SNOOPING=1')" '"needs":["igmp"]')"
check "SFP_HOST_DDM needs the sfp action" yes \
	"$(err "$(post 'SFP_HOST_DDM=0')" '"needs":["sfp"]')"
check "SFP_HOST_DDM outside 0 and 1 is refused" yes \
	"$(err "$(post 'SFP_HOST_DDM=2')" 'not one of the values')"
check "POSIX_TZ_STRING is written and needs the tz action" yes \
	"$(err "$(post 'POSIX_TZ_STRING=ICT-7')" '"ok":true,"value":"ICT-7"')"
check "POSIX_TZ_STRING needs only tz, a live action" yes \
	"$(err "$(post 'POSIX_TZ_STRING=ICT-7')" '"needs":["tz"],"stock":false,"interrupts":false')"
check "an empty POSIX_TZ_STRING is accepted (UTC)" yes \
	"$(err "$(post 'POSIX_TZ_STRING=')" '"ok":true')"
check "POSIX_TZ_STRING with angle brackets is refused" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode 'POSIX_TZ_STRING=<-03>3' "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"
check "HOST_PAUSE needs the pause action" yes \
	"$(err "$(post 'HOST_PAUSE=1')" '"needs":["pause"]')"
check "HOST_PAUSE outside 0 and 1 is refused" yes \
	"$(err "$(post 'HOST_PAUSE=2')" 'not one of the values')"
check "MGMT_VLAN needs the mgmt-vlan action" yes \
	"$(err "$(post 'MGMT_VLAN=0')" '"needs":["mgmt-vlan"]')"
check "MGMT_VLAN and its address together ask for the action once" yes \
	"$(err "$(post 'MGMT_VLAN=0&MGMT_VLAN_ADDR=192.168.40.2/30')" '"needs":["mgmt-vlan"]')"
check "MGMT_VLAN_ADDR alone needs the mgmt-vlan action too" yes \
	"$(err "$(post 'MGMT_VLAN_ADDR=192.168.40.2/30')" '"needs":["mgmt-vlan"]')"
check "MGMT_VLAN is a live key, and says so" yes \
	"$(err "$(post 'MGMT_VLAN=0')" '"interrupts":false')"
check "GPON_MCAST_DROP needs the mcast action" yes \
	"$(err "$(post 'GPON_MCAST_DROP=1')" '"needs":["mcast"]')"
check "GPON_MCAST_DROP outside 0 and 1 is refused" yes \
	"$(err "$(post 'GPON_MCAST_DROP=2')" 'not one of the values')"
check "IGMP_PON_DROP needs the igmp action" yes \
	"$(err "$(post 'IGMP_PON_DROP=1')" '"needs":["igmp"]')"
check "IGMP_PON_DROP outside 0 and 1 is refused" yes \
	"$(err "$(post 'IGMP_PON_DROP=2')" 'not one of the values')"
check "MLD_SNOOPING needs the igmp action" yes \
	"$(err "$(post 'MLD_SNOOPING=1')" '"needs":["igmp"]')"
check "GPON_KEEP_DISABLE needs a reboot only" yes \
	"$(err "$(post 'GPON_KEEP_DISABLE=1')" '"needs":["reboot"]')"
check "OMCI_POTS_PORTS=2 interrupts" yes \
	"$(err "$(post 'OMCI_POTS_PORTS=2')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "OMCI_POTS_PORTS=3 is refused" yes \
	"$(err "$(post 'OMCI_POTS_PORTS=3')" 'not one of the values')"
check "OMCI_POTS_SLOT_ID 9 is written and interrupts" yes \
	"$(err "$(post 'OMCI_POTS_SLOT_ID=9')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "OMCI_POTS_SLOT_ID 1 is outside the range and refused" yes \
	"$(err "$(post 'OMCI_POTS_SLOT_ID=1')" 'outside the range')"
check "OMCI_UNI_LOCK=0 is written and needs nothing" yes \
	"$(err "$(post 'OMCI_UNI_LOCK=0')" '"needs":[],"stock":false,"interrupts":false')"
check "OMCI_TCONT_ALLOC_UNSET=unassigned is written and needs nothing" yes \
	"$(err "$(post 'OMCI_TCONT_ALLOC_UNSET=unassigned')" '"needs":[],"stock":false,"interrupts":false')"
check "both together need both" yes \
	"$(err "$(post 'SYSLOG_SERVER=logs.lan&NTP_SERVER=192.168.1.10:123')" '"needs":["syslog","ntp"]')"
check "an empty SYSLOG_SERVER clears it (hostport keys only)" yes \
	"$(err "$(post 'SYSLOG_SERVER=')" '"ok":true')"
check "an empty NTP_SERVER clears it" yes \
	"$(err "$(post 'NTP_SERVER=')" '"ok":true')"
# DNS_SERVERS, and a route to every server (src/routes.c, server_refusal).
store_set DNS_SERVERS ''
store_set LAN_ROUTES ''
check "a server off the stick subnet with no route is refused, and the text says what to do" yes \
	"$(err "$(post 'DNS_SERVERS=8.8.8.8')" 'No route to 8.8.8.8: use an address on the stick subnet, or add a static route to it')"
check "the same for NTP_SERVER, the host part of host:port" yes \
	"$(err "$(post 'NTP_SERVER=192.0.2.1:123')" 'No route to 192.0.2.1:')"
check "and for SYSLOG_SERVER" yes \
	"$(err "$(post 'SYSLOG_SERVER=10.0.0.5:514')" 'No route to 10.0.0.5:')"
check "every entry of DNS_SERVERS is judged" yes \
	"$(err "$(post 'DNS_SERVERS=192.168.1.2%208.8.4.4')" 'No route to 8.8.4.4')"
check "the stick itself is not a server" yes \
	"$(err "$(post 'DNS_SERVERS=192.168.1.1')" 'Not the stick itself')"
check "nor the broadcast address of its subnet" yes \
	"$(err "$(post 'SYSLOG_SERVER=192.168.1.255')" 'network or broadcast')"
check "a list of four is not a DNS_SERVERS" yes \
	"$(err "$(post 'DNS_SERVERS=192.168.1.2%20192.168.1.3%20192.168.1.4%20192.168.1.5')" 'not valid for its type')"
check "a name saved with a DNS_SERVERS of the same request is accepted" yes \
	"$(err "$(post 'DNS_SERVERS=192.168.1.2&NTP_SERVER=pool.ntp.org')" '"name":"NTP_SERVER","ok":true')"
check "a name saved beside a DNS_SERVERS that is refused is refused too" yes \
	"$(err "$(post 'DNS_SERVERS=8.8.8.8&NTP_SERVER=pool.ntp.org')" 'A host name needs a DNS server')"
store_set DNS_SERVERS 192.168.1.2
check "a name saved beside a DNS_SERVERS that is refused rests on the stored one" yes \
	"$(err "$(post 'DNS_SERVERS=8.8.8.8&NTP_SERVER=pool.ntp.org')" '"name":"NTP_SERVER","ok":true')"
check "a name saved while the same request clears DNS_SERVERS is refused" yes \
	"$(err "$(post 'DNS_SERVERS=&NTP_SERVER=pool.ntp.org')" 'A host name needs a DNS server')"
store_set DNS_SERVERS ''
check "a route of the same request covers the server" yes \
	"$(err "$(post 'LAN_ROUTES=10.0.0.0/8%20via%20192.168.1.3&DNS_SERVERS=10.1.2.3')" '"name":"DNS_SERVERS","ok":true')"
store_set LAN_ROUTES '10.0.0.0/8 via 192.168.1.3'
check "a stored route covers a server saved later" yes \
	"$(err "$(post 'NTP_SERVER=10.2.2.2')" '"name":"NTP_SERVER","ok":true')"
check "a route that no longer covers a stored server is not refused" yes \
	"$(err "$(post 'LAN_ROUTES=')" '"name":"LAN_ROUTES","ok":true')"
store_set LAN_ROUTES ''
check "and the server it stranded is refused when it is saved again" yes \
	"$(err "$(post 'NTP_SERVER=10.2.2.2')" 'No route to 10.2.2.2')"
check "a default route covers every server" yes \
	"$(err "$(post 'LAN_ROUTES=default%20via%20192.168.1.254&SYSLOG_SERVER=203.0.113.7:514')" '"name":"SYSLOG_SERVER","ok":true')"
# The unusable ranges are refused for NTP_SERVER and SYSLOG_SERVER too, even
# with a default route that would cover them.
check "NTP_SERVER: loopback is refused beside a default route" yes \
	"$(err "$(post 'LAN_ROUTES=default%20via%20192.168.1.254&NTP_SERVER=127.0.0.1')" '127.0.0.1 cannot be a time server')"
check "NTP_SERVER: 0.x is refused" yes \
	"$(err "$(post 'LAN_ROUTES=default%20via%20192.168.1.254&NTP_SERVER=0.1.2.3:123')" '0.1.2.3 cannot be a time server')"
check "SYSLOG_SERVER: multicast is refused" yes \
	"$(err "$(post 'LAN_ROUTES=default%20via%20192.168.1.254&SYSLOG_SERVER=224.0.0.1:514')" '224.0.0.1 cannot be a log server')"
# A LAN_ROUTES value refused in the same request covers nothing.
check "a refused route in the same request does not cover the server" yes \
	"$(err "$(post 'LAN_ROUTES=10.0.0.0/8%20via%20172.16.0.1&DNS_SERVERS=10.1.2.3')" 'No route to 10.1.2.3')"
store_set LAN_ROUTES '10.0.0.0/8 via 172.16.0.1'
check "a stored list that is refused now covers nothing either" yes \
	"$(err "$(post 'NTP_SERVER=10.2.2.2')" 'No route to 10.2.2.2')"
store_set LAN_ROUTES ''
# While /etc/config/lan-ip exists the management subnets cannot be judged:
# nothing is refused on subnet grounds.
touch /etc/config/lan-ip
check "lan-ip override: a server off the subnet is not refused" yes \
	"$(err "$(post 'DNS_SERVERS=8.8.8.8')" '"name":"DNS_SERVERS","ok":true')"
check "lan-ip override: a gateway off the subnet is not refused" yes \
	"$(err "$(post 'LAN_ROUTES=10.0.0.0/8%20via%20172.16.0.1')" '"name":"LAN_ROUTES","ok":true')"
check "lan-ip override: the range check still holds" yes \
	"$(err "$(post 'DNS_SERVERS=127.0.0.1')" '127.0.0.1 cannot be a DNS server')"
rm -f /etc/config/lan-ip
check "without the override file the same server is refused again" yes \
	"$(err "$(post 'DNS_SERVERS=8.8.8.8')" 'No route to 8.8.8.8')"
store_set DNS_SERVERS 192.168.1.2
store_set NTP_SERVER pool.ntp.org
check "a name stored: clearing DNS_SERVERS is not refused" yes \
	"$(err "$(post 'DNS_SERVERS=')" '"name":"DNS_SERVERS","ok":true')"
store_set DNS_SERVERS ''
store_set NTP_SERVER ''
check "an empty stock key is still refused" yes \
	"$(err "$(post 'LAN_IP_ADDR=')" 'cannot be cleared')"
for bad in 'a b' 'a"b' "a'b" 'host:0' 'host:70000' 'host:' ':514' '-host' 'host.'; do
	check "a bad host is refused: $bad" yes \
		"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "SYSLOG_SERVER=$bad" "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"
done
# omcid reloads on SIGHUP: a VLAN key is class live and rebuilt in place, an
# identity key re-registers the ONU. Both are the omci action; `interrupts`
# says which, so the page applies the first at once and asks before the second.
check "a VLAN key needs omci, and does not interrupt" yes \
	"$(err "$(post 'VLAN_MANU_TAG_VID=120')" '"needs":["omci"],"stock":false,"interrupts":false')"
check "VLAN_EAPOL_UNTAGGED is written and applied live by omci" yes \
	"$(err "$(post 'VLAN_EAPOL_UNTAGGED=1')" '"needs":["omci"],"stock":false,"interrupts":false')"
check "VLAN_EAPOL_UNTAGGED outside 0 and 1 is refused" yes \
	"$(err "$(post 'VLAN_EAPOL_UNTAGGED=2')" 'not one of the values')"
check "ODI_OWN_LINE on is written with nothing to apply" yes \
	"$(err "$(post 'ODI_OWN_LINE=1')" '"value":"1"}],"apply":"none","untraced":false,"needs":[],"stock":false,"interrupts":false')"
check "ODI_OWN_LINE off needs the full omci apply" yes \
	"$(err "$(post 'ODI_OWN_LINE=0')" '"value":"0"}],"apply":"restart:omci","untraced":false,"needs":["omci"],"stock":false,"interrupts":true')"
check "ODI_OWN_LINE outside 0 and 1 is refused" yes \
	"$(err "$(post 'ODI_OWN_LINE=2')" 'not one of the values')"
check "OMCI_MCAST_VID is written as typed, leading zeros kept, and applied live by omci" yes \
	"$(err "$(post 'OMCI_MCAST_VID=0210')" '"value":"0210"}],"apply":"restart:omci","untraced":false,"needs":["omci"],"stock":false,"interrupts":false')"
check "OMCI_MCAST_VID past 4094 is refused" yes \
	"$(err "$(post 'OMCI_MCAST_VID=4095')" 'not valid for its type')"
check "OMCI_MCAST_VID empty is a clear, not a refusal" yes \
	"$(err "$(post 'OMCI_MCAST_VID=')" '"ok":true')"
check "VLAN_MANU_OUTER_VID is written as typed and applied live by omci" yes \
	"$(err "$(post 'VLAN_MANU_OUTER_VID=0210')" '"value":"0210"}],"apply":"restart:omci","untraced":false,"needs":["omci"],"stock":false,"interrupts":false')"
check "VLAN_MANU_OUTER_VID 1 is refused" yes \
	"$(err "$(post 'VLAN_MANU_OUTER_VID=1')" 'not valid for its type')"
check "VLAN_MANU_OUTER_VID empty is a clear, not a refusal" yes \
	"$(err "$(post 'VLAN_MANU_OUTER_VID=')" '"ok":true')"
check "SVLAN_TPID_8100 needs a reboot only" yes \
	"$(err "$(post 'SVLAN_TPID_8100=1')" '"needs":["reboot"]')"
check "SVLAN_TPID_8100 outside 0 and 1 is refused" yes \
	"$(err "$(post 'SVLAN_TPID_8100=2')" 'not one of the values')"
check "transparent mode is a listed value and does not interrupt" yes \
	"$(err "$(post 'VLAN_MANU_MODE=0')" '"ok":true,"value":"0"')"
check "an identity key needs omci and interrupts" yes \
	"$(err "$(post 'OMCC_VER=128')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "a batch of VLAN and identity keys interrupts" yes \
	"$(err "$(post 'VLAN_MANU_TAG_PRI=0&OMCC_VER=128')" '"interrupts":true')"
check "ONU_HW_VERSION is written and interrupts" yes \
	"$(err "$(post 'ONU_HW_VERSION=HW-2.1')" '"ok":true,"value":"HW-2.1"')"
check "ONU_HW_VERSION needs omci" yes \
	"$(err "$(post 'ONU_HW_VERSION=HW-2.1')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "an empty ONU_HW_VERSION clears it" yes \
	"$(err "$(post 'ONU_HW_VERSION=')" '"ok":true')"
check "an ONU_HW_VERSION of 14 characters passes" yes \
	"$(err "$(post 'ONU_HW_VERSION=12345678901234')" '"ok":true')"
for bad in '123456789012345' 'a"b' 'a&b' 'a<b'; do
	check "a bad ONU_HW_VERSION is refused: $bad" yes \
		"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "ONU_HW_VERSION=$bad" "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"
done
check "a non-ASCII ONU_HW_VERSION is refused" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "ONU_HW_VERSION=caf$(printf '\303\251')" "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"
check "ONU_VENDOR_ID is written and interrupts" yes \
	"$(err "$(post 'ONU_VENDOR_ID=ODI0')" '"ok":true,"value":"ODI0"')"
check "ONU_VENDOR_ID needs omci" yes \
	"$(err "$(post 'ONU_VENDOR_ID=ODI0')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "an empty ONU_VENDOR_ID clears it" yes \
	"$(err "$(post 'ONU_VENDOR_ID=')" '"ok":true')"
for bad in 'ODI' 'ODI01' 'a"bc' 'a&bc' 'a<bc'; do
	check "a bad ONU_VENDOR_ID is refused: $bad" yes \
		"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "ONU_VENDOR_ID=$bad" "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"
done
check "a non-ASCII ONU_VENDOR_ID is refused" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "ONU_VENDOR_ID=caf$(printf '\303\251')" "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"
check "ODI_DEVICE_NAME is written" yes \
	"$(err "$(post 'ODI_DEVICE_NAME=Garage%202IY3')" '"ok":true,"value":"Garage 2IY3"')"
check "ODI_DEVICE_NAME needs nothing and does not interrupt" yes \
	"$(err "$(post 'ODI_DEVICE_NAME=Garage%202IY3')" '"needs":[],"stock":false,"interrupts":false')"
# The sign-in page shows the name, so it is served before sign-in: only the
# name, with the host and cross-site checks of the other public route.
# The public route reads the odi-only key file itself, with no `flash get`.
odi_conf_set() {
	mkdir -p /var/config
	touch /var/config/odi.conf
	grep -v "^$1=" /var/config/odi.conf > /var/config/odi.conf.new || true
	[ -z "$2" ] || echo "$1=$2" >> /var/config/odi.conf.new
	mv /var/config/odi.conf.new /var/config/odi.conf
}
odi_conf_set ODI_DEVICE_NAME 'Garage 2IY3'
check "the device name is served without a credential" yes \
	"$(err "$(curl -s "http://127.0.0.1:$PORT/api/device-name")" '{"name":"Garage 2IY3"}')"
check "the public device name answers nothing else of the store" "{\"name\":\"Garage 2IY3\"}" \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
check "the public device name refuses a cross-site request" 403 \
	"$(curl -s -o /dev/null -w '%{http_code}' -H 'Sec-Fetch-Site: cross-site' "http://127.0.0.1:$PORT/api/device-name")"
check "an empty ODI_DEVICE_NAME clears it" yes \
	"$(err "$(post 'ODI_DEVICE_NAME=')" '"ok":true')"
odi_conf_set ODI_DEVICE_NAME '<b>x</b>'
check "a name with markup set by hand is served as empty" '{"name":""}' \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
odi_conf_set ODI_DEVICE_NAME 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
check "a name of 33 characters set by hand is served as empty" '{"name":""}' \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
odi_conf_set ODI_DEVICE_NAME 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
check "a name of 32 characters is served whole" '{"name":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}' \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
# Other keys in the file, a first match that wins, and a longer key that only
# starts like this one.
printf 'SYSLOG_SERVER=10.0.0.9\nODI_DEVICE_NAME_X=other\nODI_DEVICE_NAME=First\nODI_DEVICE_NAME=Second\n' > /var/config/odi.conf
check "the first ODI_DEVICE_NAME line of the file wins, other keys are not read" '{"name":"First"}' \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
# The route does not run `flash`: a flash that fails on every get changes nothing.
echo ODI_DEVICE_NAME > /etc/config/getfail
check "the public device name does not call flash get" '{"name":"First"}' \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
rm -f /etc/config/getfail
rm -f /var/config/odi.conf
check "with no key file the public answer is empty" '{"name":""}' \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
odi_conf_set ODI_DEVICE_NAME ''
check "with no device name the public answer is empty" '{"name":""}' \
	"$(curl -s "http://127.0.0.1:$PORT/api/device-name")"
for bad in 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'a"b' 'a&b' 'a<b'; do
	check "a bad ODI_DEVICE_NAME is refused: $bad" yes \
		"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "ODI_DEVICE_NAME=$bad" "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"
done
# What the code that reads a key will accept is what the daemon accepts: an
# address or mask the kernel refuses, a serial number the gponsn verb refuses,
# a PLOAM password of the wrong length, a string wider than its OLT field.
# A refused value is never stored, so none of these reaches flash.
pt() {  # pt NAME VALUE: post one value, URL-encoded
	curl -s -u "$AUTH" -X POST --data-urlencode "$1=$2" "http://127.0.0.1:$PORT/api/config"
}
pti() {  # pti NAME VALUE: the same, for an identity key, with the confirmation
	curl -s -u "$AUTH" -X POST --data-urlencode "$1=$2" --data '_confirm=identity' "http://127.0.0.1:$PORT/api/config"
}
for bad in 0.0.0.0 127.0.0.1 224.0.0.1 255.255.255.255 192.168.010.1 192.168.1 1.2.3.4.5; do
	check "an unusable LAN_IP_ADDR is refused: $bad" yes \
		"$(err "$(pt LAN_IP_ADDR "$bad")" 'not valid for its type')"
done
for bad in 255.0.255.0 0.0.0.0 255.255.255.255 255.255.255.254 254.0.0.0 255.255.255.1; do
	check "an unusable LAN_SUBNET is refused: $bad" yes \
		"$(err "$(pt LAN_SUBNET "$bad")" 'not valid for its type')"
done
check "a /30 netmask passes" yes \
	"$(err "$(pt LAN_SUBNET 255.255.255.252)" '"ok":true,"value":"255.255.255.252"')"
check "a /8 netmask passes" yes \
	"$(err "$(pt LAN_SUBNET 255.0.0.0)" '"ok":true,"value":"255.0.0.0"')"
check "a usable LAN_IP_ADDR passes" yes \
	"$(err "$(pt LAN_IP_ADDR 10.20.30.1)" '"ok":true,"value":"10.20.30.1"')"
# The network and broadcast address of the mask are no host's, and network.sh
# refuses them at boot: the daemon judges the address against the netmask
# of the same request, else the stored one (the store here holds none, so /24,
# as network.sh assumes), and the netmask against the address.
for bad in 192.168.1.0 192.168.1.255 10.0.0.0; do
	check "the network or broadcast address of the /24 is refused: $bad" yes \
		"$(err "$(pt LAN_IP_ADDR "$bad")" 'network or broadcast address')"
done
check "the broadcast address of a /23 is refused against the netmask in the same request" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'LAN_IP_ADDR=192.168.1.255&LAN_SUBNET=255.255.254.0' "http://127.0.0.1:$PORT/api/config")" 'network or broadcast address')"
check "the same address passes a /16 in the same request" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'LAN_IP_ADDR=192.168.1.255&LAN_SUBNET=255.255.0.0' "http://127.0.0.1:$PORT/api/config")" '"name":"LAN_IP_ADDR","ok":true')"
check "a netmask that makes the address in the same request its broadcast is refused" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'LAN_IP_ADDR=192.168.1.3&LAN_SUBNET=255.255.255.252' "http://127.0.0.1:$PORT/api/config")" 'netmask that makes')"
printf 'LAN_SUBNET=255.255.254.0\nLAN_IP_ADDR=192.168.0.0\n' > /etc/config/getfake
check "an address alone is judged against the STORED netmask (/23 here)" yes \
	"$(err "$(pt LAN_IP_ADDR 192.168.1.255)" 'network or broadcast address')"
check "a netmask alone is judged against the STORED address (a /23 network address here)" yes \
	"$(err "$(pt LAN_SUBNET 255.255.254.0)" 'netmask that makes')"
check "and passes against a stored address it leaves a host (192.168.0.0 on a /8)" yes \
	"$(err "$(pt LAN_SUBNET 255.0.0.0)" '"ok":true,"value":"255.0.0.0"')"
rm -f /etc/config/getfake
check "the second address is judged the same way" yes \
	"$(err "$(pt LAN_IP_ADDR2 192.168.100.255)" 'network or broadcast address')"
for bad in ODI12345678 ODI0123456789 ODI01234567G 'OD 012345678'; do
	check "a bad GPON_SN is refused: $bad" yes \
		"$(err "$(pti GPON_SN "$bad")" 'not valid for its type')"
done
check "a GPON_SN of four characters and eight hex digits passes" yes \
	"$(err "$(pti GPON_SN ODI0123456aB)" '"ok":true,"value":"ODI0123456aB"')"
for bad in 3132333435363738393 313233343536373839303132 12345678 zz323334353637383930; do
	check "a bad GPON_PLOAM_PASSWD is refused: $bad" yes \
		"$(err "$(pti GPON_PLOAM_PASSWD "$bad")" 'not valid for its type')"
done
check "a GPON_PLOAM_PASSWD of 20 hex digits passes" yes \
	"$(err "$(pti GPON_PLOAM_PASSWD 31323334353637383930)" '"ok":true')"
check "a 14-character OMCI_SW_VER1 passes" yes \
	"$(err "$(pt OMCI_SW_VER1 V1.1.6-2402021)" '"ok":true')"
check "a 15-character OMCI_SW_VER1 is refused" yes \
	"$(err "$(pt OMCI_SW_VER1 V1.1.6-24020212)" 'not valid for its type')"
check "a 21-character GPON_ONU_MODEL is refused" yes \
	"$(err "$(pti GPON_ONU_MODEL 123456789012345678901)" 'not valid for its type')"
check "a 25-character LOID is refused" yes \
	"$(err "$(pt LOID 1234567890123456789012345)" 'not valid for its type')"
check "a 24-character LOID passes" yes \
	"$(err "$(pt LOID 123456789012345678901234)" '"ok":true')"
check "a 13-character LOID_PASSWD is refused" yes \
	"$(err "$(pt LOID_PASSWD 1234567890123)" 'not valid for its type')"
check "a LOID with a quote is refused" yes \
	"$(err "$(pt LOID 'a"b')" 'not valid for its type')"
for bad in 010203040506 000000000000 0102030405 01020304050607; do
	check "a bad ELAN_MAC_ADDR is refused: $bad" yes \
		"$(err "$(pti ELAN_MAC_ADDR "$bad")" 'not valid for its type')"
done
check "HW_SERIAL_NO is not held to the unicast rule" yes \
	"$(err "$(pt HW_SERIAL_NO 010203040506)" '"name":"HW_SERIAL_NO","ok":true')"
check "a unicast ELAN_MAC_ADDR passes" yes \
	"$(err "$(pti ELAN_MAC_ADDR 023a21282716)" '"ok":true')"
check "OLT_SW_DOWNLOAD reject is written and needs nothing" yes \
	"$(err "$(post 'OLT_SW_DOWNLOAD=reject')" '"needs":[],"stock":false,"interrupts":false')"
check "OLT_SW_DOWNLOAD accept is written" yes \
	"$(err "$(post 'OLT_SW_DOWNLOAD=accept')" '"ok":true,"value":"accept"')"
check "OLT_SW_DOWNLOAD outside accept and reject is refused" yes \
	"$(err "$(post 'OLT_SW_DOWNLOAD=maybe')" 'not one of the values')"
check "OMCI_ACCEPT_REBOOT is written and needs nothing" yes \
	"$(err "$(post 'OMCI_ACCEPT_REBOOT=1')" '"needs":[],"stock":false,"interrupts":false')"
check "OMCI_ACCEPT_REBOOT=2 (acknowledge only) is written and needs nothing" yes \
	"$(err "$(post 'OMCI_ACCEPT_REBOOT=2')" '"needs":[],"stock":false,"interrupts":false')"
check "OMCI_ACCEPT_REBOOT outside 0, 1 and 2 is refused" yes \
	"$(err "$(post 'OMCI_ACCEPT_REBOOT=3')" 'not one of the values')"
check "OMCI_UNKNOWN_ME_OK is written and interrupts" yes \
	"$(err "$(post 'OMCI_UNKNOWN_ME_OK=1')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "OMCI_UNKNOWN_ME_OK outside 0 and 1 is refused" yes \
	"$(err "$(post 'OMCI_UNKNOWN_ME_OK=2')" 'not one of the values')"
check "OMCI_VEIP=0 (no VEIP) is written and interrupts" yes \
	"$(err "$(post 'OMCI_VEIP=0')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "OMCI_VEIP outside 0 and 1 is refused" yes \
	"$(err "$(post 'OMCI_VEIP=2')" 'not one of the values')"
check "OMCI_PRIVATE_ME=0 is written and interrupts" yes \
	"$(err "$(post 'OMCI_PRIVATE_ME=0')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "OMCI_PRIVATE_ME outside 0 and 1 is refused" yes \
	"$(err "$(post 'OMCI_PRIVATE_ME=2')" 'not one of the values')"
check "OMCI_VEIP_SLOT_ID 14 is written and interrupts" yes \
	"$(err "$(post 'OMCI_VEIP_SLOT_ID=14')" '"needs":["omci"],"stock":false,"interrupts":true')"
for bad in 1 255 300; do
	check "OMCI_VEIP_SLOT_ID $bad is outside the slots omcid uses and is refused" yes \
		"$(err "$(post "OMCI_VEIP_SLOT_ID=$bad")" 'outside the range')"
done
check "OMCI_FIXED_ME with one entry is written and interrupts" yes \
	"$(err "$(post 'OMCI_FIXED_ME=200:0x0011aa')" '"needs":["omci"],"stock":false,"interrupts":true')"
check "OMCI_FIXED_ME with two entries passes" yes \
	"$(err "$(post 'OMCI_FIXED_ME=200:0x0011aa,201:01020304')" '"ok":true')"
check "OMCI_FIXED_ME with 25 bytes and space separators passes" yes \
	"$(err "$(post 'OMCI_FIXED_ME=200:0102030405060708090a0b0c0d0e0f101112131415161718ff%20201:AA')" '"ok":true')"
check "OMCI_FIXED_ME in the entry form, hex and decimal instances, passes" yes \
	"$(err "$(post 'OMCI_FIXED_ME=200:0x8001:1:0x0011aa,200:32769:2:ff%20201:0xFFFF:16:AA')" '"ok":true')"
check "OMCI_FIXED_ME with both forms on different classes passes" yes \
	"$(err "$(post 'OMCI_FIXED_ME=200:0x8001:1:aa,201:bb')" '"ok":true')"
for bad in 0:aa 65536:aa 200aa 200:abc 200:zz 200:0x 200:aa,200:bb \
	200:0102030405060708090a0b0c0d0e0f101112131415161718191a \
	1:aa,2:aa,3:aa,4:aa,5:aa,6:aa,7:aa,8:aa,9:aa,10:aa,11:aa,12:aa,13:aa,14:aa,15:aa,16:aa,17:aa \
	200:0x8001:0:aa 200:0x8001:17:aa 200:0x10000:1:aa 200:65536:1:aa 200:0x:1:aa \
	200:1:aa 200::1:aa 200:1::aa 200:1:2:3:aa 0xc8:1:1:aa 200:1:1:a 200:1:1:0x \
	200:1:1:aa,200:0x1:1:bb 200:aa,200:1:1:bb 200:1:1:bb,200:aa 200:1:001:aa; do
	check "a bad OMCI_FIXED_ME is refused: $bad" yes \
		"$(err "$(post "OMCI_FIXED_ME=$bad")" 'not valid for its type')"
done
check "sixteen OMCI_FIXED_ME entries pass" yes \
	"$(err "$(post 'OMCI_FIXED_ME=1:aa,2:aa,3:aa,4:aa,5:aa,6:aa,7:aa,8:aa,9:aa,10:aa,11:aa,12:aa,13:aa,14:aa,15:aa,16:aa')" '"ok":true')"
check "an empty OMCI_FIXED_ME clears it" yes \
	"$(err "$(post 'OMCI_FIXED_ME=')" '"ok":true')"
check "RTK_DEVINFO_SPECVER (FwdOp override) is written and applied live by omci" yes \
	"$(err "$(post 'RTK_DEVINFO_SPECVER=0x1102:0x00,0x110b')" '"needs":["omci"],"stock":false,"interrupts":false')"
check "RTK_DEVINFO_SPECVER in decimal with a space separator passes" yes \
	"$(err "$(post 'RTK_DEVINFO_SPECVER=4354:0%204363:16')" '"ok":true')"
for bad in 0x1102:0x100 0x10000 0x1102: zz 0x1102:0x00:1 0x1102,4354 \
	0,1,2,3,4,5,6,7,8,9,10,11,12; do
	check "a bad RTK_DEVINFO_SPECVER is refused: $bad" yes \
		"$(err "$(post "RTK_DEVINFO_SPECVER=$bad")" 'not valid for its type')"
done
check "an empty RTK_DEVINFO_SPECVER clears the override" yes \
	"$(err "$(post 'RTK_DEVINFO_SPECVER=')" '"ok":true')"
check "settings.tsv is served" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/settings")" '"name":"LAN_ENABLE_IP2","apply":"live","action":"network"')"
check "settings.tsv is served with its last two columns" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/settings")" '"unset":"","rare":"","empty":"UTC"}')"
check "the VLAN keys are live and applied by omci" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/settings")" '"name":"VLAN_MANU_TAG_VID","apply":"live","action":"omci"')"
# Without the table, the old classification stands.
mv /etc/confd/settings.tsv /tmp/settings.tsv.kept
check "without settings.tsv an untraced key is reported as untraced" yes \
	"$(err "$(post 'LAN_IP_ADDR=192.168.1.1')" '"untraced":true')"
check "and no actions are listed" yes \
	"$(err "$(post 'LAN_IP_ADDR=192.168.1.1')" '"needs":[]')"
check "and /api/settings answers an empty list" '[]' \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/settings")"
# consumers.tsv is only read without settings.tsv, and then it still decides.
check "and consumers.tsv says what a write costs" yes \
	"$(err "$(post 'PON_DETECT_ENABLE=1')" '"apply":"reboot","untraced":false')"
mv /tmp/settings.tsv.kept /etc/confd/settings.tsv
check "an identity key needs confirmation" yes \
	"$(err "$(post 'GPON_SN=ODI012345678')" '_confirm=identity')"
check "an unknown key is refused" yes \
	"$(err "$(post 'NOT_A_REAL_KEY=1')" 'not in the schema')"

echo "== web assets"
# Every module the page imports must actually be served, and nothing outside
# the table may be. A 404 on one module is a blank page in a browser and
# nothing at all in a log.
for f in web/*.js web/*.css web/*.html; do
	b=$(basename "$f")
	u="/$b"; [ "$b" = index.html ] && u="/"; [ "$b" = login.html ] && u="/login"
	check "serves $b" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT$u")"
done
check "an unlisted file is refused" 404 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/keys.tsv")"
# The table is literals, so there is no path to traverse -- assert it anyway,
# because /etc/config/confd/ next door holds the credential.
for p in "/../confd.auth" "/..%2fconfd.auth" "//etc/config/confd.auth"; do
	check "refuses $p" 404 "$(code -u "$AUTH" "http://127.0.0.1:$PORT$p")"
done

echo "== routes"
check "sign out with a Basic header answers 401, not 405" 401 \
	"$(code -u "$AUTH" -X POST "http://127.0.0.1:$PORT/api/logout")"
check "any other write with Origin: null is still refused" 403 \
	"$(code -u "$AUTH" -X POST -H 'Origin: null' -d 'what=omci' "http://127.0.0.1:$PORT/api/apply")"
check "values are parsed and served" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values")" '"LAN_IP_ADDR":"192.168.1.1"')"
check "an indexed table row keeps its address" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values")" '"SW_PORT_TBL[1].PVID"')"
# odi-oss appends its odi-only keys after the last table block, before </Config>.
check "a scalar after a closed table Dir is kept" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values")" '"NTP_SERVER":"192.168.0.2"')"
# ORDER MATTERS. /api/defaults shares the values buffer, and it used to emit it
# without clearing -- so with no default files on the device it republished
# whatever /api/values had left there, and the page then labelled every key an
# image default. Asking for values first is what makes this test able to fail.
check "defaults does not republish the values buffer" '{}' \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/defaults")"
# The backup is the precondition for the one irreversible thing anyone does to
# this device, so it must contain the keys that cannot be regenerated.
check "the backup carries the identity keys" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")" 'GPON_SN')"
check "the backup is served as a download" yes \
	"$(err "$(curl -si -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")" 'Content-Disposition: attachment')"
check "the backup needs the credential" 401 \
	"$(code "http://127.0.0.1:$PORT/api/backup")"
# It carries the identity keys in clear: not for the factory credential.
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "the backup is refused while the factory password is in force" 403 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/backup")"
check "and that answer carries no identity key" none \
	"$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/backup" | grep -c GPON_SN | sed 's/^0$/none/')"
: > /etc/config/confd.auth
check "  with an empty file as well" 403 "$(code -u admin:admin "http://127.0.0.1:$PORT/api/backup")"
printf 'admin:admin' > /etc/config/confd.auth
check "with admin:admin saved in the file the backup is served" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/backup")"
mv /etc/config/confd.auth.kept /etc/config/confd.auth
# The values and the init answer follow the same rule as the backup: the
# identity and secret keys are not sent while the built-in default is in
# force (no file, an empty one, a safe-mode boot that opens it, or a file that
# cannot be read), and the rest still is, so the page opens to its password
# step. The keys stay listed, empty.
echo "== values and init under the built-in default"
touch /etc/config/identkeys
secrets='ODIXSECRET01|MACKEYSECRET|HWVERSECRET|PLOAMSECRET|LOIDSECRET|USERPWSECRET|HWSERIALSECRET|FIXEDMESECRET|LLIDMACSECRET'
for r in values init; do
	check "/api/$r with a password set carries the identity keys" 9 \
		"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/$r" | grep -oE "$secrets" | sort -u | wc -l | tr -d ' ')"
done
mv /etc/config/confd.auth /etc/config/confd.auth.kept
for r in values init; do
	check "/api/$r under the default leaks no identity or secret key" 0 \
		"$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/$r" | grep -cE "$secrets")"
	check "  but still lists the keys, empty" yes \
		"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/$r")" '"GPON_SN":"","MAC_KEY":"","HW_HWVER":"","GPON_PLOAM_PASSWD":"","LOID_PASSWD":"","USER_PASSWORD":"","HW_SERIAL_NO":"","OMCI_FIXED_ME":""')"
	check "  the port table of the switch too, with its values" yes \
		"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/$r")" '"SW_PORT_TBL[1].PVID":"1"')"
	check "  and still answers the rest of the store" yes \
		"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/$r")" '"LAN_IP_ADDR":"192.168.1.1"')"
done
check "/api/init under the default still carries the firmware answer" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/init")" '"firmware":{')"
: > /etc/config/confd.auth
check "  an empty credential file is the default too" 0 \
	"$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/values" | grep -cE "$secrets")"
rm -f /etc/config/confd.auth
# A safe-mode boot that opens the default keeps it in force whatever is saved.
printf 'login=default\n' > /var/run/safe-mode
printf 'admin:admin' > /etc/config/confd.auth
check "  a safe-mode boot that opens the default hides them too" 0 \
	"$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/values" | grep -cE "$secrets")"
rm -f /var/run/safe-mode /etc/config/confd.auth
mv /etc/config/confd.auth.kept /etc/config/confd.auth
rm -f /etc/config/identkeys
# A cs store of ~37 KB, more than the old 24 KB buffer: the hs store after it
# was dropped without an error, so the identity keys read as empty.
echo 450 > /etc/config/padcs
check "a large cs store still leaves the hs store in the values" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values" | grep -o '"GPON_SN":"[^"]*"')" '"GPON_SN":"ODIX00000001"')"
check "and the odi-only keys at the end of the cs store" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values" | grep -o '"NTP_SERVER":"[^"]*"')" '"NTP_SERVER":"192.168.0.2"')"
check "and the backup carries the hs store" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/backup" | grep -o 'ODIX00000001')" 'ODIX00000001')"
# One that does not fit at all (~82 KB) is refused, never served cut.
echo 1000 > /etc/config/padcs
check "a store larger than the buffer is refused, not cut" 500 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/values")"
check "and says why" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values")" 'larger than confd can hold')"
check "a backup that would be cut is refused" 500 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")"
rm -f /etc/config/padcs
# A dump that failed or printed nothing is not a backup either. flash's error
# line comes down the same pipe as the store, so by byte count alone it passed
# for one, and an empty hs dump was accepted as it was.
echo hs > /etc/config/failstore
check "a backup whose hs dump failed is refused" 500 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")"
check "and the values are still served, so the page opens" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values")" '"VLAN_MANU_TAG_VID":"110"')"
echo cs > /etc/config/failstore
check "a backup whose cs dump failed is refused" 500 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")"
rm -f /etc/config/failstore
echo hs > /etc/config/emptystore
check "a backup whose hs dump is empty is refused" 500 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")"
rm -f /etc/config/emptystore
check "and with both dumps back the backup is served" 200 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")"

echo "== the files of a backup, and writing one back"
CF=/etc/config
CT=/tmp/cfgfiles
rm -rf $CT; mkdir -p $CT/x
had_dir=$([ -d $CF/dropbear.d ] && echo yes || echo no)
[ $had_dir = yes ] && cp -a $CF/dropbear.d $CT/dropbear.d.kept
mkdir -p $CF/dropbear.d
# A dropbear ed25519 key: two length-prefixed strings, 83 bytes.
{ printf '\000\000\000\013ssh-ed25519\000\000\000\100'; head -c 64 /dev/urandom; } > $CF/dropbear.d/ed25519
chmod 600 $CF/dropbear.d/ed25519
echo 'ssh-ed25519 AAAAsmoke me@smoke' > $CF/dropbear.d/authorized_keys
head -c 3000 /dev/urandom > $CF/europa.data
head -c 40000 /dev/urandom > $CF/big.bin
printf 'x\n' > "$CF/two words"
# The marker the stock firmware leaves, with the name a stick has, and the seed.
MARK="$CF/.cfgfs_ok_Linux_version_2.6.30.9_(root@host)_(gcc_version_4.4.6_(Realtek_RSDK-1.5.5p4)_)_#1_Mon_Jan_6_12:00:00_CST_2020"
echo > "$MARK"
had_seed=$([ -d $CF/seedrng ] && echo yes || echo no)
mkdir -p $CF/seedrng; head -c 32 /dev/urandom > $CF/seedrng/seed.credit
printf 'NTP_SERVER=192.168.0.2\n' > $CF/odi.conf
: > $CF/lastgood.xml; : > $CF/boot-count; : > $CF/crash-log.gz; : > $CF/crash-log.saved; : > $CF/europa.data.new; : > $CF/identity.orig.tmp.12
ln -sf /etc/passwd $CF/link.data
BK=$CT/backup.xml
curl -s -u "$AUTH" "$B/api/backup" > $BK
names() { sed -n 's/^<!-- odi-file name=\([^ ]*\) .*/\1/p' $BK | sort | tr '\n' ' '; }
has() { case " $(names)" in *" $1 "*) echo yes ;; *) echo no ;; esac; }
check "the backup carries the files of the partition" "yes yes yes yes yes" \
	"$(has europa.data) $(has dropbear.d/ed25519) $(has dropbear.d/authorized_keys) $(has confd.auth) $(has odi.conf)"
check "  not the stores, the boot counters, temporary copies or links" "no no no no no" \
	"$(has lastgood.xml) $(has boot-count) $(has europa.data.new) $(has identity.orig.tmp.12) $(has link.data)"
check "  nor the saved log of a crash" "no no" "$(has crash-log.gz) $(has crash-log.saved)"
check "  says a file too large for it" 1 "$(grep -c '^<!-- odi-file-skipped name=big.bin reason=size -->' $BK)"
check "  the stock partition marker is left out without a word, the random seed too" "0 0" \
	"$(grep -c 'cfgfs_ok' $BK) $(grep -c 'name=[^ ]*seed' $BK)"
check "  and one whose name it cannot carry" 1 "$(grep -c '^<!-- odi-file-skipped name=? reason=name -->' $BK)"
check "  announces the files and closes them with their count" "1 $(grep -c '^<!-- odi-file name=' $BK)" \
	"$(grep -c '^<!-- odi-files format=1 -->' $BK) $(sed -n 's/^<!-- odi-end files=\([0-9]*\) -->$/\1/p' $BK)"
# What tools/config-backup.sh of odi-oss takes for a whole backup.
: > $CF/xmlstore
curl -s -u "$AUTH" "$B/api/backup" > $CT/xml.xml
rm -f $CF/xmlstore
check "  and the download still ends on the last store" yes "$(awk '/^[ \t]*<Config[ >]/ { open++ }
     /^[ \t]*<\/Config>/ { close_++ }
     NF { last = $0 }
     END { sub(/^[ \t]+/, "", last); sub(/[ \t\r]+$/, "", last)
           exit !(open >= 2 && open == close_ && last == "</Config>") }' $CT/xml.xml && echo yes || echo no)"
# The extraction of docs/API.md, as written there.
( cd $CT/x && awk '/^<!-- odi-file name=/ { f = substr($3, 6); gsub("/", "_", f); next }
     /^-->/ { f = "" }
     f != "" { print > (f ".b64") }' $BK &&
  for f in *.b64; do base64 -d "$f" > "${f%.b64}" && rm "$f"; done )
for f in europa.data dropbear.d/ed25519 dropbear.d/authorized_keys odi.conf confd.auth; do
	check "  $f comes out of it byte for byte" yes "$(cmp -s $CF/$f "$CT/x/$(echo $f | tr / _)" && echo yes || echo no)"
done
# More files than a backup takes: the ones it is for still go in.
for i in $(seq 40); do : > $CF/stray$i; done
curl -s -u "$AUTH" "$B/api/backup" > $CT/many.xml
check "a backup takes 32 files and names the rest" "32 yes 1" \
	"$(grep -c '^<!-- odi-file name=' $CT/many.xml) $(grep -q 'reason=count -->' $CT/many.xml && echo yes || echo no) $(grep -c '^<!-- odi-end files=32 -->' $CT/many.xml)"
check "  and the keys, the calibration and the password are among them" 4 \
	"$(grep -cE '^<!-- odi-file name=(europa.data|dropbear.d/ed25519|dropbear.d/authorized_keys|confd.auth) ' $CT/many.xml)"
rm -f $CF/stray*
sum() { sha256sum "$1" | cut -d' ' -f1; }
put() {  # put <name> <file> [extra query] [curl args...]
	local n=$1 f=$2 q=${3:-}
	shift 2; [ $# -gt 0 ] && shift
	curl -s -u "$AUTH" -H 'Content-Type: application/octet-stream' --data-binary @"$f" \
		-w ' %{http_code}' "$@" "${CFU:-$B}/api/restore-file?name=$n&sha256=$(sum "$f")$q"
}
cp $CF/europa.data $CT/calib
cp $CF/dropbear.d/ed25519 $CT/hostkey
cp $CF/dropbear.d/authorized_keys $CT/keys
# Round trip: delete, write back, compare.
rm -rf $CF/europa.data $CF/dropbear.d
check "a calibration file needs the confirmation" 400 "$(put europa.data $CT/calib | awk '{print $NF}')"
check "  and is not written without it" no "$([ -e $CF/europa.data ] && echo yes || echo no)"
check "  with it, it is written" '{"ok":true,"changed":true} 200' "$(put europa.data $CT/calib '&confirm=calibration')"
check "  byte for byte, mode 600, no temporary file left" "yes 600 no" \
	"$(cmp -s $CT/calib $CF/europa.data && echo yes || echo no) $(stat -c %a $CF/europa.data) $([ -e $CF/europa.data.new ] && echo yes || echo no)"
check "  again, nothing to write" '{"ok":true,"changed":false} 200' "$(put europa.data $CT/calib '&confirm=calibration')"
check "the host key goes back, into a folder that was gone" '{"ok":true,"changed":true} 200' "$(put dropbear.d/ed25519 $CT/hostkey)"
check "  byte for byte, mode 600" "yes 600" "$(cmp -s $CT/hostkey $CF/dropbear.d/ed25519 && echo yes || echo no) $(stat -c %a $CF/dropbear.d/ed25519)"
check "  an encoded name works as well" 200 "$(put dropbear.d%2Fauthorized_keys $CT/keys | awk '{print $NF}')"
# Names: only the table, whatever is sent.
passwd_sum=$(sum /etc/passwd)
for n in confd.auth odi.conf lan-ip dropbear.off lastgood.xml unknown.bin ../passwd ..%2Fpasswd /etc/passwd %2Fetc%2Fpasswd \
	dropbear.d/../confd.auth europa.data%00x europa.data.new EUROPA.DATA ''; do
	check "name '$n' is refused" 400 "$(put "$n" $CT/keys '&confirm=calibration' | awk '{print $NF}')"
done
check "  and none of those wrote anything" "$passwd_sum $(sum /etc/config/confd.auth) no" \
	"$(sum /etc/passwd) $(sum $CT/x/confd.auth) $([ -e $CF/unknown.bin ] && echo yes || echo no)"
# Size, hash and content.
head -c 33000 /dev/urandom > $CT/huge
check "a file over the limit of its name is refused" 413 "$(put europa.data $CT/huge '&confirm=calibration' | awk '{print $NF}')"
head -c 84 /dev/urandom > $CT/junk
check "  a host key of the wrong size too" 413 "$(put dropbear.d/ed25519 $CT/junk | awk '{print $NF}')"
head -c 83 /dev/urandom > $CT/junk
check "  one of the right size and not a key" 400 "$(put dropbear.d/ed25519 $CT/junk | awk '{print $NF}')"
printf 'hello\n' > $CT/junk
check "  an identity snapshot that is none" 400 "$(put identity.orig $CT/junk | awk '{print $NF}')"
printf '*\n' > $CT/junk
check "  a host names file with a wildcard" 400 "$(put confd.hosts $CT/junk | awk '{print $NF}')"
for i in $(seq 17); do echo "h$i.example.net"; done > $CT/junk
check "  one with more names than the page takes" 400 "$(put confd.hosts $CT/junk | awk '{print $NF}')"
for i in $(seq 65); do echo "# $i"; done > $CT/junk
check "  one with more lines than the page reads" 400 "$(put confd.hosts $CT/junk | awk '{print $NF}')"
: > $CT/junk
check "  an empty calibration file" 400 "$(put europa.data $CT/junk '&confirm=calibration' | awk '{print $NF}')"
check "a wrong sha256 is refused" 400 "$(code -u "$AUTH" -H 'Content-Type: application/octet-stream' --data-binary @$CT/keys \
	"$B/api/restore-file?name=europa.data&confirm=calibration&sha256=$(sum $CT/calib)")"
check "  and a missing one" 400 "$(code -u "$AUTH" -X POST --data-binary @$CT/keys "$B/api/restore-file?name=confd.setup")"
check "  what was there stays" "yes yes" "$(cmp -s $CT/calib $CF/europa.data && echo yes || echo no) $(cmp -s $CT/hostkey $CF/dropbear.d/ed25519 && echo yes || echo no)"
# The guard of the backup, and the CSRF rule.
check "a restore needs the credential" 401 "$(code -X POST --data-binary @$CT/keys "$B/api/restore-file?name=confd.setup&sha256=$(sum $CT/keys)")"
check "  another origin is refused" 403 "$(put confd.setup $CT/keys '' -H 'Origin: http://evil.example' | awk 'END {print $NF}')"
check "  a GET writes nothing" 404 "$(code -u "$AUTH" "$B/api/restore-file?name=confd.setup")"
mv $CF/confd.auth $CT/auth.kept
check "  refused while the factory password is in force" 403 \
	"$(code -u admin:admin --data-binary @$CT/keys "$B/api/restore-file?name=confd.setup&sha256=$(sum $CT/keys)")"
mv $CT/auth.kept $CF/confd.auth
check "  none of those wrote the file" no "$([ -e $CF/confd.setup ] && echo yes || echo no)"
# A power cut. While the body is still coming nothing is on flash; one cut
# between the temporary file and the rename leaves a .new beside the old file.
head -c 3000 /dev/urandom > $CT/new
python3 - "$PORT" "$AUTH" "$CT/new" <<'CUT'
import base64, hashlib, socket, sys
port, auth, path = int(sys.argv[1]), sys.argv[2], sys.argv[3]
data = open(path, 'rb').read()
s = socket.create_connection(('127.0.0.1', port))
s.sendall(('POST /api/restore-file?name=europa.data&confirm=calibration&sha256=%s HTTP/1.1\r\n'
           'Host: 127.0.0.1\r\nAuthorization: Basic %s\r\nContent-Length: %d\r\n\r\n'
           % (hashlib.sha256(data).hexdigest(), base64.b64encode(auth.encode()).decode(), len(data))).encode())
s.sendall(data[:1500])
s.close()
CUT
check "a body cut half way leaves the old file and no temporary one" "200 yes no" \
	"$(code -u "$AUTH" "$B/api/schema") $(cmp -s $CT/calib $CF/europa.data && echo yes || echo no) $([ -e $CF/europa.data.new ] && echo yes || echo no)"
head -c 100 $CT/new > $CF/europa.data.new
curl -s -u "$AUTH" "$B/api/backup" > $BK
check "  a temporary file a cut left is not in the backup" no "$(has europa.data.new)"
check "  and the next write takes its place" "200 yes no" \
	"$(put europa.data $CT/new '&confirm=calibration' | awk '{print $NF}') $(cmp -s $CT/new $CF/europa.data && echo yes || echo no) $([ -e $CF/europa.data.new ] && echo yes || echo no)"
head -c 100 $CT/new > $CF/europa.data.new
check "  and goes away even when there is nothing to write" '{"ok":true,"changed":false} 200 no' \
	"$(put europa.data $CT/new '&confirm=calibration') $([ -e $CF/europa.data.new ] && echo yes || echo no)"
# The write fails: the temporary name cannot be made.
rm -rf $CF/europa.data.new; mkdir $CF/europa.data.new
check "a file that cannot be written answers 500" 500 "$(put europa.data $CT/calib '&confirm=calibration' | awk '{print $NF}')"
check "  and keeps the old one" yes "$(cmp -s $CT/new $CF/europa.data && echo yes || echo no)"
rmdir $CF/europa.data.new
# An empty file, as confd.setup is on a stick, and a folder in its place.
: > $CT/empty
mkdir $CF/confd.setup; chmod 644 $CF/confd.setup
check "a folder in the place of an empty file is not taken for it" 500 "$(put confd.setup $CT/empty | awk '{print $NF}')"
rmdir $CF/confd.setup
check "an empty switch file goes back" '{"ok":true,"changed":true} 200' "$(put confd.setup $CT/empty)"
check "  empty, mode 644" "0 644" "$(stat -c '%s %a' $CF/confd.setup | tr '\n' ' ' | sed 's/ $//')"
rm -f $CF/confd.setup
# The write stops part way: a file size limit of 1024 bytes on a second daemon.
( trap '' XFSZ; ulimit -f 1; exec qemu-mips-static "$BIN" $((PORT + 2)) "$HWMON" ) &
SMALL=$!
# And one that is told the partition has no room (the fourth argument).
qemu-mips-static "$BIN" $((PORT + 3)) "$HWMON" 600 full &
FULL=$!
trap 'kill $DAEMON $SMALL $FULL 2>/dev/null || true' EXIT
for p in 2 3; do
	for _ in $(seq 40); do
		[ "$(code "http://127.0.0.1:$((PORT + p))/login")" = 200 ] && break
		sleep 0.25
	done
done
CFU="http://127.0.0.1:$((PORT + 2))"
check "a write that stops part way answers 500" 500 "$(put europa.data $CT/calib '&confirm=calibration' | awk '{print $NF}')"
check "  keeps the old file and leaves no temporary one" "yes no" \
	"$(cmp -s $CT/new $CF/europa.data && echo yes || echo no) $([ -e $CF/europa.data.new ] && echo yes || echo no)"
CFU="http://127.0.0.1:$((PORT + 3))"
check "with no free space the write is refused" 507 "$(put europa.data $CT/calib '&confirm=calibration' | awk '{print $NF}')"
check "  and keeps the old file" "yes no" \
	"$(cmp -s $CT/new $CF/europa.data && echo yes || echo no) $([ -e $CF/europa.data.new ] && echo yes || echo no)"
unset CFU
kill $SMALL $FULL 2>/dev/null || true
trap 'kill $DAEMON 2>/dev/null || true' EXIT
rm -f $CF/crash-log.gz $CF/crash-log.saved
rm -f $CF/europa.data $CF/big.bin "$CF/two words" $CF/odi.conf $CF/lastgood.xml $CF/boot-count $CF/identity.orig.tmp.12 $CF/link.data
rm -f "$MARK"
[ $had_seed = yes ] || rm -rf $CF/seedrng
rm -rf $CF/dropbear.d
[ $had_dir = yes ] && cp -a $CT/dropbear.d.kept $CF/dropbear.d
rm -rf $CT

echo "== diagnostics bundle"
# /api/diag runs the image /etc/scripts/diag-bundle.sh and streams the file it
# names. The real script is odi-oss; this stub stands in for its contract:
# argv[1] is the output path, exit 0 means the file is there. Its mode comes
# from a file because confd hands a child no environment.
check "no bundle script answers 501" 501 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/diag")"
mkdir -p /tmp/diag-src/odi-diag
echo "stub bundle" > /tmp/diag-src/odi-diag/MANIFEST.txt
tar -czf /tmp/diag-stub.tar.gz -C /tmp/diag-src odi-diag
cat > /etc/scripts/diag-bundle.sh <<'STUB'
#!/bin/sh
case "$(cat /tmp/diag-stub.mode 2>/dev/null)" in
fail) echo "diag-bundle: the bundle came to 3000000 bytes, over BUNDLE_MAX" >&2; exit 1 ;;
slow) sleep 62 ;;
esac
cp /tmp/diag-stub.tar.gz "$1" && echo "$1"
STUB
chmod +x /etc/scripts/diag-bundle.sh
echo ok > /tmp/diag-stub.mode
check "the bundle needs the credential" 401 \
	"$(code "http://127.0.0.1:$PORT/api/diag")"
hdr=$(curl -s -u "$AUTH" -D - -o /tmp/diag-got.tar.gz "http://127.0.0.1:$PORT/api/diag")
check "the bundle is served as a download" yes \
	"$(err "$hdr" 'Content-Disposition: attachment; filename="odi-diag.tar.gz"')"
check "the bundle is gzip" yes "$(err "$hdr" 'Content-Type: application/gzip')"
check "the bundle arrives byte for byte" "$(md5sum < /tmp/diag-stub.tar.gz)" \
	"$(md5sum < /tmp/diag-got.tar.gz)"
check "the bundle file is removed after serving" gone \
	"$([ -e /tmp/odi-diag.tar.gz ] && echo present || echo gone)"
echo fail > /tmp/diag-stub.mode
check "a failed bundle answers 500" 500 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/diag")"
check "a failed bundle says why" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/diag")" 'over BUNDLE_MAX')"
# A bundle that takes 62 s, longer than the old 60 s bound: odi-oss#641 measured
# 65 s on a stick. confd must wait for it and serve it, not answer 500.
echo slow > /tmp/diag-stub.mode
check "a bundle that takes 62 s is waited for and served" 200 \
	"$(curl -s -m 150 -u "$AUTH" -o /tmp/diag-got.tar.gz -w '%{http_code}' "http://127.0.0.1:$PORT/api/diag")"
check "and arrives byte for byte" "$(md5sum < /tmp/diag-stub.tar.gz)" \
	"$(md5sum < /tmp/diag-got.tar.gz)"
rm -f /etc/scripts/diag-bundle.sh /tmp/diag-stub.mode /tmp/diag-stub.tar.gz /tmp/diag-got.tar.gz
rm -rf /tmp/diag-src

check "the OMCI feature bits are served" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/features")" '"feature":"ignore_conn_uniNode_check"')"
check "the build id is reported" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"confd":')"
# No /proc/mtd here, so neither slot can be read: each must come back empty,
# never guessed, and the object must still be valid JSON around it.
check "the path confd was started from is reported" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"exe":"build/confd"')"
check "an unreadable slot is reported empty, not guessed" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"slots":{"0":{},"1":{}}')"

echo "== firmware upload"
# The point of this route is that a 3 MB body reaches a file through a 16 KB
# request buffer. So the check uses a REAL multi-megabyte body and compares
# hashes end to end -- a small one would pass whether the streaming loop works or
# the whole thing still fits in one read.
# A real tar, not random bytes: the daemon looks for the ustar header and
# refuses anything else. One 3 MB member of random data gives a multi-megabyte
# body whose hash can be compared end to end.
mkdir -p /tmp/payload.d
dd if=/dev/urandom of=/tmp/payload.d/payload bs=1024 count=3072 2>/dev/null
tar -cf /tmp/fake.tar -C /tmp/payload.d payload
rm -rf /tmp/payload.d
FAKE_BYTES=$(wc -c < /tmp/fake.tar | tr -d ' ')
# A small one for the checks that only need an upload to succeed.
mkdir -p /tmp/small.d
echo small > /tmp/small.d/small
tar -cf /tmp/small.tar -C /tmp/small.d small
rm -rf /tmp/small.d
SMALL_BYTES=$(wc -c < /tmp/small.tar | tr -d ' ')
LOCAL_SHA=$(sha256sum /tmp/fake.tar | cut -d" " -f1)
UP=$(curl -s -u "$AUTH" -X POST --data-binary @/tmp/fake.tar \
	-H 'Content-Type: application/octet-stream' \
	"http://127.0.0.1:$PORT/api/upload")
check "a 3 MB image uploads" yes "$(err "$UP" '"ok":true')"
check "every byte arrives" yes "$(err "$UP" "\"bytes\":$FAKE_BYTES")"
check "and the file on disk is byte-identical" "$LOCAL_SHA" \
	"$(sha256sum /tmp/img.upload.tar 2>/dev/null | cut -d' ' -f1)"
check "the daemon reports that same hash" yes "$(err "$UP" "$LOCAL_SHA")"

# The guard is on the DECLARED length, tested before the file is opened and
# before a byte of body is read -- so /tmp cannot be filled by an upload that
# announces itself as too big for it.
#
# Declared 20 MB, body sixteen bytes. Sending a real oversized body instead
# made this flaky rather than wrong: the daemon rejects on the header and
# closes while curl is still sending, so curl is reset mid-send and reports 000
# instead of reading the 413. Separating the header from the body is what makes
# the check test the guard rather than the timing.
printf 'not an image at ' > /tmp/lie.bin
check "an upload declaring more than the limit is refused" 413 \
	"$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" -X POST \
	   -H 'Content-Length: 20000000' -H 'Content-Type: application/octet-stream' \
	   --data-binary @/tmp/lie.bin "http://127.0.0.1:$PORT/api/upload")"
check "and it wrote nothing" no \
	"$([ -f /tmp/img.upload.tar ] && [ "$(wc -c < /tmp/img.upload.tar)" -lt "$FAKE_BYTES" ] && echo yes || echo no)"
rm -f /tmp/lie.bin
check "an empty upload is refused" 413 \
	"$(code -u "$AUTH" -X POST -H 'Content-Type: application/octet-stream' \
	   "http://127.0.0.1:$PORT/api/upload")"
check "an upload needs the credential" 401 \
	"$(code -X POST --data-binary @/tmp/fake.tar "http://127.0.0.1:$PORT/api/upload")"
check "a cross-origin upload is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST \
	   --data-binary @/tmp/fake.tar "http://127.0.0.1:$PORT/api/upload")"

# Every OTHER route must still refuse a body it cannot hold whole. read_request
# used to error on one itself; now it reports one, and this is what keeps that
# from quietly becoming a truncated config write.
#
# 20 KB, just over the 16 KB request buffer (src/buffers.h), not the 3 MB file:
# the daemon answers 413 and closes while the client is still sending, so with
# a large body curl is reset mid-send and never reads the status at all. That
# is correct of the server and useless as an assertion. 64 KB still lost that
# race on a CI runner (v1.0.2); 20 KB fits in the socket buffers, so the send
# finishes first, which tests the rule rather than TCP.
dd if=/dev/urandom of=/tmp/big.bin bs=1024 count=20 2>/dev/null
check "an oversized body on another route is still 413" 413 \
	"$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" -X POST \
	   --data-binary @/tmp/big.bin "http://127.0.0.1:$PORT/api/config")"
# And nothing was written from the part of it that did arrive.
check "and nothing from it was written" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/values")" '"LAN_IP_ADDR":"192.168.1.1"')"
rm -f /tmp/fake.tar /tmp/big.bin

# The daemon refuses to write the partition it is running, independently of
# whatever the page offers. The nv stub says sw_active=0.
check "writing the running partition is refused" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'action=write&partition=0' "http://127.0.0.1:$PORT/api/firmware")" 'that is the partition this stick is running')"
check "a bad partition is still refused" 400 \
	"$(code -u "$AUTH" -X POST -d 'action=write&partition=9' "http://127.0.0.1:$PORT/api/firmware")"

# A write names the image it means by the hash its upload answered. The 3 MB
# upload above is the one waiting; a write without its hash, or with another,
# is not what that page showed.
wr() { curl -s -u "$AUTH" -X POST -d "$1" "http://127.0.0.1:$PORT/api/firmware"; }
check "a write without the hash of the upload is refused" yes \
	"$(err "$(wr 'action=write&partition=1')" 'has changed since this page uploaded it')"
check "so is one with another hash" yes \
	"$(err "$(wr 'action=write&partition=1&sha256=0000000000000000000000000000000000000000000000000000000000000000')" 'has changed since this page uploaded it')"
# Past every check, a write reaches the starter (absent here), and only then
# does the answer carry its output.
gate() { case "$1" in '{"ok":'*',"output":"'*) echo passed ;; *) echo "refused: $1" ;; esac; }
check "the hash of the upload passes that check" passed \
	"$(gate "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")")"
# A partition cut out of a whole-flash file (image=slot) goes to the starter
# with --slot-image, under the same refusals; anything else is not an image kind.
printf '#!/bin/sh\necho "$*" > /tmp/starter.args\n' > /etc/scripts/fwu_starter.sh
chmod +x /etc/scripts/fwu_starter.sh
wr "action=write&partition=1&sha256=$LOCAL_SHA" >/dev/null
check "an ordinary write runs the starter without --slot-image" "1 /tmp/img.upload.tar" "$(cat /tmp/starter.args)"
wr "action=write&partition=1&sha256=$LOCAL_SHA&image=slot" >/dev/null
check "a slot restore runs it with --slot-image" "--slot-image 1 /tmp/img.upload.tar" "$(cat /tmp/starter.args)"
rm -f /tmp/starter.args
check "  never onto the running partition" yes \
	"$(err "$(wr "action=write&partition=0&sha256=$LOCAL_SHA&image=slot")" 'that is the partition this stick is running')"
check "  nor with a hash of nothing uploaded" yes \
	"$(err "$(wr "action=write&partition=1&image=slot")" 'has changed since this page uploaded it')"
echo 1 > /tmp/nv.tryactive
check "  nor onto an armed partition" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA&image=slot")" 'a trial of this partition is pending')"
rm -f /tmp/nv.tryactive
check "an unknown image kind is refused" 400 \
	"$(code -u "$AUTH" -X POST -d "action=write&partition=1&sha256=$LOCAL_SHA&image=flash" "http://127.0.0.1:$PORT/api/firmware")"
for bad in slot-and-more ""; do
	check "  as is image=$bad" 400 \
		"$(code -u "$AUTH" -X POST -d "action=write&partition=1&sha256=$LOCAL_SHA&image=$bad" "http://127.0.0.1:$PORT/api/firmware")"
done
check "  and none of these ran the starter" no "$([ -e /tmp/starter.args ] && echo yes || echo no)"
fwfw() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware"; }
check "an image without the flasher offers no slot restore" yes "$(err "$(fwfw)" '"slot_restore":false')"
: > /etc/scripts/fwu.sh
check "one with it does" yes "$(err "$(fwfw)" '"slot_restore":true')"
check "the slot file module is served" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/slotfile.js")"
rm -f /etc/scripts/fwu.sh /etc/scripts/fwu_starter.sh
echo 1 > /tmp/nv.tryactive
check "a partition with a pending trial is not written" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'a trial of this partition is pending')"
echo x > /tmp/nv.tryactive
check "an unreadable sw_tryactive is not taken for no trial" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'cannot tell whether a trial is pending')"
rm -f /tmp/nv.tryactive
touch /tmp/nv.noactive
check "an unreadable running partition refuses the write" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'cannot tell which partition this stick is running')"
rm -f /tmp/nv.noactive
# A trial runs partition 1, partition 0 is committed: that is the image a
# failed trial goes back to, and it is not written, whatever the fwu.sh of
# the upload would say.
echo 1 > /tmp/nv.active
check "during a trial the committed partition is not written" yes \
	"$(err "$(wr "action=write&partition=0&sha256=$LOCAL_SHA")" 'that is the committed partition')"
rm -f /tmp/nv.active
# Committed in the copy U-Boot uses, while the fallback copy still names
# partition 1: U-Boot boots that one if the winning copy is ever lost, and
# the trial banner says so. It is not written either.
echo 1 > /tmp/nv.fbcommit
check "a partition the fallback copy still commits to is not written" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment still commits to that partition')"
touch /tmp/nv.vendor
check "  a stock nv, without the fallback verb, does not stop the write" passed \
	"$(gate "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")")"
rm -f /tmp/nv.vendor
echo 0 > /tmp/nv.fbcommit
check "  nor does a fallback copy that agrees" passed \
	"$(gate "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")")"
# A fallback copy nv could not read in full, or an nv that does not answer in
# time, is no knowing what that copy commits to: not "no second copy".
touch /tmp/nv.fbunread
check "  a fallback copy that could not be read stops the write" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
check "  and the page is told so" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback_unsure":true,"slots":')"
rm -f /tmp/nv.fbunread
# Only the known answers say there is no second copy: any other failure is
# no knowing too, not a write let through.
touch /tmp/nv.fbcrash
check "  so does an nv failure with words of its own" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
check "  and the page is told so" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback_unsure":true,"slots":')"
rm -f /tmp/nv.fbcrash
# The status is what counts, not the words: the line for no valid second
# copy with exit 3, or any status but 1, or from an nv killed after it, is no
# knowing. With exit 1 it is the known answer, and the write goes ahead.
for fbrc in 3 2; do
	echo "$fbrc" > /tmp/nv.fbline
	check "  so does the line for no second copy with exit $fbrc" yes \
		"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
done
echo 1 > /tmp/nv.fbline
check "  that line with exit 1 does not stop the write" passed \
	"$(gate "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")")"
rm -f /tmp/nv.fbline
touch /tmp/nv.fbkill
check "  an nv killed after that line stops the write" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
check "  and the page is told so" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback_unsure":true,"slots":')"
rm -f /tmp/nv.fbkill
touch /tmp/nv.fbjunk
check "  an exit 0 with words that are not the key stops the write" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
check "  and the page is told so" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{},"fallback_unsure":true,"slots":')"
rm -f /tmp/nv.fbjunk
# The line of the key must name slot 0 or 1 and be all there is: an empty or
# other value, a second line, or a NUL in the answer is no knowing either.
for fbv in x ''; do
	printf '%s\n' "$fbv" > /tmp/nv.fbcommit
	check "  a fallback sw_commit of '$fbv' stops the write" yes \
		"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
	check "  and the page is told so" yes \
		"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{},"fallback_unsure":true,"slots":')"
done
echo 0 > /tmp/nv.fbcommit
printf 'sw_commit=0\nsw_commit=0\n' > /tmp/nv.fbraw
check "  two sw_commit lines stop the write" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
printf 'sw_commit=0\n\000\n' > /tmp/nv.fbraw
check "  so does a NUL after the line" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
printf 'Fallback environment: 2\nsw_commit=0\nsw_commit=1\n\n' > /tmp/nv.fbraw
check "  a dump with two sw_commit lines is unsure" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{},"fallback_unsure":true,"slots":')"
printf 'sw_commit=0\n' > /tmp/nv.fbraw
check "  so is a dump without the header line" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{},"fallback_unsure":true,"slots":')"
# The whole shape odi-oss nv prints: the header, name=value lines, one empty
# line to end it. A header alone, a line that is no pair or a dump without
# the empty line is not that.
for fbd in 'Fallback environment: 2\n' 'Fallback environment: 2\nsw_commit=0\njunk\n\n' \
	   'Fallback environment: 2\nsw_commit=0\n' 'Fallback environment: 2\nsw_commit=0\n\nmore\n'; do
	printf "$fbd" > /tmp/nv.fbraw
	check "  so is the dump '$fbd'" yes \
		"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{},"fallback_unsure":true,"slots":')"
done
# The line for no valid second copy is exact: bytes after a NUL behind it
# make it another answer.
printf 'nv: no valid second copy of the environment\n\000x' > /tmp/nv.fbraw
echo 1 > /tmp/nv.fbrawrc
check "  the no-copy line with bytes after a NUL stops the write" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
check "  and the page is told so" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{},"fallback_unsure":true,"slots":')"
rm -f /tmp/nv.fbrawrc
# A copy that does not set sw_commit: odi-oss nv prints nothing and exits 0.
: > /tmp/nv.fbraw
check "  a fallback copy without sw_commit does not stop the write" passed \
	"$(gate "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")")"
printf 'Fallback environment: 2\nsw_active=0\n\n' > /tmp/nv.fbraw
check "  nor flag the page" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{"sw_active":"0"},"fallback_unsure":false,"slots":')"
rm -f /tmp/nv.fbraw
# A dump of more than 4 KB is read whole, sw_commit after the padding
# included. One that fills the buffer may have lost sw_commit: the page
# offers no write on it.
touch /tmp/nv.fbbig
check "  a fallback dump of 5.5 KB is read whole" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{"sw_commit":"0"},"fallback_unsure":false,"slots":')"
rm -f /tmp/nv.fbbig
touch /tmp/nv.fbhuge
check "  a fallback dump that fills the buffer is unsure" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback_unsure":true,"slots":')"
rm -f /tmp/nv.fbhuge
touch /tmp/nv.fbhang
check "  so does an nv that does not answer for it in time" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'the fallback copy of the U-Boot environment could not be read; nothing was written')"
rm -f /tmp/nv.fbhang
check "  and a readable one is not flagged" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"fallback":{"sw_commit":"0"},"fallback_unsure":false,"slots":')"
rm -f /tmp/nv.fbcommit
echo x > /tmp/nv.commit
check "an unreadable sw_commit refuses the write" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'cannot tell which partition is committed')"
rm -f /tmp/nv.commit
echo sw_commit > /tmp/nv.getfail
check "so does a sw_commit from an nv that then fails" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'cannot tell which partition is committed')"
rm -f /tmp/nv.getfail
echo 1 > /tmp/nv.getfail
check "so does a sw_active from an nv that then fails" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'cannot tell which partition this stick is running')"
check "and the page shows no environment from it" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"env":{},"fallback":')"
rm -f /tmp/nv.getfail
# An environment of more than 4 KB is shown whole, its sw_* lines after the
# padding included; one that fills the buffer is not shown in part, not even
# the sw_active before the padding.
echo 120 > /tmp/nv.pad
check "an nv getenv dump of 5.5 KB is shown whole" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"env":{"sw_active":"0","sw_commit":"0","sw_tryactive":"2","sw_version0":"a","sw_version1":"b"},"fallback":')"
echo 200 > /tmp/nv.pad
check "one that fills the buffer is not shown in part" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"env":{},"fallback":')"
rm -f /tmp/nv.pad
echo 1 > /tmp/nv.getfail
echo sw_tryactive > /tmp/nv.getfail
check "a sw_tryactive from an nv that then fails is not taken" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'cannot tell whether a trial is pending')"
rm -f /tmp/nv.getfail
# The upload has a name only confd creates. An image copied over ssh goes to
# /tmp/img.tar and does not touch it, even while that copy is still running.
printf 'something else' > /tmp/img.tar
check "an ssh copy does not change the image a write hashes" passed \
	"$(gate "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")")"
check "and the upload is still the uploaded bytes" "$LOCAL_SHA" \
	"$(sha256sum /tmp/img.upload.tar | cut -d' ' -f1)"
# Changed in place anyway (root can), the file is hashed again and refused.
printf 'something else' > /tmp/img.upload.tar
check "a file changed after the upload is not written" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'no longer the image this page uploaded')"
check "and the old hash no longer passes" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'upload the image again')"
# A new upload replaces the hash the write must name.
UP2=$(curl -s -u "$AUTH" -X POST --data-binary @/tmp/small.tar \
	-H 'Content-Type: application/octet-stream' "http://127.0.0.1:$PORT/api/upload")
check "after a second upload the first hash is refused" yes \
	"$(err "$(wr "action=write&partition=1&sha256=$LOCAL_SHA")" 'has changed since this page uploaded it')"
check "and the second one's hash is accepted" passed \
	"$(gate "$(wr "action=write&partition=1&sha256=$(sha256sum /tmp/small.tar | cut -d' ' -f1)")")"
check "the second upload answered that hash" yes "$(err "$UP2" "$(sha256sum /tmp/small.tar | cut -d' ' -f1)")"
check "and an upload removes an ssh copy, as /tmp is RAM" no "$([ -e /tmp/img.tar ] && echo yes || echo no)"

# Commit. It is `nv commit <slot>` (both environment copies, read back, refused
# for a slot that is not running), never a plain setenv of sw_commit, and the
# slot state the exporter and the banner read is rewritten afterwards.
echo "== commit"
fw() { curl -s -u "$AUTH" -X POST -d "$1" "http://127.0.0.1:$PORT/api/firmware"; }
yn() { case "$1" in *"$2"*) echo yes ;; *) echo no ;; esac; }
rm -f /tmp/nv.calls /tmp/slot-state.calls /tmp/nv.refuse /tmp/nv.vendor /tmp/slot-state.fail
r=$(fw 'action=commit&partition=0')
check "a commit succeeds" yes "$(err "$r" '"ok":true')"
check "and says the slot state was refreshed" yes "$(err "$r" '"refreshed":true')"
check "through nv commit" yes "$(grep -qx 'commit 0' /tmp/nv.calls && echo yes || echo no)"
check "not a one-copy setenv" no "$(yn "$(cat /tmp/nv.calls)" 'setenv sw_commit')"
check "and slot-state.sh ran after it" 1 "$(wc -l < /tmp/slot-state.calls | tr -d ' ')"
touch /tmp/slot-state.fail
check "a failed refresh is reported, the commit still stands" yes \
	"$(err "$(fw 'action=commit&partition=0')" '"ok":true,"note":"committed","refreshed":false')"
rm -f /tmp/slot-state.fail /tmp/slot-state.calls
touch /tmp/nv.refuse
r=$(fw 'action=commit&partition=0')
check "a refusal by nv is an error with nv's reason" yes "$(err "$r" '"ok":false,"error":"commit 0: that is not the slot this kernel was booted from')"
check "and slot-state.sh is not run for it" no "$(test -e /tmp/slot-state.calls && echo yes || echo no)"
rm -f /tmp/nv.refuse /tmp/nv.calls
# Only the running partition is committed (the stub runs 0), on every path.
r=$(fw 'action=commit&partition=1')
check "the other partition is refused" yes "$(err "$r" '"ok":false,"error":"only the running partition can be committed, and partition 1 is not')"
check "and nv was not asked to commit or set anything" no "$(test -e /tmp/nv.calls && grep -qE 'commit|setenv' /tmp/nv.calls && echo yes || echo no)"
echo 1 > /tmp/nv.active
check "the other partition is accepted once it is the running one" yes "$(err "$(fw 'action=commit&partition=1')" '"ok":true,"note":"committed"')"
check "through nv commit 1" yes "$(grep -qx 'commit 1' /tmp/nv.calls && echo yes || echo no)"
rm -f /tmp/nv.active /tmp/nv.calls /tmp/slot-state.calls
touch /tmp/nv.noactive
r=$(fw 'action=commit&partition=0')
check "an unreadable running partition refuses the commit" yes "$(err "$r" 'cannot tell which partition this stick is running')"
check "and nv was not asked to commit or set anything" no "$(test -e /tmp/nv.calls && grep -qE 'commit|setenv' /tmp/nv.calls && echo yes || echo no)"
rm -f /tmp/nv.noactive /tmp/nv.calls
touch /tmp/nv.vendor
r=$(fw 'action=commit&partition=1')
check "the stock nv fallback refuses the other partition too" yes "$(err "$r" 'only the running partition can be committed')"
check "and never ran setenv sw_commit" no "$(test -e /tmp/nv.calls && grep -q 'setenv sw_commit' /tmp/nv.calls && echo yes || echo no)"
rm -f /tmp/nv.calls
r=$(fw 'action=commit&partition=0')
check "the stock nv has no commit verb: one-copy setenv, and it says so" yes "$(err "$r" 'one environment copy')"
check "that setenv is what ran" yes "$(err "$(cat /tmp/nv.calls)" 'setenv sw_commit 0')"
rm -f /tmp/nv.vendor /tmp/nv.calls /tmp/slot-state.calls
touch /tmp/nv.crash
r=$(fw 'action=commit&partition=0')
check "an nv that fails without its usage text is a failed commit" yes "$(err "$r" '"ok":false,"error":"nv commit failed"')"
check "and no one-copy setenv is tried for it" no "$(test -e /tmp/nv.calls && grep -q 'setenv sw_commit' /tmp/nv.calls && echo yes || echo no)"
rm -f /tmp/nv.crash /tmp/nv.calls /tmp/slot-state.calls
check "a bad partition is refused before nv is asked" 400 \
	"$(code -u "$AUTH" -X POST -d 'action=commit&partition=9' "http://127.0.0.1:$PORT/api/firmware")"
check "and nv was not run" no "$(test -e /tmp/nv.calls && echo yes || echo no)"

# Try. A slot is armed only when its kernel partition holds a uImage the
# bootloader would boot (src/uimage.h); here there is no /proc/mtd partition
# named k0 or k1, so both are refused, and nv is never asked to write
# sw_tryactive. The CRC logic itself is scripts/uimage-test.sh.
echo "== try"
rm -f /tmp/nv.calls
r=$(fw 'action=try&partition=1')
check "a trial of a slot with no bootable kernel is refused" yes "$(err "$r" '"ok":false,"error":"partition 1 does not hold a kernel the bootloader would boot')"
check "and nv was not asked to arm it" no "$(test -e /tmp/nv.calls && grep -q 'sw_tryactive' /tmp/nv.calls && echo yes || echo no)"
check "a bad partition is refused before anything is read" 400 \
	"$(code -u "$AUTH" -X POST -d 'action=try&partition=9' "http://127.0.0.1:$PORT/api/firmware")"
rm -f /tmp/nv.calls

# Cancel. Only a trial that is pending, and only by setting sw_tryactive back
# to 2, U-Boot's "no trial".
echo "== cancel"
r=$(fw 'action=cancel&partition=1')
check "cancelling with no trial pending is refused" yes "$(err "$r" 'no trial of partition 1 is pending')"
check "and nv was not asked to write" no "$(test -e /tmp/nv.calls && grep -q setenv /tmp/nv.calls && echo yes || echo no)"
echo 1 > /tmp/nv.tryactive
check "a trial of the other partition is not this one" yes "$(err "$(fw 'action=cancel&partition=0')" 'no trial of partition 0 is pending')"
r=$(fw 'action=cancel&partition=1')
check "a pending trial is cancelled" yes "$(err "$r" '"ok":true,"note":"cancelled"')"
check "with nv setenv sw_tryactive 2" yes "$(grep -qx 'setenv sw_tryactive 2' /tmp/nv.calls && echo yes || echo no)"
check "a bad partition is refused" 400 \
	"$(code -u "$AUTH" -X POST -d 'action=cancel&partition=9' "http://127.0.0.1:$PORT/api/firmware")"
rm -f /tmp/nv.tryactive /tmp/nv.calls

# A background write, as odi-oss fwu_starter.sh leaves it: the state and the
# log are reported so the page can follow it.
sleep 300 &
LIVE1=$!
printf 'running %s 1\n' "$LIVE1" > /tmp/fwu.state
printf 'fwu: slot 1 -> kernel /dev/mtd6\nfwu: erasing /dev/mtd6\n' > /tmp/fwu.log
check "a running write is reported" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" "\"write\":{\"state\":\"running\",\"pid\":\"$LIVE1\",\"slot\":\"1\",\"rc\":\"\"")"
check "with the end of its log" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" 'erasing /dev/mtd6')"
kill "$LIVE1" 2>/dev/null || true
wait "$LIVE1" 2>/dev/null || true
printf 'failed 4242 1 3\n' > /tmp/fwu.state
check "and a failed one with its exit code" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"state":"failed","pid":"4242","slot":"1","rc":"3"')"
# The pid in the state file is the supervising shell of fwu_starter.sh; what
# every process of a write shares is the writer lock (/tmp/fwu.state.lock, fd 9,
# inherited). A write is running while that pid is alive OR the lock is held.
# The lock is held here by a helper process, as fwu.sh would hold it after its
# supervisor was killed. The reboot is only posted where it is refused: an
# accepted one would reboot the machine this runs on.
FLOCKER=
holdlock() {
	: >> /tmp/fwu.state.lock
	if python3 -c 'import fcntl' 2>/dev/null; then
		python3 -c 'import fcntl,time
f = open("/tmp/fwu.state.lock", "a")
fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
time.sleep(300)' &
	else
		flock -x /tmp/fwu.state.lock sleep 299 &
	fi
	FLOCKER=$!
	sleep 1
}
freelock() {
	if [ -n "$FLOCKER" ]; then
		kill "$FLOCKER" 2>/dev/null || true
		wait "$FLOCKER" 2>/dev/null || true
	fi
	FLOCKER=
}
fwget() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware"; }
sleep 0.1 &
DEAD=$!
wait "$DEAD" 2>/dev/null || true
rm -f /tmp/fwu.state.lock

# No lock file (an older image): the pid alone decides. A dead one with no
# recorded result is unknown, not failed: a --foreground write leaves exactly
# this behind when it finishes, and a killed supervisor may have left a writer.
printf 'running %s 1\n' "$DEAD" > /tmp/fwu.state
r=$(fwget)
check "a running state, dead pid, no lock: not reported as running" no "$(yn "$r" '"state":"running"')"
check "and not as failed" no "$(yn "$r" '"state":"failed"')"
check "but as unknown, with its slot and no exit code" yes "$(err "$r" "\"state\":\"unknown\",\"pid\":\"$DEAD\",\"slot\":\"1\",\"rc\":\"\"")"
# The result was recorded after all: it is what is reported.
printf 'ok %s 1\n' "$DEAD" > /tmp/fwu.state
check "an ok state with a dead pid is reported as ok" yes "$(err "$(fwget)" "\"state\":\"ok\",\"pid\":\"$DEAD\"")"

# The pid is gone but the lock is held: the writer is still at work.
printf 'running %s 1\n' "$DEAD" > /tmp/fwu.state
holdlock
r=$(fwget)
check "dead pid, lock held: still reported as running" yes "$(err "$r" '"state":"running"')"
check "a reboot is refused" 409 "$(code -u "$AUTH" -X POST -d 'action=reboot&partition=' "$U/api/firmware")"
check "and an upload is refused" 409 "$(code -u "$AUTH" -X POST --data-binary 'x' "$U/api/upload")"
check "and so is a try, which would arm the old kernel" 409 "$(code -u "$AUTH" -X POST -d 'action=try&partition=1' "$U/api/firmware")"
freelock
check "the lock freed, the same state is unknown" yes "$(err "$(fwget)" '"state":"unknown"')"
check "and the lock probe took nothing: it can be taken again" yes \
	"$(holdlock; if kill -0 "$FLOCKER" 2>/dev/null; then echo yes; else echo no; fi; freelock)"
sleep 300 &
LIVE2=$!
printf 'running %s 1\n' "$LIVE2" > /tmp/fwu.state
check "and one with a live writer still is running" yes \
	"$(err "$(fwget)" '"state":"running"')"
kill "$LIVE2" 2>/dev/null || true
wait "$LIVE2" 2>/dev/null || true
rm -f /tmp/fwu.state.lock
rm -f /tmp/fwu.state /tmp/fwu.log
check "no state file, no write field" no \
	"$(case "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" in *'"write"'*) echo yes ;; *) echo no ;; esac)"

echo "== applying"
# /etc/scripts/apply.sh does the work on odi-oss; the stub echoes what it was
# asked, so the argv the route builds is what is checked.
cat > /etc/scripts/apply.sh <<'APPLY'
#!/bin/sh
# An apply.sh older than omci-live stops at its usage line, doing nothing.
if [ "$1" = omci-live ] && [ -f /tmp/apply-old ]; then
	echo "usage: $0 network|omci [--confirm|--revert] [seconds]|syslog|ntp|dns|igmp|sfp|pause|mcast|mgmt-vlan|tz" >&2
	exit 1
fi
echo "apply.sh: $*"
case "$1" in omci|omci-live) [ -f /tmp/apply-fail ] && exit 1 ;; esac
[ "$1" = omci-live ] && [ -f /tmp/apply-defer ] && exit 3
case "$1" in omci|omci-live) [ -f /tmp/apply-rereg ] && exit 4 ;; esac
exit 0
APPLY
chmod +x /etc/scripts/apply.sh
check "apply network runs apply.sh network" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=network' "http://127.0.0.1:$PORT/api/apply")" '"ok":true,"applied":true,"output":"apply.sh: network')"
check "apply omci runs apply.sh omci" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: omci')"
check "apply syslog runs apply.sh syslog" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=syslog' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: syslog')"
check "apply ntp runs apply.sh ntp" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=ntp' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: ntp')"
check "apply igmp runs apply.sh igmp" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=igmp' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: igmp')"
check "apply sfp runs apply.sh sfp" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=sfp' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: sfp')"
check "apply dns runs apply.sh dns" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=dns' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: dns')"
check "apply tz runs apply.sh tz" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=tz' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: tz')"
check "apply pause runs apply.sh pause" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=pause' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: pause')"
check "apply mcast runs apply.sh mcast" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=mcast' "http://127.0.0.1:$PORT/api/apply")" 'apply.sh: mcast')"
check "apply mgmt-vlan runs apply.sh mgmt-vlan" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=mgmt-vlan' "http://127.0.0.1:$PORT/api/apply")" '"ok":true,"applied":true,"output":"apply.sh: mgmt-vlan')"
# omci-live, what the page sends after a save of VLAN keys alone: apply.sh
# omci-live, and exit 3 (an identity change waiting, nothing applied) is
# deferred, not a plain failure. It is an action of its own, so a confd
# older than the page refuses it instead of running the full apply.
check "apply omci-live runs apply.sh omci-live" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci-live' "http://127.0.0.1:$PORT/api/apply")" '"ok":true,"applied":true,"output":"apply.sh: omci-live\u000a"')"
check "no what is still the full apply" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'x=1' "http://127.0.0.1:$PORT/api/apply")" '"output":"apply.sh: omci\u000a"')"
check "  and so is an empty one" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=' "http://127.0.0.1:$PORT/api/apply")" '"output":"apply.sh: omci\u000a"')"
# A what that does not decode, or a field name before it that does not, is
# not "no what": that would be the full apply.
long=$(printf '%070d' 0)
for bad in 'what=%zz' "what=$(printf '%020d' 0)" "$long=1&what=omci-live" '%zz=1&what=omci-live'; do
	check "an apply with $(printf '%.24s' "$bad") is refused" 400 \
		"$(code -u "$AUTH" -X POST -d "$bad" "http://127.0.0.1:$PORT/api/apply")"
done
touch /tmp/apply-defer
check "a deferred live apply says so" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci-live' "http://127.0.0.1:$PORT/api/apply")" '"ok":false,"applied":false,"deferred":true,')"
check "  and a plain apply is not deferred" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci' "http://127.0.0.1:$PORT/api/apply")" '"ok":true,"applied":true,"output":"apply.sh: omci\u000a"')"
rm -f /tmp/apply-defer
# After a reload that left the ONU off the line, omci-live re-registers it
# all the same, and apply.sh says so with exit 4: applied, not a failure.
touch /tmp/apply-rereg
check "a live apply that re-registered says so" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci-live' "http://127.0.0.1:$PORT/api/apply")" '"ok":true,"applied":true,"reregistered":true,')"
# apply.sh omci never exits 4; one that did is a failure, not a flag.
check "  and exit 4 from a plain apply is a failure, with no such flag" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci' "http://127.0.0.1:$PORT/api/apply")" '"ok":false,"applied":false,"output":"apply.sh: omci\u000a"')"
rm -f /tmp/apply-rereg
touch /tmp/apply-old
check "an apply.sh without omci-live is unsupported, nothing applied" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci-live' "http://127.0.0.1:$PORT/api/apply")" '"ok":false,"applied":false,"unsupported":true,"output":"usage: ')"
rm -f /tmp/apply-old
touch /tmp/apply-fail
check "a failing apply is reported as not applied" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci' "http://127.0.0.1:$PORT/api/apply")" '"ok":false')"
check "  and a failing live apply is a failure, not unsupported" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci-live' "http://127.0.0.1:$PORT/api/apply")" '"ok":false,"applied":false,"output":"apply.sh: omci-live')"
rm -f /tmp/apply-fail
check "an unknown action is refused" 400 \
	"$(code -u "$AUTH" -X POST -d 'what=reboot' "http://127.0.0.1:$PORT/api/apply")"
check "applying needs the credential" 401 \
	"$(code -X POST -d 'what=omci' "http://127.0.0.1:$PORT/api/apply")"
check "a cross-origin apply is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST -d 'what=omci' "http://127.0.0.1:$PORT/api/apply")"
rm -f /etc/scripts/apply.sh
# Without apply.sh, omci restarts omci_app through /etc/runomci.sh: a live
# apply must not get there.
printf '#!/bin/sh\ntouch /tmp/runomci-ran\n' > /etc/runomci.sh
chmod +x /etc/runomci.sh
rm -f /tmp/runomci-ran
check "without apply.sh a live apply is unsupported" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=omci-live' "http://127.0.0.1:$PORT/api/apply")" '"ok":false,"applied":false,"unsupported":true,')"
check "  and omci_app was not restarted" no "$([ -e /tmp/runomci-ran ] && echo yes || echo no)"
rm -f /etc/runomci.sh /tmp/runomci-ran
check "without apply.sh the network action is refused" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=network' "http://127.0.0.1:$PORT/api/apply")" 'reboot to apply')"

check "without apply.sh the syslog action is refused, not turned into an omci restart" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'what=syslog' "http://127.0.0.1:$PORT/api/apply")" 'reboot to apply')"

echo "== switch files"
check "the ONU identity switch starts off" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"switches":{"omci-identity.on":false,"confd.setup":false,"update-check.off":false,"login-pon-state.on":false}')"
check "it can be turned on" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'name=omci-identity.on&on=1' "http://127.0.0.1:$PORT/api/switch")" '"ok":true,"on":true')"
check "which creates the file" yes "$([ -f /etc/config/omci-identity.on ] && echo yes)"
check "and is reported" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"switches":{"omci-identity.on":true,"confd.setup":false,"update-check.off":false,"login-pon-state.on":false}')"
check "the backup records the identity switch as on" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")" '<!-- odi-switch omci-identity.on=on -->')"
check "  as a comment, not a Value element" 0 \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/backup" | grep -c 'Value Name="omci-identity')"
check "  and the header says what the file does not hold" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")" 'Does not hold: the bootloader, the firmware')"
check "and off again" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'name=omci-identity.on&on=0' "http://127.0.0.1:$PORT/api/switch")" '"ok":true,"on":false')"
check "which removes it" no "$([ -f /etc/config/omci-identity.on ] && echo yes || echo no)"
check "the backup records the identity switch as off" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/backup")" '<!-- odi-switch omci-identity.on=off -->')"
for bad in 'name=confd.auth&on=0' 'name=../confd.auth&on=0' 'name=omci-identity.on&on=2' 'name=omci-identity.on'; do
	check "switch refuses $bad" 400 \
		"$(code -u "$AUTH" -X POST -d "$bad" "http://127.0.0.1:$PORT/api/switch")"
done
check "the credential file survived every refusal" yes "$([ -f /etc/config/confd.auth ] && echo yes)"

# The two development files, plain reads in /api/firmware: confirm-arp is the
# address (absent without the file, "" when it holds none), breadcrumbs.on is
# true only when present. Nothing from the file reaches the JSON but a valid
# dotted address.
echo "== development files"
fwj() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware"; }
rm -f /etc/config/confirm-arp /etc/config/breadcrumbs.on
check "no dev_confirm_arp without the file" no "$(yn "$(fwj)" 'dev_confirm_arp')"
check "no dev_breadcrumbs without the file" no "$(yn "$(fwj)" 'dev_breadcrumbs')"
echo 192.168.1.2 > /etc/config/confirm-arp
check "confirm-arp reports its address" yes "$(err "$(fwj)" '"dev_confirm_arp":"192.168.1.2"')"
printf '  10.0.0.254 \n\n' > /etc/config/confirm-arp
check "blanks around the address are dropped" yes "$(err "$(fwj)" '"dev_confirm_arp":"10.0.0.254"')"
: > /etc/config/confirm-arp
check "an empty file is present without an address" yes "$(err "$(fwj)" '"dev_confirm_arp":""')"
for bad in 'router' '192.168.1' '192.168.1.256' '192.168.01.2' '1.2.3.4.5' '1.2.3.4 x' '1.2.3.4"}'; do
	printf '%s\n' "$bad" > /etc/config/confirm-arp
	check "confirm-arp holding '$bad' is present without an address" yes "$(err "$(fwj)" '"dev_confirm_arp":""')"
done
rm -f /etc/config/confirm-arp
touch /etc/config/breadcrumbs.on
check "breadcrumbs.on is reported" yes "$(err "$(fwj)" '"dev_breadcrumbs":true')"
check "and /api/init carries it too" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/init")" '"dev_breadcrumbs":true')"
rm -f /etc/config/breadcrumbs.on
check "and it is gone when the file is" no "$(yn "$(fwj)" 'dev_breadcrumbs')"

# The setup wizard marker (web/wizard.js): the page opens the wizard on a
# stick that has none, so it has to be absent by default, settable, kept on
# the config partition, there again after the daemon restarts, and removable.
echo "== setup marker"
fw() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware"; }
sw() { curl -s -u "$AUTH" -X POST -d "$1" "http://127.0.0.1:$PORT/api/switch"; }
check "the setup marker is absent by default" yes "$(err "$(fw)" '"confd.setup":false,')"
check "it can be set" yes "$(err "$(sw 'name=confd.setup&on=1')" '"ok":true,"on":true')"
check "which creates the file next to confd.auth" yes "$([ -f /etc/config/confd.setup ] && echo yes)"
check "and is reported" yes "$(err "$(fw)" '"confd.setup":true,')"
kill $DAEMON; wait $DAEMON 2>/dev/null || true
qemu-mips-static "$BIN" "$PORT" "$HWMON" &
DAEMON=$!
for _ in $(seq 40); do
	curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$PORT/api/schema" && break
	sleep 0.25
done
check "it is still set after the daemon restarts" yes "$(err "$(fw)" '"confd.setup":true,')"
check "the identity switch is independent of it" yes "$(err "$(fw)" '"omci-identity.on":false,')"
check "it can be removed" yes "$(err "$(sw 'name=confd.setup&on=0')" '"ok":true,"on":false')"
check "which removes the file" no "$([ -f /etc/config/confd.setup ] && echo yes || echo no)"
for bad in 'name=confd.setup&on=2' 'name=confd.setup' 'name=confd.setup.x&on=1' 'name=confd.setup&on=' 'name=CONFD.SETUP&on=1'; do
	check "the marker route refuses $bad" 400 \
		"$(code -u "$AUTH" -X POST -d "$bad" "http://127.0.0.1:$PORT/api/switch")"
done
check "no marker was written by a refusal" no "$([ -f /etc/config/confd.setup ] && echo yes || echo no)"
check "the marker needs the credential" 401 \
	"$(code -X POST -d 'name=confd.setup&on=1' "http://127.0.0.1:$PORT/api/switch")"
check "and refuses a cross-site origin" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST -d 'name=confd.setup&on=1' "http://127.0.0.1:$PORT/api/switch")"
check "no marker after those either" no "$([ -f /etc/config/confd.setup ] && echo yes || echo no)"

# What the wizard sends on its last step: the serial, the PLOAM password as
# the 20 hex digits it converts to, the LOID pairs, the VLAN keys and the
# identity confirmation, all in one write. Every key is accepted and read
# back, and the answer names exactly those keys and no other.
echo "== setup wizard write"
wz=$(curl -s -u "$AUTH" -X POST --data 'GPON_SN=ODIX00000001&GPON_PLOAM_PASSWD=61626300000000000000&LOID=lo1&LOID_OLD=lo1&LOID_PASSWD=pw1&LOID_PASSWD_OLD=pw1&VLAN_CFG_TYPE=1&VLAN_MANU_MODE=1&VLAN_MANU_TAG_VID=110&VLAN_MANU_TAG_PRI=3&_confirm=identity' "http://127.0.0.1:$PORT/api/config")
check "the wizard write is accepted key by key, exactly the ten it sent" 10 "$(printf '%s' "$wz" | grep -o '"ok":true' | wc -l | tr -d ' ')"
check "and nothing in it failed" clean "$(case "$wz" in *'"ok":false'*) echo failed ;; *) echo clean ;; esac)"
check "the PLOAM password is stored as the converted hex" yes "$(err "$wz" '"name":"GPON_PLOAM_PASSWD","ok":true,"value":"61626300000000000000"')"
check "the same write without the identity confirmation is refused for the identity keys" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'GPON_SN=ODIX00000001&GPON_PLOAM_PASSWD=61626300000000000000' "http://127.0.0.1:$PORT/api/config")" 'confirm')"
check "a PLOAM password in the text form is refused by the store: the page converts it" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'GPON_PLOAM_PASSWD=abc&_confirm=identity' "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"

# The wizard's SSH key step posts one key to /api/sshkeys, as System, Access
# does: a good key is appended, a bad one is refused, and a key already in the
# file is refused, not appended twice.
rm -f /etc/config/dropbear.d/authorized_keys
check "wizard ssh key: a valid key is appended" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")" '"ok":true')"
check "wizard ssh key: the file holds that one line" "1 600" \
	"$(wc -l < /etc/config/dropbear.d/authorized_keys | tr -d ' ') $(stat -c '%a' /etc/config/dropbear.d/authorized_keys)"
check "wizard ssh key: the same key again is refused" 400 \
	"$(code -u "$AUTH" -X POST --data-urlencode "key=$K1" "http://127.0.0.1:$PORT/api/sshkeys")"
check "wizard ssh key: a bad key is refused" 400 \
	"$(code -u "$AUTH" -X POST --data-urlencode 'key=ssh-ed25519 notbase64!' "http://127.0.0.1:$PORT/api/sshkeys")"
check "wizard ssh key: and nothing was appended by either" 1 "$(wc -l < /etc/config/dropbear.d/authorized_keys | tr -d ' ')"
rm -f /etc/config/dropbear.d/authorized_keys

echo "== update check switch"
# The update check runs in the browser; the stick only keeps whether it is off,
# for every browser. On by default, so the file means off.
check "the update check starts on" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"update-check.off":false,')"
check "it can be turned off" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'name=update-check.off&on=1' "http://127.0.0.1:$PORT/api/switch")" '"ok":true,"on":true')"
check "which creates the file" yes "$([ -f /etc/config/update-check.off ] && echo yes)"
check "and is reported" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"update-check.off":true,')"
check "the identity switch is untouched by it" no "$([ -f /etc/config/omci-identity.on ] && echo yes || echo no)"
# The state is a file on the config partition, so a new daemon reads it back.
kill "$DAEMON"; wait "$DAEMON" 2>/dev/null || true
qemu-mips-static "$BIN" "$PORT" "$HWMON" &
DAEMON=$!
for _ in $(seq 40); do
	curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$PORT/api/schema" && break
	sleep 0.25
done
check "it survives a restart of confd" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"update-check.off":true,')"
check "and turned on again" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'name=update-check.off&on=0' "http://127.0.0.1:$PORT/api/switch")" '"ok":true,"on":false')"
check "which removes the file" no "$([ -f /etc/config/update-check.off ] && echo yes || echo no)"
check "update-check.off refuses a bad value" 400 \
	"$(code -u "$AUTH" -X POST -d 'name=update-check.off&on=2' "http://127.0.0.1:$PORT/api/switch")"

echo "== tools"
# Ping takes IPv4 literals and nothing else. Not fussiness: this server is
# serial, so a hostname means a DNS lookup on a device with no route to a
# resolver, and that hangs rather than failing -- taking the whole UI with it.
# shellcheck disable=SC2016  # the $(id) case must reach the daemon unexpanded
for bad in 'host=example.com' 'host=1.2.3' 'host=1.2.3.4.5' 'host=' \
           'host=$(id)' 'host=1.2.3.4;id' 'nothost=1.2.3.4'; do
	check "ping refuses $bad" 400 \
		"$(code -u "$AUTH" -X POST -d "$bad" "http://127.0.0.1:$PORT/api/ping")"
done
check "ping accepts an IPv4 literal" 200 \
	"$(code -u "$AUTH" -X POST -d 'host=192.0.2.1' "http://127.0.0.1:$PORT/api/ping")"
# There is no /bin/ping in the toolchain container, which makes this the case
# worth pinning: a missing binary must not read as "no reply", or it sends you
# to look at the network instead of at the image.
check "a missing ping says so, rather than 'no reply'" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'host=192.0.2.1' "http://127.0.0.1:$PORT/api/ping")" 'no ping in this image')"
# A host that does not answer, as busybox ping has it: three packets a second
# apart, then the seconds of -W, 10 without it. It has to end on its own, or the
# page says that ping could not run.
cat > /bin/ping <<'PING'
#!/bin/sh
w=10
while [ $# -gt 1 ]; do
	[ "$1" = -W ] && w=$2
	shift
done
sleep $((2 + w))
echo "3 packets transmitted, 0 packets received, 100% packet loss"
exit 1
PING
chmod +x /bin/ping
quiet=$(curl -s -u "$AUTH" -X POST -d 'host=192.0.2.1' "http://127.0.0.1:$PORT/api/ping")
rm -f /bin/ping
check "a host that does not answer shows the lost packets" yes "$(err "$quiet" '100% packet loss')"
check "and is not an error" 0 "$(printf '%s' "$quiet" | grep -c '"error"')"
check "the kernel log comes back" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log")" '"truncated"')"
check "and it is not empty" yes \
	"$([ "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log" | wc -c)" -gt 200 ] && echo yes || echo no)"
# The clocks at the end of the answer move between two reads; the log does not.
logbody() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log" | sed 's/,"synced":.*$//'; }
check "reading it twice gives the same buffer" yes \
	"$([ "$(logbody)" = "$(logbody)" ] && echo yes || echo no)"
# /dev/kmsg is there when the container was given it (the docker run above),
# and then the log comes as records with their times; without it, klogctl as
# on a stock kernel. Either way nothing is written to the kernel log.
if [ -c /dev/kmsg ]; then
	# A regular expression rather than err: the numbers differ on every host.
	re() { printf '%s' "$1" | grep -Eq "$2" && echo yes || echo "no: $(printf '%s' "$1" | cut -c1-300)"; }
	check "/dev/kmsg: each record with its time since boot" yes \
		"$(re "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log")" '"lines":\[\{"p":[0-9]+,"us":[0-9]+,"msg":"')"
	check "and the two clocks the page dates them with" yes \
		"$(re "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log")" '"uptime_us":[1-9][0-9]*,"now_us":[1-9][0-9]{15}\}$')"
	check "raw keeps the <prio> lines" yes \
		"$(re "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log")" '^\{"raw":"<[0-9]+>')"
	check "not synced without an NTP status" yes \
		"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log")" '"synced":false')"
	printf 'event=unsync\ntime=1763200000\noffset=\nstratum=16\nlast_sync=1763190000\n' > /tmp/ntp-status
	check "synced once ntpd has set the clock, even after an unsync" yes \
		"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log")" '"synced":true')"
	printf 'event=unsync\ntime=1763200000\noffset=\nstratum=16\nlast_sync=\n' > /tmp/ntp-status
	check "and not before the first sync" yes \
		"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/log")" '"synced":false')"
	rm -f /tmp/ntp-status
fi

echo "== the switch MAC table"
# Its own route, not another line in the status scrape: the status buffer is
# 16 KB and the counter dump alone is 5.9 KB, so a few hundred learned
# addresses would push the optics out of the response.
check "the MAC table is read from diag" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/l2")" '02:AA:BB:CC:DD:01')"
# It must come from the ARGV path. diag spins forever when this command arrives
# on stdin, which hung the whole daemon on a real stick.
check "and via argv, not stdin" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/l2")" 'LUT address')"
check "and it is not truncated at this size" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/l2")" '"truncated":false')"
# Never covered before, because there was no diag stub: the status scrape puts
# every question in on one stdin and splits the answers on the prompt.
check "the status scrape batches its commands" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/status")" 'Operation State(O5)')"
check "and every command in the batch answers" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/status")" 'Rx Power')"
check "the bias current is in the batch" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/status")" 'Bias Current')"
check "and the uptime rides along, in whole seconds" 1 \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/status" | grep -cE '"uptime":"[0-9]+"')"
# No /proc/odi_ramlog_prev here, as on a stock slot: no member, in an answer
# that is otherwise whole (the uptime is there).
r=$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/status")
check "without the ramlog there is no prev_boot member" "yes 0" \
	"$(err "$r" '"uptime":"') $(printf '%s' "$r" | grep -c '"prev_boot"')"
check "it needs the credential" 401 \
	"$(code "http://127.0.0.1:$PORT/api/l2")"
# The receive level alone, for Watch live: one command in one diag run.
light() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/light"; }
r=$(light)
check "light: the receive level, and nothing else is asked" "yes 1" \
	"$(err "$r" '{"ok":true,"raw":"RTK.0> pon get transceiver rx-power\u000a  Rx Power          : -18.42 dBm') $(printf '%s' "$r" | grep -oE 'pon get|mib dump' | wc -l | tr -d ' ')"
check "light needs the credential" 401 \
	"$(code "http://127.0.0.1:$PORT/api/light")"
mv /bin/diag /tmp/diag.kept
check "light: a diag that fails says so" '{"ok":false,"error":"diag failed"}' "$(light)"
printf '#!/bin/sh\nexec sleep 20\n' > /bin/diag
chmod +x /bin/diag
t0=$(date +%s)
check "light: so does one that hangs" '{"ok":false,"error":"diag failed"}' "$(light)"
check "and it is given up in time" yes "$([ $(($(date +%s) - t0)) -le 10 ] && echo yes || echo no)"
mv /tmp/diag.kept /bin/diag
# The PON load alone, for the page's one-second refresh: file reads, no diag.
# Here there is no /proc/odi_gpon, as on a stock slot, so it answers ok and
# nothing else, which tells the page to stop asking.
check "ponload without the driver answers ok and no counters" '{"ok":true}' \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/ponload")"
check "ponload without /dev/odi_sw has no octet members" 0 \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/ponload" | grep -c 'pon_in_octets\|pon_out_octets')"
check "nor does flows, for the service lanes" '{"ok":true}' \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/flows")"
check "ponload needs the credential" 401 \
	"$(code "http://127.0.0.1:$PORT/api/ponload")"

echo "== resetting the service config"
# flash default cs, not flash_eraseall: the hs store holds GPON_SN, MAC_KEY and
# ELAN_MAC_ADDR, and erasing the partition is what ends sticks in the field.
check "a reset without the confirm is refused" 400 \
	"$(code -u "$AUTH" -X POST "http://127.0.0.1:$PORT/api/reset")"
check "a wrong confirm is refused" 400 \
	"$(code -u "$AUTH" -X POST -d '_confirm=yes' "http://127.0.0.1:$PORT/api/reset")"
check "a confirmed reset runs flash default cs" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d '_confirm=reset' "http://127.0.0.1:$PORT/api/reset")" 'Reset CS to default configuration success')"
check "and reports it succeeded" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d '_confirm=reset' "http://127.0.0.1:$PORT/api/reset")" '"ok":true')"
# The hs store is not reachable from here at all. The route hardcodes cs, so a
# store parameter must not be able to steer it.
check "the store cannot be steered to hs" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d 'store=hs&_confirm=reset' "http://127.0.0.1:$PORT/api/reset")" 'Reset CS to default')"
check "a reset needs the credential" 401 \
	"$(code -X POST -d '_confirm=reset' "http://127.0.0.1:$PORT/api/reset")"
check "a cross-origin reset is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST -d '_confirm=reset' "http://127.0.0.1:$PORT/api/reset")"

echo "== the OMCI MIB route"
# Everything reaching omcicli comes off a query string, so the checks that
# matter are the ones that keep a request from choosing the command. There is
# no shell in this daemon -- run_to_buf_ex execve()s directly -- but the domain
# check is what makes a bad argument fail as "not a MIB table" here instead of
# somewhere further in.
check "a class id is read" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84")" 'VlanTagFilterData')"
check "the entity id reaches the command" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84&entity=0x04")" 'ARGV: mib get 84 0x04')"
# omcicli reads a number without 0x as decimal (101 is 0x65) and ff as no
# number at all, so a hex id typed bare always goes with its prefix.
check "an entity id typed without 0x reaches omcicli as hex" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84&entity=101")" 'ARGV: mib get 84 0x101')"
check "  letters too" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84&entity=ff")" 'ARGV: mib get 84 0xff')"
check "  and a 0X prefix is left as it is" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84&entity=0X1f")" 'ARGV: mib get 84 0X1f')"
check "a table name is accepted too" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=VlanTagFilterData")" 'ARGV: mib get VlanTagFilterData')"
# `omcicli get tables` is refused, not proxied. On a stick it returns zero
# bytes and leaves the MIB service unable to answer until omci_app restarts --
# so the route that exists to read the MIB must not be able to break it. The
# names ship as data instead.
check "get tables is refused, not run" 400 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=tables")"
check "and the reason says why" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=tables")" 'wedges the MIB service')"
check "an allowlisted dump is read" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=dump&what=srvflow")" 'ARGV: dump srvflow')"
# `omcicli state` is a verb of the odi-oss omcid; this container has no
# /proc/odi_gpon/status, as a stock slot has none, so it is refused before
# anything runs, and the link check leaves the stages that need it unknown.
check "state is refused without the odi-oss driver" 400 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=state")"
check "and says why" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=state")" 'needs the odi-oss omcid')"

# `omcicli services` is odi-oss only as well, behind the same check.
check "services is refused without the odi-oss driver" 400 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=services")"
check "and says why" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=services")" 'services needs the odi-oss omcid')"

# So is `omcicli vlan`, for Config > VLAN.
check "vlan is refused without the odi-oss driver" 400 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=vlan")"
check "and says why" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=vlan")" 'vlan needs the odi-oss omcid')"

for bad in 'cmd=me&me=84;reboot' 'cmd=me&me=../../etc/passwd' 'cmd=me&me=-rf' \
           'cmd=me&me=84%20171' 'cmd=me' 'cmd=dump&what=conn;id' 'cmd=dump' \
           'cmd=set&me=84' ''; do
	check "refuses ?$bad" 400 \
		"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?$bad")"
done
# Classes that hold OLT-provisioned secrets are refused here, whatever omcicli
# prints: the stub above prints the bytes unmasked, as an older omcid does.
for c in 148 0148 157 307 65530 LoIdAuth loidauth AuthSecMethod authsecmethod LargeString all; do
	check "class $c is refused" 403 \
		"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=$c")"
	check "class $c never shows the secret bytes" none \
		"$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=$c&entity=0x01" | grep -c SECRET1 | sed 's/^0$/none/')"
done
# No way to pass an extra argument: a flag as the class, a second word in it,
# or a stray query field never reaches omcicli.
for bad in 'me=--secrets' 'me=148%20--secrets' 'me=84%20--secrets' 'me=84&entity=--secrets'; do
	check "refuses ?cmd=me&$bad" 400 \
		"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&$bad")"
done
check "a stray secrets field does not reach omcicli" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84&secrets=1&--secrets=1&args=--secrets" | grep -c -e '--secrets' | sed 's/^0$/clean/')" clean)"
check "a non-hex entity is refused" 400 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84&entity=zz")"

# The phone view. GET is the masked view and its argv is fixed: no field can
# add --secrets, and the stub's password never appears in it.
echo "== voip"
V="http://127.0.0.1:$PORT/api/voip"
check "GET /api/voip needs a credential" 401 "$(code "$V")"
check "GET /api/voip answers" 200 "$(code -u "$AUTH" "$V")"
check "GET /api/voip runs omcicli voip, no flag" yes \
	"$(err "$(curl -s -u "$AUTH" "$V")" 'ARGV: voip\u000a')"
check "GET /api/voip shows the masked view" yes \
	"$(err "$(curl -s -u "$AUTH" "$V")" 'aor MASKED')"
check "GET /api/voip never prints the password" none \
	"$(curl -s -u "$AUTH" "$V" | grep -c SIPPASS9 | sed 's/^0$/none/')"
check "GET /api/voip ignores a stray secrets field" none \
	"$(curl -s -u "$AUTH" "$V?secrets=1&--secrets=1" | grep -c -e SIPPASS9 -e '--secrets' | sed 's/^0$/none/')"
check "GET /api/voip says ok" yes "$(err "$(curl -s -u "$AUTH" "$V")" '"ok":true')"
S="$V/secrets"
check "secrets: GET is not a route" 404 "$(code -u "$AUTH" "$S")"
check "secrets: needs a credential" 401 "$(code -X POST --data 'password=s3cret' "$S")"
check "secrets: no password in the body is refused" 400 "$(code -u "$AUTH" -X POST --data 'x=1' "$S")"
check "secrets: a wrong password is refused" 403 "$(code -u "$AUTH" -X POST --data 'password=nope' "$S")"
check "secrets: a wrong password shows nothing" none \
	"$(curl -s -u "$AUTH" -X POST --data 'password=nope' "$S" | grep -c SIPPASS9 | sed 's/^0$/none/')"
check "secrets: a prefix of the password is refused" 403 "$(code -u "$AUTH" -X POST --data 'password=s3cre' "$S")"
check "secrets: a longer password is refused" 403 "$(code -u "$AUTH" -X POST --data 'password=s3cretx' "$S")"
check "secrets: a cross-site POST is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST --data 'password=s3cret' "$S")"
check "secrets: the file holds the hash by now" yes "$(hashed admin)"
check "secrets: the right password shows them" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'password=s3cret' "$S")" 'password SIPPASS9')"
# The password asked again is checked against a file as typed as well, and
# proving it there makes the file a hash like any sign-in. A session, so
# that this is the first place the password is seen.
tok=$(curl -s -D - -o /dev/null -X POST -H "Origin: $B" --data "user=${AUTH%%:*}&password=${AUTH#*:}" "$B/api/login" |
	sed -n 's/^Set-Cookie: odi_session=\([0-9a-f]\{32\}\);.*/\1/p')
typed "$AUTH"
check "secrets: a wrong password against a file as typed is refused" 403 \
	"$(code -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST --data 'password=s3cre' "$S")"
check "secrets:   and leaves the file as typed" "$AUTH" "$(cat $A)"
check "secrets: the right one shows them" yes \
	"$(err "$(curl -s -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST --data 'password=s3cret' "$S")" 'password SIPPASS9')"
check "secrets:   and the file is a hash from then on" yes "$(hashed admin)"
check "secrets:   which the password still opens" yes \
	"$(err "$(curl -s -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST --data 'password=s3cret' "$S")" 'password SIPPASS9')"
check "secrets:   and a wrong one still does not" 403 \
	"$(code -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST --data 'password=s3cretx' "$S")"
check "secrets: the answer is not cached" yes \
	"$(err "$(curl -s -i -u "$AUTH" -X POST --data 'password=s3cret' "$S")" 'Cache-Control: no-store')"
# The factory credential is public: it does not unlock secrets.
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "secrets: refused while the factory password is in force" 403 \
	"$(code -u admin:admin -X POST --data 'password=admin' "$S")"
: > /etc/config/confd.auth
check "secrets:   with an empty file as well" 403 \
	"$(code -u admin:admin -X POST --data 'password=admin' "$S")"
# A file the owner wrote is theirs, also when it says admin:admin.
typed admin:admin
check "secrets: open to admin:admin once it was set in a file" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data 'password=admin' "$S")" 'password SIPPASS9')"
check "secrets:   also after that file has become a hash" "yes yes" \
	"$(hashed admin) $(err "$(curl -s -u admin:admin -X POST --data 'password=admin' "$S")" 'password SIPPASS9')"
# A file that cannot be read: a session from before still gets in, and must
# not be taken for the owner because the default cannot be seen in force.
tok=$(session_of 'user=admin&password=admin')
rm -f /etc/config/confd.auth && mkdir /etc/config/confd.auth
r=$(curl -s -i -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST --data 'password=admin' "$S")
check "secrets: refused while the credential file cannot be read" yes "$(err "$r" '503 Service Unavailable')"
check "secrets:   saying why" yes "$(err "$r" 'the password file cannot be read')"
check "secrets:   and showing none" no "$(case "$r" in *SIPPASS9*) echo yes ;; *) echo no ;; esac)"
check "status: refused then too" 503 \
	"$(code -H "Cookie: odi_session=$tok" -H "Origin: $B" -X POST --data 'port=1&state=registered' "$V/status")"
rmdir /etc/config/confd.auth
mv /etc/config/confd.auth.kept /etc/config/confd.auth
# No omcicli: 503, and no body to leak.
mv /bin/omcicli /bin/omcicli.kept
check "secrets: 503 when omcicli is missing" 503 \
	"$(code -u "$AUTH" -X POST --data 'password=s3cret' "$S")"
check "GET /api/voip says so when omcicli is missing" yes \
	"$(err "$(curl -s -u "$AUTH" "$V")" 'no omcicli in this image')"
mv /bin/omcicli.kept /bin/omcicli

# The router's report of its SIP state: a port and a state word, nothing else.
echo "== voip status"
R="$V/status"
RF=/var/run/voip-line-status
mkdir -p /var/run
rm -f "$RF" "$RF.new"
check "status: GET needs a credential" 401 "$(code "$R")"
check "status: POST needs a credential" 401 "$(code -X POST --data 'port=1&state=registered' "$R")"
check "status: GET with nothing reported holds no port" yes \
	"$(err "$(curl -s -u "$AUTH" "$R")" '"ports":[]')"
check "status: no state is refused" 400 "$(code -u "$AUTH" -X POST --data 'port=1' "$R")"
check "status: an unknown state is refused" 400 "$(code -u "$AUTH" -X POST --data 'port=1&state=ringing' "$R")"
check "status: a state with a prefix of a word is refused" 400 "$(code -u "$AUTH" -X POST --data 'port=1&state=registere' "$R")"
check "status: port 0 is refused" 400 "$(code -u "$AUTH" -X POST --data 'port=0&state=registered' "$R")"
check "status: port 3 is refused" 400 "$(code -u "$AUTH" -X POST --data 'port=3&state=registered' "$R")"
check "status: port 11 is refused" 400 "$(code -u "$AUTH" -X POST --data 'port=11&state=registered' "$R")"
check "status: no port is refused" 400 "$(code -u "$AUTH" -X POST --data 'state=registered' "$R")"
check "status: a refused report writes nothing" none "$([ -e "$RF" ] && echo there || echo none)"
check "status: a cross-site POST is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST --data 'port=1&state=registered' "$R")"
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "status: refused while the factory password is in force" 403 \
	"$(code -u admin:admin -X POST --data 'port=1&state=registered' "$R")"
mv /etc/config/confd.auth.kept /etc/config/confd.auth
check "status: still nothing written" none "$([ -e "$RF" ] && echo there || echo none)"
check "status: a report is accepted" 200 \
	"$(code -u "$AUTH" -X POST --data 'port=1&state=registered&username=bobsip&password=SIPPASS9&number=5511999990000' "$R")"
check "status: the file holds the port, the state and the uptime, nothing else" 1 \
	"$(grep -cE '^LINE1=registered [0-9]+$' "$RF")"
check "status: and only that line" 1 "$(wc -l < "$RF" | tr -d ' ')"
check "status: no SIP value reached the file" none \
	"$(grep -c -e bobsip -e SIPPASS9 -e 5511999990000 "$RF" | sed 's/^0$/none/')"
check "status: no temporary file is left" none "$([ -e "$RF.new" ] && echo there || echo none)"
check "status: the second port keeps the first" 200 \
	"$(code -u "$AUTH" -X POST --data 'port=2&state=failed_auth' "$R")"
check "status: both lines are held" 2 "$(grep -cE '^LINE[12]=[a-z_]+ [0-9]+$' "$RF")"
check "status: GET lists port 1" yes "$(err "$(curl -s -u "$AUTH" "$R")" '"port":1,"state":"registered","age":')"
check "status: GET lists port 2" yes "$(err "$(curl -s -u "$AUTH" "$R")" '"port":2,"state":"failed_auth","age":')"
check "status: GET says the TTL" yes "$(err "$(curl -s -u "$AUTH" "$R")" '"ttl":300')"
check "status: the longest state word is accepted" 200 \
	"$(code -u "$AUTH" -X POST --data 'port=1&state=failed_invite_timeout' "$R")"
check "status: and stored whole" 1 "$(grep -c '^LINE1=failed_invite_timeout [0-9]*$' "$RF")"
check "status: an invite failure word is accepted" 200 \
	"$(code -u "$AUTH" -X POST --data 'port=1&state=failed_invite_auth' "$R")"
check "status: a truncated invite word is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'port=1&state=failed_invite' "$R")"
check "status: a new report replaces the port, not the others" 200 \
	"$(code -u "$AUTH" -X POST --data 'port=1&state=none' "$R")"
check "status: port 1 is replaced" 1 "$(grep -c '^LINE1=none ' "$RF")"
check "status: port 2 is kept" 1 "$(grep -c '^LINE2=failed_auth ' "$RF")"
printf 'LINE1=registered 99999999\nLINE2=garbage\nLINE1x=1\n' > "$RF"
check "status: a stamp from the future and a malformed line are not listed" yes \
	"$(err "$(curl -s -u "$AUTH" "$R")" '"ports":[]')"
rm -f "$RF"

# The query string is split off the path for every route, not just this one.
# Before that, a single `?` made /api/status a 404.
check "a query string does not break another route" 200 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema?cachebust=1")"

echo "== a malformed schema must fail closed"
# confd prefers /etc/config/confd/keys.tsv, which is edited live on the device
# and which `make check` never sees. A row there that is short, or whose type is
# misspelt, used to be the MOST permissive row in the file: the out-params were
# left empty, and empty was neither "never" nor a known type, so the key became
# writable and unvalidated.
mkdir -p /etc/config/confd
{
	printf 'name\tstore\taddress\tsection\ttype\tapply\twritable\tcommon\n'
	printf 'SHORT_ROW\tcs\tSHORT_ROW\tTest\tint\tunknown\n'
	printf 'BAD_TYPE\tcs\tBAD_TYPE\tTest\titn\tunknown\tyes\tno\n'
	printf 'GOOD_ROW\tcs\tGOOD_ROW\tTest\tint\tunknown\tyes\tno\n'
} > /etc/config/confd/keys.tsv

check "a row missing its columns is not writable" yes \
	"$(err "$(post 'SHORT_ROW=1')" 'not in the schema')"
check "a misspelt type is refused, not waved through" yes \
	"$(err "$(post 'BAD_TYPE=anything')" 'not valid for its type')"
check "a well-formed row in the same file still works" yes \
	"$(err "$(post 'GOOD_ROW=7')" '"ok":true,"value":"7"')"
rm -f /etc/config/confd/keys.tsv

echo "== the stick clock and the ntpd status file"
# GET /api/ntp answers the wall clock and the five fields ntpd leaves in
# /tmp/ntp-status. The file is the image's, so only known keys and plain
# numbers go out; anything else is blanked, and an unknown event is null.
ntpj() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/ntp"; }
rm -f /tmp/ntp-status
check "no status file: the clock and a null status" yes \
	"$(err "$(ntpj)" ',"ntp":null,"tz":')"
check "the clock is a plausible epoch" yes \
	"$(err "$(ntpj)" '{"now":1')"
printf 'event=step\ntime=1760773900\noffset=-0.004\nstratum=2\nlast_sync=1760773900\n' > /tmp/ntp-status
check "a status file is passed on, field by field" yes \
	"$(err "$(ntpj)" '"ntp":{"event":"step","time":"1760773900","offset":"-0.004","stratum":"2","last_sync":"1760773900"},"tz":')"
printf 'event=unsync\ntime=1760773900\noffset=\nstratum=16\nlast_sync=\nextra=<script>\n' > /tmp/ntp-status
check "empty values stay empty, unknown keys are dropped" yes \
	"$(err "$(ntpj)" '"offset":"","stratum":"16","last_sync":""},"tz":')"
printf 'event=periodic\ntime=17\"x\noffset=1e5<b>\nstratum=2\nlast_sync=5\n' > /tmp/ntp-status
check "a value with other characters is blanked, never echoed" yes \
	"$(err "$(ntpj)" '"time":"","offset":"","stratum":"2","last_sync":"5"},"tz":')"
printf 'event=<b>hi</b>\ntime=1\n' > /tmp/ntp-status
check "an unknown event is not a status" yes \
	"$(err "$(ntpj)" ',"ntp":null,"tz":')"
rm -f /tmp/ntp-status

echo "== the chip temperature sensor"
# /api/status adds chip_temp from the hwmon device named rtl9602c_soc, by plain
# file reads: members only for files that exist, nothing at all without the
# device, and a value only if it is a plain integer, printed again.
chip() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/status" | grep -o '"chip_temp":{[^}]*}' || echo none; }
chipdev() { rm -rf "$HWMON"; mkdir -p "$HWMON/hwmon0" "$HWMON/hwmon3"; echo coretemp > "$HWMON/hwmon0/name"; echo rtl9602c_soc > "$HWMON/hwmon3/name"; }
check "no hwmon directory: no chip_temp" none "$(chip)"
chipdev
check "no temp1_input: no chip_temp" none "$(chip)"
echo 71250 > "$HWMON/hwmon3/temp1_input"
check "without limits, the temperature alone" '"chip_temp":{"celsius":71.3}' "$(chip)"
echo 95000 > "$HWMON/hwmon3/temp1_max"; echo 110000 > "$HWMON/hwmon3/temp1_crit"
echo 0 > "$HWMON/hwmon3/temp1_max_alarm"; echo 0 > "$HWMON/hwmon3/temp1_crit_alarm"
check "normal, found by its name past another device" \
	'"chip_temp":{"celsius":71.3,"max":95.0,"crit":110.0,"max_alarm":false,"crit_alarm":false}' "$(chip)"
echo 96400 > "$HWMON/hwmon3/temp1_input"; echo 1 > "$HWMON/hwmon3/temp1_max_alarm"
check "the warning alarm" \
	'"chip_temp":{"celsius":96.4,"max":95.0,"crit":110.0,"max_alarm":true,"crit_alarm":false}' "$(chip)"
echo 112000 > "$HWMON/hwmon3/temp1_input"; echo 1 > "$HWMON/hwmon3/temp1_crit_alarm"
check "the critical alarm" \
	'"chip_temp":{"celsius":112.0,"max":95.0,"crit":110.0,"max_alarm":true,"crit_alarm":true}' "$(chip)"
echo -5050 > "$HWMON/hwmon3/temp1_input"; echo 'x<b>' > "$HWMON/hwmon3/temp1_max"; echo 2 > "$HWMON/hwmon3/temp1_crit_alarm"
check "a negative reading; a limit that is not a number or a flag that is not 0 or 1 is left out" \
	'"chip_temp":{"celsius":-5.1,"crit":110.0,"max_alarm":true}' "$(chip)"
echo rtl9602c_soc_x > "$HWMON/hwmon3/name"
check "a device whose name only starts the same is not it" none "$(chip)"
rm -rf "$HWMON"

echo "== the host link and the safe mode: state, banner data, verbs, credential"
# odi-oss keeps the state of this boot in /var/run/host-autoneg (key=value,
# replaced by a rename), the flag of a safe-mode boot in /var/run/safe-mode
# and the safe-mode record in /etc/config/safe-mode until it is
# acknowledged; the page reads them through GET /api/hostlink, with no fork,
# and raises the banner from them. host-autoneg.sh runs try, confirm and
# revert, safe-mode.sh runs ack; the stubs echo them, and the ack one removes
# the record as the real one does.
hl() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/hostlink"; }
hlpost() { curl -s -u "$AUTH" -X POST --data "$1" "http://127.0.0.1:$PORT/api/hostlink"; }
rm -f /etc/scripts/host-autoneg.sh /etc/scripts/safe-mode.sh /var/run/host-autoneg /var/run/safe-mode /etc/config/safe-mode
mkdir -p /var/run
check "without the scripts: not supported, no state, no safe mode" yes \
	"$(err "$(hl)" '"supported":false,"state":{},"serdes":{"supported":false,"state":{}},"safemode_now":null,"safemode":null')"
check "without the script: a verb is refused" yes \
	"$(err "$(hlpost 'action=confirm')" 'this image has no /etc/scripts/host-autoneg.sh')"
check "without safe-mode.sh: ack is refused" yes \
	"$(err "$(hlpost 'action=ack')" 'this image has no /etc/scripts/safe-mode.sh')"
cat > /etc/scripts/host-autoneg.sh <<'HOSTLINK'
#!/bin/sh
echo "host-autoneg.sh: $*"
[ "$1" = confirm ] && [ -f /tmp/hostlink-refuse ] && { echo "host-autoneg: no trial is running" >&2; exit 1; }
exit 0
HOSTLINK
cat > /etc/scripts/safe-mode.sh <<'SAFEMODE'
#!/bin/sh
echo "safe-mode.sh: $*"
[ "$1" = ack ] && rm -f /etc/config/safe-mode
exit 0
SAFEMODE
chmod +x /etc/scripts/host-autoneg.sh /etc/scripts/safe-mode.sh
printf '%s\n' setting=off running=on phase=steady fallback=1 'event=fallback' \
	'message=no host link with auto-negotiation off; "quoted" \ back' > /var/run/host-autoneg
printf '%s\n' short_boots=3 uptime=21 cleared=HOST_AUTONEG build=v1.5.0 > /etc/config/safe-mode
r=$(hl)
check "a quote and a backslash in the state are escaped" yes "$(err "$r" '; \"quoted\" \\ back"}')"
check "the boot fallback reaches the page" yes \
	"$(err "$r" '"state":{"setting":"off","running":"on","phase":"steady","fallback":"1"')"
check "not a safe-mode boot" yes "$(err "$r" '"safemode_now":null')"
check "the safe-mode record reaches the page" yes \
	"$(err "$r" '"safemode":{"short_boots":"3","uptime":"21","cleared":"HOST_AUTONEG","build":"v1.5.0"}')"
check "the uptime is whole seconds" yes "$(err "$r" '"uptime":"')"
check "try off runs host-autoneg.sh try off" yes \
	"$(err "$(hlpost 'action=try&mode=off')" '"ok":true,"output":"host-autoneg.sh: try off')"
check "try on runs host-autoneg.sh try on" yes \
	"$(err "$(hlpost 'action=try&mode=on')" 'host-autoneg.sh: try on')"
check "try with another mode is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=try&mode=sideways' "http://127.0.0.1:$PORT/api/hostlink")"
check "an unknown verb is refused, not passed on" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=boot' "http://127.0.0.1:$PORT/api/hostlink")"
check "confirm runs host-autoneg.sh confirm" yes \
	"$(err "$(hlpost 'action=confirm')" 'host-autoneg.sh: confirm')"
: > /tmp/hostlink-refuse
r=$(hlpost 'action=confirm')
check "a refused confirm is reported as not ok" yes "$(err "$r" '"ok":false')"
check "  ... with the reason the script gave" yes "$(err "$r" 'no trial is running')"
rm -f /tmp/hostlink-refuse
check "revert runs host-autoneg.sh revert" yes \
	"$(err "$(hlpost 'action=revert')" 'host-autoneg.sh: revert')"
check "a cross-site verb is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST --data 'action=ack' "http://127.0.0.1:$PORT/api/hostlink")"
check "the record is still there after the refused one" yes "$(err "$(hl)" '"safemode":{"short_boots"')"
check "ack runs safe-mode.sh ack" yes "$(err "$(hlpost 'action=ack')" 'safe-mode.sh: ack')"
check "after the acknowledgement the page sees no record" yes "$(err "$(hl)" '"safemode":null')"
printf '%s\n' setting=off running=off phase=steady fallback=0 > /var/run/host-autoneg
check "the next boot with the forced link up: no fallback for the banner" yes \
	"$(err "$(hl)" '"fallback":"0"')"

# A safe-mode boot: the web UI accepts the built-in default credential, in
# memory, whatever confd.auth holds; the file is not touched, and the
# saved credential is back as soon as the flag is gone (the next boot).
# The file is one as typed here, the form a sign-in would turn into a hash:
# not on this boot, where what signs in is not what the file holds.
typed "$AUTH"
printf '%s\n' short_boots=5 cleared=none root_password=default > /var/run/safe-mode
check "safe-mode boot: the flag reaches the page" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/hostlink")" '"safemode_now":{"short_boots":"5","cleared":"none","root_password":"default"}')"
check "safe-mode boot: admin:admin is accepted" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "safe-mode boot:   on the sign-in form too" 200 "$(signin 'user=admin&password=admin')"
check "safe-mode boot: the saved credential is not" 401 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
check "safe-mode boot:   nor on the form" 401 "$(signin "user=${AUTH%%:*}&password=${AUTH#*:}")"
check "safe-mode boot: the page is told the default is in force" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/firmware")" '"defaultauth":true')"
check "safe-mode boot: confd.auth is untouched, no hash made of it" "$AUTH" "$(cat /etc/config/confd.auth)"
# The page is the password form until a save (authsaved), and the routes
# that refuse the default refuse for the whole boot, before and after it.
check "safe-mode boot: nothing saved yet" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/firmware")" '"authsaved":false')"
check "safe-mode boot: no backup" 403 "$(code -u admin:admin "http://127.0.0.1:$PORT/api/backup")"
# A save is the operator storing a credential, and what is stored is the
# hash, on this boot as on any other. The saved credential sent again is not
# written, though load_credential() answers the default here; a new one is
# written, and in force from the next boot only.
check "safe-mode boot: saving the stored credential answers ok" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data "user=${AUTH%%:*}&password=${AUTH#*:}" "http://127.0.0.1:$PORT/api/password")" '"ok":true')"
check "safe-mode boot:   and stores its hash over the file as typed" yes "$(hashed admin)"
before=$(stat -c '%i' /etc/config/confd.auth)
check "safe-mode boot: saving it once more answers ok" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data "user=${AUTH%%:*}&password=${AUTH#*:}" "http://127.0.0.1:$PORT/api/password")" '"ok":true')"
check "safe-mode boot: and leaves the file as it was" "$before" "$(stat -c '%i' /etc/config/confd.auth)"
check "safe-mode boot: that save opens the page" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/firmware")" '"defaultauth":true,"authsaved":true')"
check "safe-mode boot: and the backup is still refused" 403 "$(code -u admin:admin "http://127.0.0.1:$PORT/api/backup")"
check "safe-mode boot: and so is adding a key" 403 \
	"$(code -u admin:admin -X POST --data-urlencode "key=$K2" "http://127.0.0.1:$PORT/api/sshkeys")"
check "safe-mode boot: a new credential is saved" yes \
	"$(err "$(curl -s -u admin:admin -X POST -d 'user=op&password=rescued1' "http://127.0.0.1:$PORT/api/password")" '"ok":true')"
check "safe-mode boot: and admin:admin still works for this boot" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
rm -f /var/run/safe-mode
check "the next boot: the credential saved in the safe mode" 200 "$(code -u op:rescued1 "http://127.0.0.1:$PORT/api/schema")"
check "  and admin:admin no longer" 401 "$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
printf '%s' "$AUTH" > /etc/config/confd.auth
chmod 600 /etc/config/confd.auth
check "the saved credential again" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
# The login line of the flag (odi-oss safe-mode.sh). login=stored: the stick
# entered the safe mode by itself, so the saved credential stays in force and
# the default is refused. Only that exact line withholds the default: an
# image that writes no login= line (above) and login=default both open it.
printf '%s\n' cause=watchdog wdt_resets=3 prev=wdt_userland login=stored root_password=stored exit_at=1800 exit=timed > /var/run/safe-mode
check "safe-mode boot, login=stored: admin:admin is refused" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "safe-mode boot, login=stored: the saved credential is accepted" 200 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
check "safe-mode boot, login=stored: the page is not told the default is in force" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"defaultauth":false')"
check "safe-mode boot, login=stored: the login and the exit reach the page" yes \
	"$(err "$(hl)" '"login":"stored","root_password":"stored","exit_at":"1800","exit":"timed"}')"
check "safe-mode boot, login=stored: a new credential is in force at once" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST -d "current=${AUTH#*:}&user=op&password=rescued2" "http://127.0.0.1:$PORT/api/password")" '"ok":true')"
check "  it is accepted in the same boot" 200 "$(code -u op:rescued2 "http://127.0.0.1:$PORT/api/schema")"
check "  and admin:admin still is not" 401 "$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "  the backup is open to it, as on any boot" 200 "$(code -u op:rescued2 "http://127.0.0.1:$PORT/api/backup")"
printf '%s' "$AUTH" > /etc/config/confd.auth
chmod 600 /etc/config/confd.auth
# cause=config with login=stored: the partition could not be used and nobody
# cycled the power. A confd.auth that is not there is then a partition that
# is not mounted, so nothing falls back to the default: every login is
# refused until a power cycle makes it login=default. The same file missing
# after watchdog resets is an owner who never set a password, as on any boot.
printf '%s\n' cause=config login=stored root_password=stored exit_at=1800 exit=timed > /var/run/safe-mode
check "safe-mode boot, cause=config login=stored: the saved credential is accepted while it reads" 200 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
mv /etc/config/confd.auth /etc/config/confd.auth.away
check "safe-mode boot, cause=config login=stored, no confd.auth: admin:admin is refused" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "  and so is the credential that was saved" 401 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
: > /etc/config/confd.auth
check "  an empty confd.auth is refused the same way" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
rm -f /etc/config/confd.auth
mkdir /etc/config/confd.auth
check "  and one that cannot be read" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
rmdir /etc/config/confd.auth
printf '%s\n' cause=config prev=power login=default root_password=default exit_at=1800 exit=timed > /var/run/safe-mode
check "safe-mode boot, cause=config login=default (a power cycle), no confd.auth: admin:admin is accepted" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
printf '%s\n' cause=watchdog login=stored exit=timed > /var/run/safe-mode
check "safe-mode boot, cause=watchdog login=stored, no confd.auth: the default, as on any boot without one" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
mv /etc/config/confd.auth.away /etc/config/confd.auth
printf '%s\n' cause=short_boots prev=power login=default root_password=default exit_at=1800 exit=timed > /var/run/safe-mode
check "safe-mode boot, login=default: admin:admin is accepted" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "safe-mode boot, login=default: the saved credential is not" 401 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
# The default is open with a login=default line, or with no login= field at
# all (an image that predates it). A login= field with any other value is
# not the default.
for l in 'xlogin=stored' ' login=stored' 'note=login=stored' 'Login=stored'; do
	printf '%s\n' cause=watchdog "$l" exit=timed > /var/run/safe-mode
	check "safe-mode boot: '$l' is no login= field, the default stays open as on an older image" 200 \
		"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
done
for l in 'login=stored2' 'login=' 'login=defaults' 'login=default x'; do
	printf '%s\n' cause=watchdog "$l" exit=timed > /var/run/safe-mode
	check "safe-mode boot: '$l' is a login= field that does not say default, the default is closed" 401 \
		"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
done
printf '%s\n' cause=short_boots login=default login=stored > /var/run/safe-mode
check "safe-mode boot: login=stored beside login=default wins" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
# CR LF line ends, as a file edited elsewhere has.
printf 'cause=watchdog\r\nlogin=stored\r\nexit=timed\r\n' > /var/run/safe-mode
check "safe-mode boot: login=stored with CR LF line ends counts" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "  and the saved credential is accepted" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
printf 'cause=short_boots\r\nlogin=default\r\nexit=timed\r\n' > /var/run/safe-mode
check "safe-mode boot: login=default with CR LF line ends opens the default" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
printf 'cause=config\r\nlogin=stored\r\n' > /var/run/safe-mode
mv /etc/config/confd.auth /etc/config/confd.auth.away
check "safe-mode boot: cause=config with CR LF line ends is strict too" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
mv /etc/config/confd.auth.away /etc/config/confd.auth
# A flag that fills the read buffer may have lost the line that matters: it
# opens nothing, whatever the part that was read says.
{ printf 'cause=short_boots\n'; head -c 2000 /dev/zero | tr '\0' 'x'; printf '\nlogin=stored\n'; } > /var/run/safe-mode
check "safe-mode boot: a flag cut by the read buffer does not open the default" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "  the saved credential is accepted" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
{ printf 'cause=short_boots\nlogin=default\n'; head -c 2000 /dev/zero | tr '\0' 'x'; printf '\n'; } > /var/run/safe-mode
check "  not even when the part that was read says login=default" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
# A NUL byte in the flag would end the text for a parser that stops at it,
# and hide the lines behind it: such a flag opens nothing either.
printf 'cause=watchdog\n\0\nlogin=stored\nexit=timed\n' > /var/run/safe-mode
check "safe-mode boot: a NUL byte hiding login=stored does not open the default" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "  the saved credential is accepted" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
printf 'cause=short_boots\nlogin=default\n\0' > /var/run/safe-mode
check "  not even behind a login=default line" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
# A flag that is there and cannot be read (a directory in its place): no
# default from it, and with confd.auth absent no fallback either.
rm -f /var/run/safe-mode
mkdir /var/run/safe-mode
check "safe-mode flag that cannot be read: the default is not opened by it" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "  the saved credential is accepted" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
mv /etc/config/confd.auth /etc/config/confd.auth.away
check "safe-mode flag that cannot be read, confd.auth absent: every login is refused" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
check "  the saved one too" 401 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
mv /etc/config/confd.auth.away /etc/config/confd.auth
rmdir /var/run/safe-mode
{ printf 'cause=short_boots\n'; head -c 900 /dev/zero | tr '\0' 'x'; printf '\n'; } > /var/run/safe-mode
check "  a long flag that still fits, with no login= field, is the older image: the default" 200 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
printf 'cause=watchdog\nlogin=stored' > /var/run/safe-mode
check "safe-mode boot: login=stored as a last line with no newline counts" 401 \
	"$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
# /api/hostlink says what the flag means for the login (safe_login), from
# the same parser: the page takes it from there and reads no flag itself.
sl() { curl -s -u "${1:-$AUTH}" "http://127.0.0.1:$PORT/api/hostlink" | sed -n 's/.*"safe_login":"\([a-z]*\)".*/\1/p'; }
printf '%s\n' cause=short_boots login=default exit=timed > /var/run/safe-mode
check "hostlink: login=default is safe_login default" default "$(sl admin:admin)"
printf '%s\n' cause=short_boots short_boots=5 > /var/run/safe-mode
check "hostlink: no login= field (an older image) is safe_login default" default "$(sl admin:admin)"
printf '%s\n' cause=watchdog login=stored exit=timed > /var/run/safe-mode
check "hostlink: login=stored is safe_login stored" stored "$(sl)"
printf '%s\n' cause=config login=stored exit=timed > /var/run/safe-mode
check "hostlink: login=stored with cause=config is safe_login strict" strict "$(sl)"
printf 'cause=watchdog\n\0\nlogin=stored\n' > /var/run/safe-mode
check "hostlink: a flag with a NUL byte is safe_login strict" strict "$(sl)"
{ printf 'cause=short_boots\nlogin=default\n'; head -c 2000 /dev/zero | tr '\0' 'x'; printf '\n'; } > /var/run/safe-mode
check "hostlink: a flag cut by the read buffer is safe_login strict" strict "$(sl)"
printf '%s\n' cause=short_boots login=stored login=default > /var/run/safe-mode
check "hostlink: login=stored before login=default is safe_login stored" stored "$(sl)"
check "  and admin:admin is refused, as the field says" 401 "$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
printf 'cause=short_boots\r\nlogin=default\r\r\n' > /var/run/safe-mode
check "hostlink: login=default with two CRs is not the default: one CR is dropped, no more" stored "$(sl)"
check "  and admin:admin is refused" 401 "$(code -u admin:admin "http://127.0.0.1:$PORT/api/schema")"
printf 'cause=short_boots\r\nlogin=default\r\n' > /var/run/safe-mode
check "hostlink: login=default with one CR is safe_login default" default "$(sl admin:admin)"
rm -f /var/run/safe-mode
check "hostlink: no flag is safe_login none" none "$(sl)"
check "the next boot: the saved credential" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"
check "the Host port page is served" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/hostlink.js")"
rm -f /etc/scripts/host-autoneg.sh /etc/scripts/safe-mode.sh /var/run/host-autoneg

# A config store odi-oss recreated at boot (config-reseed.sh): the record in
# /etc/config/config-reseeded rides on GET /api/hostlink as `reseed`, read
# with no fork like the safe-mode record, and reseed-ack runs
# config-reseed.sh ack. The stub echoes it and removes the record, as the
# real one does.
rm -f /etc/scripts/config-reseed.sh /etc/config/config-reseeded
check "no record: reseed is null" yes "$(err "$(hl)" '"safemode":null,"reseed":null,"link"')"
check "without config-reseed.sh: reseed-ack is refused" yes \
	"$(err "$(hlpost 'action=reseed-ack')" 'this image has no /etc/scripts/config-reseed.sh')"
cat > /etc/scripts/config-reseed.sh <<'RESEED'
#!/bin/sh
echo "config-reseed.sh: $*"
[ "$1" = ack ] && rm -f /etc/config/config-reseeded
exit 0
RESEED
chmod +x /etc/scripts/config-reseed.sh
printf '%s\n' 'files=lastgood.xml lastgood_hs.xml' build=v1.17.0 uptime=9 > /etc/config/config-reseeded
check "the record of a recreated store reaches the page" yes \
	"$(err "$(hl)" '"reseed":{"files":"lastgood.xml lastgood_hs.xml","build":"v1.17.0","uptime":"9"}')"
check "  and /api/init carries it too" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/init")" '"reseed":{"files":"lastgood.xml lastgood_hs.xml"')"
check "a cross-site reseed-ack is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST --data 'action=reseed-ack' "http://127.0.0.1:$PORT/api/hostlink")"
check "the record is still there after the refused one" yes "$(err "$(hl)" '"reseed":{"files"')"
check "reseed-ack runs config-reseed.sh ack" yes \
	"$(err "$(hlpost 'action=reseed-ack')" '"ok":true,"output":"config-reseed.sh: ack')"
check "after the acknowledgement the page sees no record" yes "$(err "$(hl)" '"reseed":null')"
: > /etc/config/config-reseeded
check "an empty record is still a record" yes "$(err "$(hl)" '"reseed":{}')"
rm -f /etc/scripts/config-reseed.sh /etc/config/config-reseeded

# The SerDes mode of the same port (HOST_SERDES, host-serdes.sh): its state in
# /var/run/host-serdes rides on GET /api/hostlink, and four fixed verbs run
# the script (serdes-try with a validated mode, serdes-confirm, serdes-revert,
# serdes-status, which answers the key=value lines as `status`). The stub
# echoes what it was given. safe-mode.sh now clears a list: `cleared=` can be
# HOST_AUTONEG, HOST_SERDES, both with a comma, none or failed.
rm -f /etc/scripts/host-serdes.sh /var/run/host-serdes /etc/config/safe-mode
check "without host-serdes.sh: the SerDes block is not supported" yes \
	"$(err "$(hl)" '"serdes":{"supported":false,"state":{}}')"
for v in serdes-confirm serdes-revert serdes-status; do
	check "without the script: $v is refused" yes \
		"$(err "$(hlpost "action=$v")" 'this image has no /etc/scripts/host-serdes.sh')"
done
check "without the script: serdes-try is refused" yes \
	"$(err "$(hlpost 'action=serdes-try&mode=2500basex')" 'this image has no /etc/scripts/host-serdes.sh')"
cat > /etc/scripts/host-serdes.sh <<'SERDES'
#!/bin/sh
echo "host-serdes.sh: $*"
[ "$1" = confirm ] && [ -f /tmp/hostlink-refuse ] && { echo "host-serdes: no trial is running" >&2; exit 1; }
[ "$1" = status ] && printf '%s\n' setting=2500basex running=fiber1g phase=steady fallback=1 link=1 link_source=host_link 'message=no sync; "q" \ back'
exit 0
SERDES
chmod +x /etc/scripts/host-serdes.sh
printf '%s\n' setting=2500basex running=fiber1g phase=trial fallback=1 trial_mode=2500basex trial_deadline=420 \
	'event=fallback' 'message=no sync in 2500BASE-X; "quoted" \ back' > /var/run/host-serdes
r=$(hl)
check "the SerDes block is supported" yes "$(err "$r" '"serdes":{"supported":true,"state":{"setting":"2500basex","running":"fiber1g","phase":"trial","fallback":"1","trial_mode":"2500basex","trial_deadline":"420"')"
check "a quote and a backslash in the SerDes state are escaped" yes "$(err "$r" '; \"quoted\" \\ back"}}')"
check "the autoneg state is not mixed into it" yes "$(err "$r" '"serdes":{"supported":true,"state":{"setting":"2500basex"')"
for m in fiber1g 2500basex hisgmii sgmii auto; do
	check "serdes-try $m runs host-serdes.sh try $m" yes \
		"$(err "$(hlpost "action=serdes-try&mode=$m")" "\"ok\":true,\"output\":\"host-serdes.sh: try $m")"
done
check "serdes-try with another mode is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=serdes-try&mode=sideways' "http://127.0.0.1:$PORT/api/hostlink")"
check "serdes-try with an autoneg mode is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=serdes-try&mode=off' "http://127.0.0.1:$PORT/api/hostlink")"
check "serdes-try with no mode is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=serdes-try' "http://127.0.0.1:$PORT/api/hostlink")"
check "a mode with a shell word is refused, not passed on" 400 \
	"$(code -u "$AUTH" -X POST --data-urlencode 'action=serdes-try' --data-urlencode 'mode=hisgmii;id' "http://127.0.0.1:$PORT/api/hostlink")"
check "a verb the script has but the page does not is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=serdes-reapply' "http://127.0.0.1:$PORT/api/hostlink")"
check "serdes-confirm runs host-serdes.sh confirm" yes \
	"$(err "$(hlpost 'action=serdes-confirm')" 'host-serdes.sh: confirm')"
: > /tmp/hostlink-refuse
r=$(hlpost 'action=serdes-confirm')
check "a refused SerDes confirm is reported as not ok" yes "$(err "$r" '"ok":false')"
check "  ... with the reason the script gave" yes "$(err "$r" 'no trial is running')"
rm -f /tmp/hostlink-refuse
check "serdes-revert runs host-serdes.sh revert" yes \
	"$(err "$(hlpost 'action=serdes-revert')" 'host-serdes.sh: revert')"
r=$(hlpost 'action=serdes-status')
check "serdes-status answers the script lines as members" yes \
	"$(err "$r" '"status":{"setting":"2500basex","running":"fiber1g","phase":"steady","fallback":"1","link":"1","link_source":"host_link","message":"no sync; \"q\" \\ back"}')"
check "a cross-site SerDes verb is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST --data 'action=serdes-revert' "http://127.0.0.1:$PORT/api/hostlink")"
check "the autoneg verbs still go to host-autoneg.sh" yes \
	"$(err "$(hlpost 'action=confirm')" 'this image has no /etc/scripts/host-autoneg.sh')"
for c in HOST_SERDES HOST_AUTONEG,HOST_SERDES failed none; do
	printf '%s\n' short_boots=3 uptime=21 "cleared=$c" build=v1.13.0 > /etc/config/safe-mode
	check "safe mode: cleared=$c reaches the page whole" yes "$(err "$(hl)" "\"cleared\":\"$c\"")"
done
rm -f /etc/scripts/host-serdes.sh /var/run/host-serdes /etc/config/safe-mode

echo "== the management address trial: state, verbs, the store refused the keys"
# odi-oss mgmt-addr.sh applies a change of the five address keys as a trial and
# stores them only when its confirm arrives over a new address. The page reads
# its state through GET /api/netaddr, with no fork, together with the address
# the request came in on and the client; confirm is passed THOSE, from the
# socket. POST /api/config refuses the five keys while the script exists and
# this is not a safe-mode boot. The stub echoes its arguments.
na() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/netaddr"; }
napost() { curl -s -u "$AUTH" -X POST --data "$1" "http://127.0.0.1:$PORT/api/netaddr"; }
rm -f /etc/scripts/mgmt-addr.sh /var/run/mgmt-addr /var/run/safe-mode /etc/config/getfake
check "without the script: not supported, no state" yes \
	"$(err "$(na)" '"supported":false,"state":{},"via":"127.0.0.1"')"
check "without the script: try is refused" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR=10.1.1.1')" 'this image has no /etc/scripts/mgmt-addr.sh')"
check "without the script: the address key is stored as before" yes \
	"$(err "$(pt LAN_IP_ADDR 10.20.30.1)" '"ok":true,"value":"10.20.30.1"')"
cat > /etc/scripts/mgmt-addr.sh <<'NETADDR'
#!/bin/sh
echo "mgmt-addr.sh: $*"
[ "$1" = confirm ] && [ -f /tmp/netaddr-refuse ] && { echo "mgmt-addr: not confirmed: it arrived on an old address" >&2; exit 1; }
exit 0
NETADDR
chmod +x /etc/scripts/mgmt-addr.sh
printf '%s\n' phase=trial applied=1 trial_deadline=420 prev_ip=192.168.0.1 new_LAN_IP_ADDR=10.1.1.1 \
	'message=trying for 90 s: "quoted" \ back' > /var/run/mgmt-addr
r=$(na)
check "with the script: supported" yes "$(err "$r" '"supported":true')"
check "the state reaches the page" yes \
	"$(err "$r" '"phase":"trial","applied":"1","trial_deadline":"420","prev_ip":"192.168.0.1","new_LAN_IP_ADDR":"10.1.1.1","message":"trying for 90 s: \"quoted\" \\ back"')"
check "the address the request came in on, from the socket" yes "$(err "$r" '"via":"127.0.0.1","peer":"127.0.0.1"')"
check "the stick clock is there for the countdown" yes "$(err "$r" '"uptime":"')"
# Eight routes in the trial: the state file grows past 1 KiB (the keys under
# trial are kept twice) and the event and message after them must still arrive.
RT=$(awk 'BEGIN { for (i = 1; i <= 8; i++) printf "%s10.%d.0.0/16 via 192.168.1.%d", (i > 1) ? "," : "", i, i + 1 }')
printf '%s\n' phase=trial applied=1 "new_LAN_ROUTES=$RT" "prev_LAN_ROUTES=$RT" "tried_LAN_ROUTES=$RT" \
	"want_LAN_ROUTES=$RT" "old_LAN_ROUTES=$RT" "cur_LAN_ROUTES=$RT" event=applied 'message=eight routes in the trial' > /var/run/mgmt-addr
r=$(na)
check "a state file over 1 KiB still carries its last lines" yes \
	"$(err "$r" '"event":"applied","message":"eight routes in the trial"')"
printf '%s\n' phase=trial applied=1 trial_deadline=420 prev_ip=192.168.0.1 new_LAN_IP_ADDR=10.1.1.1 \
	'message=trying for 90 s: "quoted" \ back' > /var/run/mgmt-addr
check "try runs mgmt-addr.sh try with KEY=VALUE words" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR=10.1.1.1&LAN_SUBNET=255.255.0.0')" '"ok":true,"output":"mgmt-addr.sh: try LAN_IP_ADDR=10.1.1.1 LAN_SUBNET=255.255.0.0')"
check "the second address keys go through too" yes \
	"$(err "$(napost 'action=try&LAN_ENABLE_IP2=1&LAN_IP_ADDR2=172.20.0.1')" 'try LAN_ENABLE_IP2=1 LAN_IP_ADDR2=172.20.0.1')"
check "a key that is not an address key is not passed" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR=10.1.1.1&HOST_AUTONEG=off&LAN_SDS_MODE=4')" 'try LAN_IP_ADDR=10.1.1.1\u000a"')"
check "try with no address key is refused" yes \
	"$(err "$(napost 'action=try&HOST_AUTONEG=off')" 'no management address key to try')"
check "try with an unusable address is refused, nothing run" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR=1.2.3.999')" 'not valid for its type')"
check "try with an address that is not digits and dots is refused" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR=1.2.3.4;reboot')" 'digits and dots')"
check "try with an empty value is refused" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR2=')" 'cannot be empty')"
check "try with an unusable netmask is refused" yes \
	"$(err "$(napost 'action=try&LAN_SUBNET=255.0.255.0')" 'not valid for its type')"
check "try with the broadcast address of its mask is refused, as /api/config does" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR=192.168.1.255&LAN_SUBNET=255.255.255.0')" 'network or broadcast address')"
check "try with a second address equal to the first is refused" yes \
	"$(err "$(napost 'action=try&LAN_IP_ADDR=10.1.1.1&LAN_ENABLE_IP2=1&LAN_IP_ADDR2=10.1.1.1')" 'the same as the other management address')"
check "LAN_ENABLE_IP2 is 0 or 1" yes "$(err "$(napost 'action=try&LAN_ENABLE_IP2=2')" 'LAN_ENABLE_IP2 is 0 or 1')"
# The static routes ride the same trial: one argv word with its spaces and
# commas, judged by the same grammar as /api/config.
R1='default%20via%20192.168.1.254'
check "try passes LAN_ROUTES as one KEY=VALUE word, spaces and all" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=$R1")" 'try LAN_IP_ADDR=192.168.1.1 LAN_SUBNET=255.255.255.0 LAN_ROUTES=default via 192.168.1.254\u000a')"
check "commas inside the routes reach the script whole" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=10.0.0.0/8%20via%20192.168.1.3,172.16.0.0/12%20via%20192.168.1.2")" 'LAN_ROUTES=10.0.0.0/8 via 192.168.1.3,172.16.0.0/12 via 192.168.1.2')"
check "an empty LAN_ROUTES is tried: it is how the routes are turned off" yes \
	"$(err "$(napost 'action=try&LAN_ROUTES=')" '"ok":true,"output":"mgmt-addr.sh: try LAN_ROUTES=\u000a')"
check "all six keys fit one try" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ENABLE_IP2=1&LAN_IP_ADDR2=172.20.0.1&LAN_SUBNET2=255.255.0.0&LAN_ROUTES=default%20via%20172.20.0.9")" 'LAN_SUBNET2=255.255.0.0 LAN_ROUTES=default via 172.20.0.9')"
check "a route through a gateway outside the management subnets is refused, nothing run" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=default%20via%208.8.8.8")" 'outside the management subnets')"
check "a route to the network the stick is on is refused" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=192.168.1.0/24%20via%20192.168.1.254")" 'the network the stick is on')"
check "a route to the second network is refused while it is on" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ENABLE_IP2=1&LAN_IP_ADDR2=172.20.0.1&LAN_SUBNET2=255.255.0.0&LAN_ROUTES=172.20.0.0/16%20via%20192.168.1.254")" 'the network the stick is on')"
check "a longer prefix inside the stick network still passes" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=192.168.1.128/25%20via%20192.168.1.254")" 'LAN_ROUTES=192.168.1.128/25 via 192.168.1.254')"
check "the second subnet is not a gateway subnet while the second address is off" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ENABLE_IP2=0&LAN_IP_ADDR2=172.20.0.1&LAN_ROUTES=default%20via%20172.20.0.9")" 'outside the management subnets')"
check "a gateway that is the stick own address is refused" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=default%20via%20192.168.1.1")" 'address of the stick itself')"
check "a gateway that is the broadcast address is refused" yes \
	"$(err "$(napost "action=try&LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=default%20via%20192.168.1.255")" 'network or broadcast address')"
check "malformed routes are refused" yes \
	"$(err "$(napost 'action=try&LAN_ROUTES=10.0.0.1/8%20via%20192.168.1.3')" 'not valid for its type')"
check "routes with shell metacharacters are refused before the type" yes \
	"$(err "$(napost 'action=try&LAN_ROUTES=default%20via%201.2.3.4;reboot')" 'routes use digits, dots, slashes')"
check "routes with a quote or a newline are refused" yes \
	"$(err "$(napost 'action=try&LAN_ROUTES=default%20via%201.2.3.4%0Areboot')" 'routes use digits, dots, slashes')"
check "/api/config refuses LAN_ROUTES while the trial exists" yes \
	"$(err "$(post "LAN_ROUTES=$R1")" 'through the address trial')"
check "confirm passes the address and the client of this connection" yes \
	"$(err "$(napost 'action=confirm')" '"ok":true,"output":"mgmt-addr.sh: confirm 127.0.0.1 127.0.0.1')"
check "a confirm cannot name its own address in the request" yes \
	"$(err "$(napost 'action=confirm&via=10.1.1.1&LAN_IP_ADDR=10.1.1.1')" 'confirm 127.0.0.1 127.0.0.1\u000a"')"
: > /tmp/netaddr-refuse
r=$(napost 'action=confirm')
check "a refused confirm says so, ok false" yes "$(err "$r" '"ok":false')"
check "and why" yes "$(err "$r" 'it arrived on an old address')"
rm -f /tmp/netaddr-refuse
check "revert runs mgmt-addr.sh revert" yes "$(err "$(napost 'action=revert')" 'mgmt-addr.sh: revert')"
check "an unknown action is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=boot' "http://127.0.0.1:$PORT/api/netaddr")"
check "a cross-site POST is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST --data 'action=revert' "http://127.0.0.1:$PORT/api/netaddr")"
check "the state is readable without a fork on every poll" yes "$(err "$(na)" '"supported":true')"
# The store: while the script exists the five keys are refused by /api/config.
for k in LAN_IP_ADDR=10.20.30.1 LAN_SUBNET=255.255.255.0 LAN_ENABLE_IP2=1 LAN_IP_ADDR2=172.20.0.1 LAN_SUBNET2=255.255.255.0; do
	check "/api/config refuses ${k%%=*} while the trial exists" yes \
		"$(err "$(post "$k")" 'through the address trial')"
done
check "  ... and says so in the apply class too: no network action" yes \
	"$(err "$(post 'LAN_IP_ADDR=10.20.30.1')" '"needs":[]')"
check "another key is written as always" yes "$(err "$(post 'VLAN_MANU_TAG_VID=100')" '"name":"VLAN_MANU_TAG_VID","ok":true')"
# A safe-mode boot stores them directly: the rescue address is the way in.
printf '%s\n' short_boots=5 > /var/run/safe-mode
check "safe-mode boot: the trial is not offered" yes \
	"$(err "$(curl -s -u admin:admin "http://127.0.0.1:$PORT/api/netaddr")" '"supported":false')"
check "safe-mode boot: /api/config stores the address" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data-urlencode LAN_IP_ADDR=10.20.30.1 "http://127.0.0.1:$PORT/api/config")" '"ok":true,"value":"10.20.30.1"')"
check "safe-mode boot: /api/config stores LAN_ROUTES, judged against the same request" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data "LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=$R1" "http://127.0.0.1:$PORT/api/config")" '"name":"LAN_ROUTES","ok":true,"value":"default via 192.168.1.254"')"
check "safe-mode boot: a gateway outside the subnet is refused there too" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data "LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ROUTES=default%20via%208.8.8.8" "http://127.0.0.1:$PORT/api/config")" 'outside the management subnets')"
check "safe-mode boot: an empty LAN_ROUTES clears the key" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data 'LAN_ROUTES=' "http://127.0.0.1:$PORT/api/config")" '"name":"LAN_ROUTES","ok":true')"
check "safe-mode boot: LAN_ROUTES asks for the network action" yes \
	"$(err "$(curl -s -u admin:admin -X POST --data "LAN_ROUTES=$R1" "http://127.0.0.1:$PORT/api/config")" '"needs":["network"]')"
rm -f /var/run/safe-mode

# odi-oss identity-trial.sh tries a new ISP login and stores it once the line
# held. GET passes its status on, only when it is the one that says the seconds
# left; POST runs try, keep or revert; and /api/config refuses the login while
# a trial runs. The stub prints what it was given.
it() { curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/identity-trial"; }
itpost() { curl -s -u "$AUTH" -X POST --data "$1" "http://127.0.0.1:$PORT/api/identity-trial"; }
rm -f /etc/scripts/identity-trial.sh /var/run/identity-trial /tmp/idt-*
check "login trial, no script: not supported" '{"supported":false,"status":{}}' "$(it)"
check "login trial, no script: try is refused" yes "$(err "$(itpost 'action=try&LOID=x')" 'cannot try an ISP login')"
cat > /etc/scripts/identity-trial.sh <<'IDTRIAL'
#!/bin/sh
if [ "$1" = status ]; then
	[ -f /tmp/idt-hang ] && sleep 30
	cat /tmp/idt-status
	exit 0
fi
printf 'ran:'
for a in "$@"; do printf ' [%s]' "$a"; done
echo "$1" >> /tmp/idt-ran
[ -f /tmp/idt-refuse ] && { echo "identity-trial: a trial runs already" >&2; exit 1; }
exit 0
IDTRIAL
chmod +x /etc/scripts/identity-trial.sh
printf '%s\n' trial_file=absent phase=steady watcher=none > /tmp/idt-status
check "login trial, an older script: not supported" '{"supported":false,"status":{}}' "$(it)"
check "login trial, an older script: try is refused" yes "$(err "$(itpost 'action=try&LOID=x')" 'cannot try an ISP login')"
check "login trial, an older script: and never run" no "$([ -f /tmp/idt-ran ] && echo yes || echo no)"
printf '%s\n' phase=watching seconds_left=420 outcome= keys=GPON_SN,LOID light=yes > /tmp/idt-status
check "login trial: the status reaches the page" \
	'{"supported":true,"status":{"phase":"watching","seconds_left":"420","outcome":"","keys":"GPON_SN,LOID","light":"yes"}}' "$(it)"
check "login trial: each value is one word of its own, only the four keys go" yes \
	"$(err "$(itpost 'action=try&GPON_SN=ABCD00000002&GPON_PLOAM_PASSWD=&LOID=a%20b%3B%24(id)&LOID_PASSWD=x&VLAN_MANU_MODE=1')" \
	'{"ok":true,"output":"ran: [try] [GPON_SN=ABCD00000002] [GPON_PLOAM_PASSWD=] [LOID=a b;$(id)] [LOID_PASSWD=x]"}')"
check "login trial: --confirm only when asked for" yes "$(err "$(itpost 'action=try&confirm=1&LOID=x')" 'ran: [try] [--confirm] [LOID=x]"')"
rm -f /tmp/idt-ran
for bad in GPON_SN= GPON_SN=ABCD0000000 GPON_SN=ABCD0000000G GPON_PLOAM_PASSWD=xyz 'LOID=a%22b' 'LOID=a%0Ab' LOID=1234567890123456789012345 LOID_PASSWD=1234567890123; do
	check "login trial: refused, naming no value: $bad" '{"ok":false,"error":"a value is not valid for its key"}' "$(itpost "action=try&$bad&LOID_PASSWD=ok")"
done
check "login trial: try without a key is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=try&VLAN_MANU_MODE=1' "http://127.0.0.1:$PORT/api/identity-trial")"
check "login trial: an unknown action is refused" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=status' "http://127.0.0.1:$PORT/api/identity-trial")"
check "login trial: a cross-site POST is refused" 403 \
	"$(code -u "$AUTH" -H 'Origin: http://evil.example' -X POST --data 'action=keep' "http://127.0.0.1:$PORT/api/identity-trial")"
check "login trial: no login, no status" 401 "$(code "http://127.0.0.1:$PORT/api/identity-trial")"
check "login trial: none of those ran anything" no "$([ -f /tmp/idt-ran ] && echo yes || echo no)"
check "login trial: keep" '{"ok":true,"output":"ran: [keep]"}' "$(itpost action=keep)"
check "login trial: revert" '{"ok":true,"output":"ran: [revert]"}' "$(itpost action=revert)"
: > /tmp/idt-refuse
check "login trial: a refusal of the script, with its words" yes \
	"$(err "$(itpost action=keep)" '{"ok":false,"output":"ran: [keep]identity-trial: a trial runs already')"
: > /tmp/idt-hang
check "login trial: a status that hangs is an error, not an image without it" yes "$(err "$(it)" '{"error":"/etc/scripts/identity-trial.sh did not answer"}')"
rm -f /tmp/idt-hang /tmp/idt-refuse
# The store, while a trial runs: decided from the state file, with no fork.
idstate() { printf '%s\n' "$@" > /var/run/identity-trial; }
LIVE=$$
idstate phase=watching trial_deadline=900 "watcher=$LIVE"
for kv in GPON_SN=ABCD00000002 GPON_PLOAM_PASSWD= LOID=x LOID_PASSWD=x LOID_OLD=x LOID_PASSWD_OLD=x; do
	check "login trial running: /api/config refuses ${kv%%=*}" yes "$(err "$(pti "${kv%%=*}" "${kv#*=}")" 'a trial of the ISP login is running')"
done
check "login trial running: another key is written" yes "$(err "$(post 'VLAN_MANU_TAG_VID=100')" '"name":"VLAN_MANU_TAG_VID","ok":true')"
for s in "phase=steady trial_deadline= watcher=$LIVE" "phase=watching trial_deadline=900 watcher=" \
	"phase=storing trial_deadline=900 watcher=4194300" "phase=watching watcher=$LIVE"; do
	# shellcheck disable=SC2086  # one line per word
	idstate $s
	check "login stored as before: $s" yes "$(err "$(pti GPON_SN ABCD00000002)" '"name":"GPON_SN","ok":true')"
done
check "the login trial module is served" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/identitytrial.js")"
rm -f /etc/scripts/identity-trial.sh /var/run/identity-trial /tmp/idt-*

check "the netaddr page module is served" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/netaddr.js")"
check "the static routes editor module is served" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/lanroutes.js")"
check "the service lanes module is served" 200 "$(code -u "$AUTH" "http://127.0.0.1:$PORT/lanes.js")"
rm -f /etc/scripts/mgmt-addr.sh /var/run/mgmt-addr

echo "== request deadlines, and a body that is not what it declared"
U="http://127.0.0.1:$PORT"

# SO_RCVTIMEO bounds one read(), so a client sending a byte every second never
# tripped it and held the single thread for hours. The request has a deadline
# of its own (REQUEST_DEADLINE_MS, 10 s): the connection is closed on it even
# though bytes keep arriving. The probe sends one byte a second and reports
# whether the server hung up within 15 s.
slow=$(python3 - "$PORT" <<'PY'
import socket, sys, time
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
t0 = time.time()
req = b"GET /api/schema HTTP/1.0\r\nX-Pad: " + b"a" * 200
closed = None
for b in req:
    try:
        s.sendall(bytes([b]))
        s.settimeout(0.05)
        try:
            if s.recv(1) == b"":
                closed = time.time() - t0
                break
        except socket.timeout:
            pass
    except OSError:
        closed = time.time() - t0
        break
    time.sleep(1.0)
    if time.time() - t0 > 25:
        break
print("closed" if closed is not None and closed < 15 else "open")
PY
)
check "a client that dribbles bytes is cut off by the request deadline" closed "$slow"
check "and the server answers right after" 200 "$(code -u "$AUTH" "$U/api/schema")"

# More body than declared: `left = want - have` wrapped to four billion and the
# loop wrote whatever came next into /tmp until it was full. The extra bytes
# are not part of the body now. Ten declared, four thousand sent in one segment.
over=$(python3 - "$PORT" "$AUTH" /tmp/small.tar <<'PY'
import base64, socket, sys
port, auth = int(sys.argv[1]), sys.argv[2]
img = open(sys.argv[3], "rb").read()
cred = base64.b64encode(auth.encode()).decode()
s = socket.create_connection(("127.0.0.1", port), timeout=10)
s.sendall(b"POST /api/upload HTTP/1.0\r\nAuthorization: Basic " + cred.encode() +
          b"\r\nContent-Length: " + str(len(img)).encode() + b"\r\n\r\n" + img + b"A" * 4000)
out = b""
while True:
    d = s.recv(4096)
    if not d:
        break
    out += d
print(out.decode("utf-8", "replace").split("\r\n\r\n", 1)[-1])
PY
)
check "bytes past the declared length are not part of the upload" yes "$(err "$over" "\"ok\":true,\"bytes\":$SMALL_BYTES")"
check "and the file is exactly the declared length" "$SMALL_BYTES" "$(wc -c < /tmp/img.upload.tar | tr -d ' ')"

# A write in progress reads that file. The state file is the script's own
# (fwu_starter.sh): running, a live pid.
sleep 300 &
LIVE=$!
printf 'running %s 1\n' "$LIVE" > /tmp/fwu.state
check "an upload is refused while a firmware write is running" 409 \
	"$(code -u "$AUTH" -X POST --data-binary 'x' "$U/api/upload")"
check "and the image it was reading is untouched" "$SMALL_BYTES" "$(wc -c < /tmp/img.upload.tar | tr -d ' ')"
# Nor does a second write get as far as the file the job reopens after the
# erase: it is refused before anything is hashed, moved or removed.
r=$(curl -s -w ' %{http_code}' -u "$AUTH" -X POST -d "action=write&partition=1&sha256=$(sha256sum /tmp/small.tar | cut -d' ' -f1)" "$U/api/firmware")
check "a write is refused while a firmware write is running" 409 "${r##* }"
check "and says why" yes "$(err "$r" 'a firmware write is running; wait for it to finish')"
check "and the image the job reads is still there" "$SMALL_BYTES" "$(wc -c < /tmp/img.upload.tar | tr -d ' ')"
# The same state refuses a reboot: nothing is rebooted under a running write.
r=$(curl -s -u "$AUTH" -X POST -d 'action=reboot&partition=' "$U/api/firmware")
check "a reboot is refused while a firmware write is running" 409 \
	"$(code -u "$AUTH" -X POST -d 'action=reboot&partition=' "$U/api/firmware")"
check "and says why" yes "$(err "$r" '"ok":false,"error":"a firmware write is running; rebooting now')"
kill "$LIVE" 2>/dev/null || true
wait "$LIVE" 2>/dev/null || true
check "a state naming a dead process does not block an upload" 200 \
	"$(code -u "$AUTH" -X POST --data-binary @/tmp/small.tar "$U/api/upload")"
rm -f /tmp/fwu.state

# The upload name is made fresh, not opened through whatever is there.
echo keep > /tmp/target.keep
rm -f /tmp/img.upload.tar
ln -s /tmp/target.keep /tmp/img.upload.tar
check "an upload through a planted link still succeeds" 200 \
	"$(code -u "$AUTH" -X POST --data-binary @/tmp/small.tar "$U/api/upload")"
check "but does not write through the link" keep "$(cat /tmp/target.keep)"
check "and the image is a regular file" yes "$([ -f /tmp/img.upload.tar ] && [ ! -L /tmp/img.upload.tar ] && echo yes || echo no)"
rm -f /tmp/target.keep /tmp/img.upload.tar

# A field that does not fit its buffer is an error, not a prefix: cut at the
# buffer (1279 bytes, VALUE_MAX) it was validated, written and read back against itself, and reported
# saved.
long=$(python3 -c 'print("x" * 1400)')
r=$(post "SNMP_SYS_NAME=$long")
check "a value too long for its buffer is refused" yes "$(err "$r" 'too long')"
check "and is not reported as saved" no "$(err "$r" '"ok":true' | grep -q '^yes' && echo yes || echo no)"
mid=$(python3 -c 'print("y" * 40)')
r=$(post "SNMP_SYS_NAME=$mid&GPON_SN=ODI012345678&_confirm=identity")
check "a long value before _confirm does not hide the confirmation" yes \
	"$(err "$r" '"name":"GPON_SN","ok":true')"
check "a value too long for form_get is not truncated into a match" 400 \
	"$(code -u "$AUTH" -X POST --data 'action=writeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&partition=1' "$U/api/firmware")"
echo "== a child that outlives its output must not hold the daemon"
U="http://127.0.0.1:$PORT"
cp /bin/omcicli /tmp/omcicli.kept
# Prints more than the 32 KB answer buffer, then waits on something that never
# comes: the drain used to stop at "full" and block in waitpid() for the sleep.
cat > /bin/omcicli <<'STUB'
#!/bin/sh
head -c 40000 /dev/zero | tr '\0' x
sleep 30
STUB
t0=$(date +%s)
r=$(curl -s --max-time 25 -u "$AUTH" "$U/api/omci?cmd=me&me=84")
t1=$(date +%s)
check "a child that fills the buffer and then hangs is cut off in a few seconds" yes \
	"$([ $((t1 - t0)) -lt 10 ] && echo yes || echo "no: $((t1 - t0)) s")"
check "and the answer says it timed out, with what fit" yes "$(err "$r" 'timed out')"
# Closes its output and then does not exit: EOF, then a blocking waitpid().
cat > /bin/omcicli <<'STUB'
#!/bin/sh
echo started
exec >&- 2>&-
sleep 30
STUB
t0=$(date +%s)
r=$(curl -s --max-time 25 -u "$AUTH" "$U/api/omci?cmd=me&me=84")
t1=$(date +%s)
check "a child that closes its output and hangs is cut off in a few seconds" yes \
	"$([ $((t1 - t0)) -lt 10 ] && echo yes || echo "no: $((t1 - t0)) s")"
check "and the server answers right after" 200 "$(code -u "$AUTH" "$U/api/schema")"
# Never silent for long and never done: a bound on silence alone let it hold
# the daemon until it ended by itself, 20 s here.
cat > /bin/omcicli <<'STUB'
#!/bin/sh
i=0
while [ $i -lt 80 ]; do echo x; sleep 0.25; i=$((i + 1)); done
STUB
t0=$(date +%s)
r=$(curl -s --max-time 25 -u "$AUTH" "$U/api/omci?cmd=me&me=84")
t1=$(date +%s)
check "a child that keeps writing is cut off in a few seconds" yes \
	"$([ $((t1 - t0)) -lt 10 ] && echo yes || echo "no: $((t1 - t0)) s")"
check "and the answer says it timed out" yes "$(err "$r" 'timed out')"
check "  not before its time" yes "$([ $((t1 - t0)) -ge 1 ] && echo yes || echo no)"
check "  and it has what was written until then" yes \
	"$(case $r in *'x\u000ax\u000ax'*) echo yes ;; *) echo "no: $r" ;; esac)"
# SIGPIPE is the default again in a child (the daemon ignores it itself).
cat > /bin/omcicli <<'STUB'
#!/bin/sh
grep SigIgn /proc/self/status
STUB
r=$(curl -s -u "$AUTH" "$U/api/omci?cmd=me&me=84")
sigign=$(printf '%s' "$r" | sed -n 's/.*SigIgn:\\u0009\([0-9a-f]*\).*/\1/p')
check "the child reported its signal mask" yes "$([ -n "$sigign" ] && echo yes || echo "no: $r")"
check "a child does not inherit an ignored SIGPIPE" 0 \
	"$(( 0x${sigign:-1} & 0x1000 ))"
cp /tmp/omcicli.kept /bin/omcicli
rm -f /tmp/omcicli.kept

echo "== validation vectors"
# scripts/fixtures/validation-vectors.tsv is the table of what every input
# accepts and refuses; scripts/web-check.mjs runs the same rows through the
# page. A row is posted to the route that owns the input, and what comes back
# must be the table's word: ok accepted, bad refused.
VEC=scripts/fixtures/validation-vectors.tsv
store_set DNS_SERVERS ''
# The gateway of a LAN_ROUTES row is judged against the stored management
# addresses, which the checks above left changed: put the stock ones back.
curl -s -u "$AUTH" -X POST --data 'LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ENABLE_IP2=0' \
	"http://127.0.0.1:$PORT/api/config" > /dev/null
cp /etc/config/confd.auth /etc/config/confd.auth.vec
rm -f /etc/config/dropbear.d/authorized_keys /etc/config/confd.hosts
vec_n=0
vec_bad=0
# Tabs become a separator that is not whitespace, or read would fold the empty
# fields (a row with no name, or no value) into their neighbours.
while IFS=$'\037' read -r kind name value expect why; do
	case "$kind" in ''|'#'*|kind) continue ;; esac
	vec_n=$((vec_n + 1))
	got=bad
	case "$kind" in
	key)
		r=$(curl -s -u "$AUTH" -X POST --data "$name=$value&_confirm=identity" "http://127.0.0.1:$PORT/api/config")
		case "$r" in *'"ok":true'*) got=ok ;; esac ;;
	password)
		c=$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" -X POST --data "current=${AUTH#*:}&user=$name&password=$value" "http://127.0.0.1:$PORT/api/password")
		[ "$c" = 200 ] && got=ok
		# put the credential back so the next row, and the checks after, still sign in
		cp /etc/config/confd.auth.vec /etc/config/confd.auth ;;
	sshkey)
		c=$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" -X POST --data "key=$value" "http://127.0.0.1:$PORT/api/sshkeys")
		[ "$c" = 200 ] && got=ok ;;
	hostname)
		c=$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" -X POST --data "name=$value" "http://127.0.0.1:$PORT/api/hosts")
		[ "$c" = 200 ] && got=ok ;;
	ping)
		c=$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" -X POST --data "host=$value" "http://127.0.0.1:$PORT/api/ping")
		[ "$c" = 200 ] && got=ok ;;
	me)
		c=$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=$value")
		[ "$c" = 200 ] && got=ok ;;
	entity)
		c=$(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" "http://127.0.0.1:$PORT/api/omci?cmd=me&me=84&entity=$value")
		[ "$c" = 200 ] && got=ok ;;
	esac
	# What the daemon accepted is stored, and a host name is judged against it.
	[ "$kind $name $got" = "key DNS_SERVERS ok" ] && store_set DNS_SERVERS "${value//%20/ }"
	if [ "$got" != "$expect" ]; then
		vec_bad=$((vec_bad + 1))
		check "vector $kind $name ${value:0:40} ($why)" "$expect" "$got"
	fi
done < <(tr '\t' '\037' < "$VEC")
mv /etc/config/confd.auth.vec /etc/config/confd.auth
rm -f /etc/config/dropbear.d/authorized_keys /etc/config/confd.hosts
store_set DNS_SERVERS ''
check "$vec_n validation vectors agree with the daemon" 0 "$vec_bad"
check "the credential survived the password vectors" 200 \
	"$(code -u "$AUTH" "http://127.0.0.1:$PORT/api/schema")"

# What a vector cannot say: a refusal that depends on the request, or on bytes.
# The second management address while it is on must differ from the first.
check "the second address equal to the first, in one request, is refused" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'LAN_ENABLE_IP2=1&LAN_IP_ADDR=192.168.1.1&LAN_IP_ADDR2=192.168.1.1' "http://127.0.0.1:$PORT/api/config")" 'the same as the other management address')"
check "the second address on while it differs from the first is accepted" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'LAN_ENABLE_IP2=1&LAN_IP_ADDR=192.168.1.1&LAN_IP_ADDR2=192.168.100.1' "http://127.0.0.1:$PORT/api/config")" '"name":"LAN_IP_ADDR2","ok":true')"
check "equal while the second address is off is accepted" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'LAN_ENABLE_IP2=0&LAN_IP_ADDR2=192.168.1.1' "http://127.0.0.1:$PORT/api/config")" '"name":"LAN_IP_ADDR2","ok":true')"
# The management VLAN: the address is judged against the management subnets of
# the same request (the LAN keys ride along so the check does not depend on
# what the flash stand-in holds), and the VID needs it.
VL='LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ENABLE_IP2=0&LAN_IP_ADDR2=&LAN_SUBNET2=255.255.255.0'
check "management VLAN: a VID and an address off the management subnet are accepted" yes \
	"$(err "$(post "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.40.2/30")" '"name":"MGMT_VLAN_ADDR","ok":true')"
check "management VLAN: and the VID with it" yes \
	"$(err "$(post "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.40.2/30")" '"name":"MGMT_VLAN","ok":true')"
check "management VLAN: a VID with no address in the request or the store is refused" yes \
	"$(err "$(post 'MGMT_VLAN=100')" 'needs its address')"
check "management VLAN: an empty address with the VID in the same request is refused" yes \
	"$(err "$(post 'MGMT_VLAN=100&MGMT_VLAN_ADDR=')" 'needs its address')"
check "management VLAN: an address with no length counts as none" yes \
	"$(err "$(post 'MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.40.2')" 'not valid for its type')"
check "management VLAN: the address in the management subnet is refused, naming it" yes \
	"$(err "$(post "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.1.5/24")" 'overlaps the management subnet 192.168.1.0')"
check "management VLAN: a wider network that contains it is refused" yes \
	"$(err "$(post "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.0.9/16")" 'overlaps the management subnet')"
check "management VLAN: a narrower network inside it is refused" yes \
	"$(err "$(post "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.1.200/25")" 'overlaps the management subnet')"
check "management VLAN: the next /24 is accepted" yes \
	"$(err "$(post "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.2.5/24")" '"name":"MGMT_VLAN_ADDR","ok":true')"
check "management VLAN: the same network is accepted while the VLAN is off" yes \
	"$(err "$(post "$VL&MGMT_VLAN=0&MGMT_VLAN_ADDR=192.168.1.5/24")" '"name":"MGMT_VLAN_ADDR","ok":true')"
V2='LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_IP_ADDR2=172.20.0.1&LAN_SUBNET2=255.255.0.0'
check "management VLAN: the second management subnet is kept clear while it is on" yes \
	"$(err "$(post "$V2&LAN_ENABLE_IP2=1&MGMT_VLAN=100&MGMT_VLAN_ADDR=172.20.5.5/24")" 'overlaps the second management subnet 172.20.0.0')"
check "management VLAN: and not while it is off" yes \
	"$(err "$(post "$V2&LAN_ENABLE_IP2=0&MGMT_VLAN=100&MGMT_VLAN_ADDR=172.20.5.5/24")" '"name":"MGMT_VLAN_ADDR","ok":true')"
check "management VLAN: a second address network.sh would not use keeps nothing out" yes \
	"$(err "$(post 'LAN_IP_ADDR=192.168.1.1&LAN_SUBNET=255.255.255.0&LAN_ENABLE_IP2=1&LAN_IP_ADDR2=172.20.0.0&LAN_SUBNET2=255.255.0.0&MGMT_VLAN=100&MGMT_VLAN_ADDR=172.20.5.5/24')" '"name":"MGMT_VLAN_ADDR","ok":true')"
touch /etc/config/lan-ip
check "management VLAN: with the lan-ip override the subnets are not judged" yes \
	"$(err "$(post "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.1.5/24")" '"name":"MGMT_VLAN_ADDR","ok":true')"
rm -f /etc/config/lan-ip
# A stored VLAN is judged when its address is rewritten alone, and an empty
# address is refused while it stays on.
store_set MGMT_VLAN 100
check "management VLAN: a stored VID judges an address written alone" yes \
	"$(err "$(post "$VL&MGMT_VLAN_ADDR=192.168.1.5/24")" 'overlaps the management subnet')"
check "management VLAN: clearing the address of a stored VLAN is refused" yes \
	"$(err "$(post 'MGMT_VLAN_ADDR=')" 'needs its address')"
check "management VLAN: clearing both is accepted" yes \
	"$(err "$(post 'MGMT_VLAN=&MGMT_VLAN_ADDR=')" '"name":"MGMT_VLAN_ADDR","ok":true')"
store_set MGMT_VLAN ''
# LAN_ROUTES with a gateway on the management VLAN network (odi-oss#457): a
# subnet the stick holds while the VLAN is configured, judged from this request
# else the store, the way the second management subnet is.
VR='MGMT_VLAN=2104&MGMT_VLAN_ADDR=192.168.2.254/24'
RV10='LAN_ROUTES=10.0.0.0/8%20via%20192.168.2.150'
store_set LAN_ROUTES ''
store_set MGMT_VLAN_ADDR ''
check "VLAN routes: a gateway on the VLAN network is accepted with the VLAN in the same request" yes \
	"$(err "$(post "$VL&$VR&$RV10")" '"name":"LAN_ROUTES","ok":true')"
check "VLAN routes: the same gateway with no VLAN is refused as outside the management subnets" yes \
	"$(err "$(post "$VL&$RV10")" 'outside the management subnets')"
check "VLAN routes: ... and with the VLAN off in the same request" yes \
	"$(err "$(post "$VL&MGMT_VLAN=0&MGMT_VLAN_ADDR=192.168.2.254/24&$RV10")" 'outside the management subnets')"
check "VLAN routes: ... and with the VLAN but no address" yes \
	"$(err "$(post "$VL&MGMT_VLAN=2104&MGMT_VLAN_ADDR=&$RV10")" 'outside the management subnets')"
check "VLAN routes: a VLAN network that overlaps the first subnet is no subnet for a gateway" yes \
	"$(err "$(post "$VL&MGMT_VLAN=2104&MGMT_VLAN_ADDR=192.168.1.200/25&LAN_ROUTES=default%20via%20192.168.1.250")" 'overlaps the management subnet')"
check "VLAN routes: the VLAN address of the stick is not a gateway" yes \
	"$(err "$(post "$VL&$VR&LAN_ROUTES=10.0.0.0/8%20via%20192.168.2.254")" 'address of the stick itself')"
check "VLAN routes: nor the broadcast address of the VLAN network" yes \
	"$(err "$(post "$VL&$VR&LAN_ROUTES=10.0.0.0/8%20via%20192.168.2.255")" 'network or broadcast address')"
check "VLAN routes: a destination that is the VLAN network is refused" yes \
	"$(err "$(post "$VL&$VR&LAN_ROUTES=192.168.2.0/24%20via%20192.168.1.254")" 'the network the stick is on')"
check "VLAN routes: a gateway on either subnet in one list is accepted" yes \
	"$(err "$(post "$VL&$VR&LAN_ROUTES=default%20via%20192.168.1.254,10.0.0.0/8%20via%20192.168.2.150")" '"name":"LAN_ROUTES","ok":true')"
# The stored VLAN judges a route written alone, and the stored route judges a
# change of the VLAN.
store_set MGMT_VLAN 2104
store_set MGMT_VLAN_ADDR 192.168.2.254/24
check "VLAN routes: a stored VLAN judges a route written alone" yes \
	"$(err "$(post "$VL&$RV10")" '"name":"LAN_ROUTES","ok":true')"
store_set LAN_ROUTES '10.0.0.0/8 via 192.168.2.150'
check "VLAN routes: removing the VLAN under a stored route that needs it is refused, and says so" yes \
	"$(err "$(post 'MGMT_VLAN=')" 'the static routes would be turned off with this setting')"
check "VLAN routes: ... also by 0" yes \
	"$(err "$(post 'MGMT_VLAN=0')" 'change LAN_ROUTES')"
check "VLAN routes: moving the VLAN address to another network is refused too" yes \
	"$(err "$(post "$VL&MGMT_VLAN_ADDR=172.16.5.5/16")" 'the static routes would be turned off')"
check "VLAN routes: ... but another address on the same network is fine" yes \
	"$(err "$(post "$VL&MGMT_VLAN_ADDR=192.168.2.253/24")" '"name":"MGMT_VLAN_ADDR","ok":true')"
check "VLAN routes: ... and a new VID" yes \
	"$(err "$(post "$VL&MGMT_VLAN=2105")" '"name":"MGMT_VLAN","ok":true')"
check "VLAN routes: removing the routes in the same request lets the VLAN go" yes \
	"$(err "$(post "$VL&MGMT_VLAN=&MGMT_VLAN_ADDR=&LAN_ROUTES=")" '"name":"MGMT_VLAN","ok":true')"
store_set LAN_ROUTES 'default via 192.168.1.254'
check "VLAN routes: routes that do not need the VLAN do not hold it" yes \
	"$(err "$(post 'MGMT_VLAN=')" '"name":"MGMT_VLAN","ok":true')"
# A server on the VLAN network is reachable while the VLAN is configured.
store_set LAN_ROUTES ''
check "VLAN routes: a time server on the VLAN network is accepted with the VLAN" yes \
	"$(err "$(post "$VL&$VR&NTP_SERVER=192.168.2.10")" '"name":"NTP_SERVER","ok":true')"
check "VLAN routes: ... and has no route without it" yes \
	"$(err "$(post "$VL&MGMT_VLAN=0&NTP_SERVER=192.168.2.10")" 'No route to 192.168.2.10')"
check "VLAN routes: the VLAN address of the stick is not a server" yes \
	"$(err "$(post "$VL&$VR&NTP_SERVER=192.168.2.254")" 'Not the stick itself')"
store_set MGMT_VLAN ''
store_set MGMT_VLAN_ADDR ''
store_set LAN_ROUTES ''
check "management VLAN: /api/firmware says whether the image has the switch parameter" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" "\"mgmt_vlan\":$([ -e /sys/module/odi_switch/parameters/mgmt_vlan ] && echo true || echo false)")"
# The same answer says whether the image has VLAN_MANU_OUTER_VID, from flash get.
# One answer is kept, so the second daemon below is the one that sees the key.
check "outer VLAN: a firmware without the key is told as such" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"outer_vid":false')"
check "own line: a firmware without ODI_OWN_LINE is told as such" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PORT/api/firmware")" '"own_line":false')"
echo 'ODI_OWN_LINE=' >> /etc/config/getfake
echo 'VLAN_MANU_OUTER_VID=' >> /etc/config/getfake
echo VLAN_MANU_OUTER_VID > /etc/config/getfail
# A VLAN the OLT uses for a service is refused. The switch driver reports the
# list in a file this build reads from /tmp (build/confd-svcvids-test, the same
# daemon with two paths changed), and the same daemon says it in /api/firmware.
SVBIN=build/confd-svcvids-test
[ -x "$SVBIN" ] || { echo "no $SVBIN -- run 'make confd' first" >&2; exit 1; }
SVPORT=$((PORT + 2))
SV="http://127.0.0.1:$SVPORT"
rm -f /tmp/confd-service-vids /tmp/confd-mgmt-vlan-clash /tmp/confd-tz
qemu-mips-static "$SVBIN" "$SVPORT" "$HWMON" &
SVDAEMON=$!
trap 'kill $DAEMON $SVDAEMON 2>/dev/null || true' EXIT
for _ in $(seq 40); do
	[ "$(code "$SV/login")" = 200 ] && break
	sleep 0.25
done
svpost() { curl -s -u "$AUTH" -X POST --data "$1" "$SV/api/config"; }
check "outer VLAN: a flash that does not answer leaves it out" yes \
	"$(err "$(curl -s -u "$AUTH" "$SV/api/firmware")" '"mgmt_vlan_clash":0,"own_line":true,"defaultauth"')"
rm -f /etc/config/getfail
check "outer VLAN: and is asked again, the key there but not set" yes \
	"$(err "$(curl -s -u "$AUTH" "$SV/api/firmware")" '"outer_vid":true')"
check "own line: the key there but never set is said" yes \
	"$(err "$(curl -s -u "$AUTH" "$SV/api/firmware")" '"own_line":true')"
store_set ODI_OWN_LINE ''
store_set VLAN_MANU_OUTER_VID ''
# /api/ntp "tz" is the first line of the file the zone is applied in (this
# build reads /tmp/confd-tz instead of /etc/TZ): "" without the file, the line
# as it is, escaped, and "" for a line longer than the 64 characters tz.sh allows.
svntp() { curl -s -u "$AUTH" "$SV/api/ntp"; }
check "tz: no file, an empty tz" yes "$(err "$(svntp)" ',"tz":""}')"
printf 'ICT-7\n' > /tmp/confd-tz
check "tz: the first line of the file" yes "$(err "$(svntp)" ',"tz":"ICT-7"}')"
printf 'CET-1CEST,M3.5.0,M10.5.0/3\nsecond line\n' > /tmp/confd-tz
check "tz: only the first line, rules kept" yes "$(err "$(svntp)" ',"tz":"CET-1CEST,M3.5.0,M10.5.0/3"}')"
printf 'BRT3' > /tmp/confd-tz
check "tz: a file with no newline" yes "$(err "$(svntp)" ',"tz":"BRT3"}')"
printf 'X"\\<b>\n' > /tmp/confd-tz
check "tz: quotes and backslashes are escaped, never echoed raw" yes "$(err "$(svntp)" ',"tz":"X\"\\<b>"}')"
printf '%s\n' "$(printf 'A%.0s' $(seq 65))" > /tmp/confd-tz
check "tz: a line over 64 characters is not passed on" yes "$(err "$(svntp)" ',"tz":""}')"
: > /tmp/confd-tz
check "tz: an empty file is an empty tz" yes "$(err "$(svntp)" ',"tz":""}')"
rm -f /tmp/confd-tz
# A bundle script that does not end in time (3 s in this build) is asked to end
# first, so its trap removes the work directory, while it waits for a command
# as the real one does. One that ignores that is killed 8 s later, with what it
# started. Any other script is killed alone and at once, as before: a job it
# left running is not in its way (the flash starter leaves one).
cat > /etc/scripts/diag-bundle.sh <<'STUB'
#!/bin/sh
if [ -f /tmp/diag-stub.deaf ]; then
	trap '' TERM
	sleep 41 &
	echo $! > /tmp/diag-stub.job
	sleep 42
	exit 1
fi
mkdir -p /tmp/diag-stub.work
trap 'rm -rf /tmp/diag-stub.work; echo cleaned > /tmp/diag-stub.done' EXIT
trap 'exit 1' TERM
sleep 40
STUB
chmod +x /etc/scripts/diag-bundle.sh
rm -f /tmp/diag-stub.done /tmp/diag-stub.deaf
t0=$(date +%s)
r=$(curl -s -m 40 -u "$AUTH" "$SV/api/diag")
t1=$(date +%s)
check "a bundle past its bound says so" yes "$(err "$r" 'did not finish in time')"
check "  and its script cleaned up before it ended" "cleaned, no work directory" \
	"$(cat /tmp/diag-stub.done 2>/dev/null), $([ -e /tmp/diag-stub.work ] && echo work directory left || echo no work directory)"
check "  without waiting out the 8 s it had for that" yes \
	"$([ $((t1 - t0)) -lt 8 ] && echo yes || echo "no: $((t1 - t0)) s")"
touch /tmp/diag-stub.deaf
t0=$(date +%s)
r=$(curl -s -m 40 -u "$AUTH" "$SV/api/diag")
t1=$(date +%s)
check "a bundle script that ignores the request to end is killed" yes "$(err "$r" 'did not finish in time')"
check "  after its 8 s and not much more" yes \
	"$([ $((t1 - t0)) -ge 10 ] && [ $((t1 - t0)) -lt 18 ] && echo yes || echo "no: $((t1 - t0)) s")"
check "  with the job it started" gone \
	"$(kill -0 "$(cat /tmp/diag-stub.job)" 2>/dev/null && echo running || echo gone)"
rm -rf /etc/scripts/diag-bundle.sh /tmp/diag-stub.done /tmp/diag-stub.deaf /tmp/diag-stub.job /tmp/diag-stub.work
cp /bin/omcicli /tmp/omcicli.kept
cat > /bin/omcicli <<'STUB'
#!/bin/sh
sleep 30 > /dev/null 2>&1 &
echo $! > /tmp/omcicli.job
sleep 31
STUB
r=$(curl -s -m 25 -u "$AUTH" "$SV/api/omci?cmd=me&me=84")
check "another command past its bound is killed alone, its job goes on" running \
	"$(kill -0 "$(cat /tmp/omcicli.job)" 2>/dev/null && echo running || echo gone)"
kill "$(cat /tmp/omcicli.job)" 2>/dev/null || true
cp /tmp/omcicli.kept /bin/omcicli
rm -f /tmp/omcicli.kept /tmp/omcicli.job
check "tz: the answer is still one JSON object with now and ntp" yes "$(err "$(svntp)" '{"now":1')"
check "management VLAN, OLT services: no list, nothing refused" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=2&MGMT_VLAN_ADDR=192.168.40.2/30")" '"name":"MGMT_VLAN","ok":true')"
printf '2,100-110,4000\n' > /tmp/confd-service-vids
check "management VLAN, OLT services: a VID the OLT uses is refused, and says why" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=2&MGMT_VLAN_ADDR=192.168.40.2/30")" 'VLAN 2 is used by the OLT for a service: pick another VLAN ID')"
check "management VLAN, OLT services: the inside of a range is refused" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=105&MGMT_VLAN_ADDR=192.168.40.2/30")" 'VLAN 105 is used by the OLT for a service')"
check "management VLAN, OLT services: the first of a range is refused" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.40.2/30")" 'VLAN 100 is used by')"
check "management VLAN, OLT services: and the last" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=110&MGMT_VLAN_ADDR=192.168.40.2/30")" 'VLAN 110 is used by')"
check "management VLAN, OLT services: the last entry is refused" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=4000&MGMT_VLAN_ADDR=192.168.40.2/30")" 'VLAN 4000 is used by')"
check "management VLAN, OLT services: the address of a refused VID is refused with it" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=2&MGMT_VLAN_ADDR=192.168.40.2/30")" '"name":"MGMT_VLAN_ADDR","ok":false')"
check "management VLAN, OLT services: a VID beside the entries is accepted (2 is not 20)" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=20&MGMT_VLAN_ADDR=192.168.40.2/30")" '"name":"MGMT_VLAN","ok":true')"
check "management VLAN, OLT services: and one past a range" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=111&MGMT_VLAN_ADDR=192.168.40.2/30")" '"name":"MGMT_VLAN","ok":true')"
check "management VLAN, OLT services: off is never refused for it" yes \
	"$(err "$(svpost "MGMT_VLAN=0")" '"name":"MGMT_VLAN","ok":true')"
# The VID the driver already keeps out is the stored setting: not refused, so
# the address can still be changed (network.sh leaves it alone too).
printf '100\n' > /tmp/confd-mgmt-vlan-clash
check "management VLAN, OLT services: the VID the driver keeps out is not refused" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=100&MGMT_VLAN_ADDR=192.168.41.2/30")" '"name":"MGMT_VLAN_ADDR","ok":true')"
check "management VLAN, OLT services: another VID of the list still is, while one is held" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=105&MGMT_VLAN_ADDR=192.168.40.2/30")" 'VLAN 105 is used by')"
rm -f /tmp/confd-mgmt-vlan-clash
printf 'junk,,x-y,2-\n' > /tmp/confd-service-vids
check "management VLAN, OLT services: a list it cannot read refuses nothing" yes \
	"$(err "$(svpost "$VL&MGMT_VLAN=2&MGMT_VLAN_ADDR=192.168.40.2/30")" '"name":"MGMT_VLAN","ok":true')"
printf '2,100-110,4000\n' > /tmp/confd-service-vids
printf '100\n' > /tmp/confd-mgmt-vlan-clash
FWS=$(curl -s -u "$AUTH" "$SV/api/firmware")
check "management VLAN, OLT services: /api/firmware reports the list" yes "$(err "$FWS" '"service_vids":"2,100-110,4000"')"
check "management VLAN, OLT services: and the VID the driver keeps out" yes "$(err "$FWS" '"mgmt_vlan_clash":100')"
printf 'a<b",2\n' > /tmp/confd-service-vids
rm -f /tmp/confd-mgmt-vlan-clash
FWS=$(curl -s -u "$AUTH" "$SV/api/firmware")
check "management VLAN, OLT services: only digits, commas and dashes are passed on, and none held is 0" yes \
	"$(err "$FWS" '"service_vids":",2","mgmt_vlan_clash":0')"
kill "$SVDAEMON" 2>/dev/null || true
trap 'kill $DAEMON 2>/dev/null || true' EXIT
rm -f /tmp/confd-service-vids /tmp/confd-mgmt-vlan-clash
check "slot 128 says why" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'OMCI_VEIP_SLOT_ID=128' "http://127.0.0.1:$PORT/api/config")" 'omcid ignores it')"
check "a NUL byte in a value is refused, not read as the text before it" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data 'GPON_SN=ODI012345678%00junk&_confirm=identity' "http://127.0.0.1:$PORT/api/config")" 'badly encoded')"
check "a value of five hundred characters in a string key says what is allowed" yes \
	"$(err "$(curl -s -u "$AUTH" -X POST --data "SNMP_SYS_NAME=$(printf 'a%.0s' $(seq 500))" "http://127.0.0.1:$PORT/api/config")" 'not valid for its type')"

# The upload must be a tar archive: a 512-byte header with ustar at offset 257.
head -c 4096 /dev/zero > /tmp/notatar.bin
check "an upload that is not a tar archive is refused" 400 \
	"$(code -u "$AUTH" -X POST --data-binary @/tmp/notatar.bin "http://127.0.0.1:$PORT/api/upload")"
check "and it is not kept" no "$([ -e /tmp/img.upload.tar ] && echo yes || echo no)"
head -c 600 /dev/urandom > /tmp/notatar.bin
check "random bytes are not a tar archive either" 400 \
	"$(code -u "$AUTH" -X POST --data-binary @/tmp/notatar.bin "http://127.0.0.1:$PORT/api/upload")"
check "a tar archive is accepted" 200 \
	"$(code -u "$AUTH" -X POST --data-binary @/tmp/small.tar "http://127.0.0.1:$PORT/api/upload")"
rm -f /tmp/notatar.bin /tmp/img.upload.tar

echo "== the previous boot, from the odi-oss ramlog"
# /proc cannot be stubbed here, but qemu-user looks up every absolute path
# under its -L prefix first and falls back to the real one, so a second daemon
# started with a prefix that holds proc/odi_ramlog_prev reads that file and
# everything else from the usual places.
PFX=/tmp/ramlog-root
PPORT=$((PORT + 1))
rm -rf "$PFX"; mkdir -p "$PFX/proc/odi_gpon"
# Beside it, the GPON driver totals the link check reads.
printf '%s\n' 'state 3 (O3)' 'in_state_s 4' 'onu_id -1' 'onu_state_ms O3 415744' 'onu_state_ms O5 6752' \
	'onu_transitions O3 O4 3' 'onu_transitions O5 O2 2' > "$PFX/proc/odi_gpon/status"
printf '%s\n' 'ctr ds_bwmap_crc_err 0' 'ctr ds_bwmap_accepted 20700' > "$PFX/proc/odi_gpon/counters"
# The PLOAM file: counts of the password messages, and the ring with bodies.
printf '%s\n' 'ploam ds_rx 40 us_tx 9' 'ploam_us_dropped 0' 'ploam_type ds 0x01 3' 'ploam_type ds 0x09 2' \
	'ploam_type us 0x02 6' 'ploam_ring 1 entries' '  77 us onu_id 0x05 type 0x02 content xxxxxxxxxxxxxxxxxxxx' > "$PFX/proc/odi_gpon/ploam"
printf '%s\n' 'this boot: boot=31 slot=1' \
	'previous boot: boot=30 slot=1 build=v1.19.0 crumb=TICK/15028 reason=wdt_client:omcid' \
	'[    0.000000] Linux version 6.18.63' > "$PFX/proc/odi_ramlog_prev"
qemu-mips-static -L "$PFX" "$BIN" "$PPORT" "$HWMON" &
PDAEMON=$!
for _ in $(seq 40); do
	curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$PPORT/api/schema" && break
	sleep 0.25
done
check "the previous-boot line is passed on after its prefix" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status")" \
		'"prev_boot":"boot=30 slot=1 build=v1.19.0 crumb=TICK/15028 reason=wdt_client:omcid"')"
check "the time in O5 and how often the OLT ended it are passed on" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status")" '"o5_ms":"6752","o5_o2":"2"')"
check "the PLOAM password counts are passed on, asked and sent" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status")" '"ploam_pw":"2 6"')"
check "and no message body of the PLOAM ring with them" 0 \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status" | grep -c 'xxxxxxxxxx')"
printf '%s\n' 'ploam ds_rx 3 us_tx 1' 'ploam_type ds 0x01 3' > "$PFX/proc/odi_gpon/ploam"
check "a PLOAM file without password lines counts zero of each" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status")" '"ploam_pw":"0 0"')"
rm -f "$PFX/proc/odi_gpon/ploam"
check "and without the file there is no member" 0 \
	"$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status" | grep -c 'ploam_pw')"
check "the upstream grants are passed on, without a frame count beside them" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status")" '"ds_grants":"20700"')"
printf '%s\n' 'previous boot: boot=1 slot=0 build=x crumb=y/1 reason=panic' > "$PFX/proc/odi_ramlog_prev"
check "and read once: a later change is not picked up" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status")" 'reason=wdt_client:omcid"')"
kill $PDAEMON; wait $PDAEMON 2>/dev/null || true

echo "== the last drop out of O5, from the odi-oss drop record"
printf '%s\n' '1000.50 1.00' > "$PFX/proc/uptime"
drop_status() { # exits, entries
	printf '%s\n' 'state 5 (O5)' 'onu_state_ms O5 6752' 'onu_transitions O4 O5 1' \
		"onu_transitions O5 O6 $1" "onu_transitions O6 O5 $2" > "$PFX/proc/odi_gpon/status"
}
# Two records; in the last one a second exit while it collected is the last.
printf '%s\n' 'drops 3 kept 2 pre_ms 60000 post_ms 120000' \
	'drop 1 at_ms 100000 age_s 900 to O6 cause lof side line events 2 lost 0 more 0 done' \
	'  +0.000 state O5 O6 cause lof side line' \
	'  +5.000 state O6 O5 cause popup side olt' \
	'drop 2 at_ms 700000 age_s 300 to O6 cause deactivate_onu_id side olt events 6 lost 0 more 1 done' \
	'  -20.000 state O4 O5 cause ranging_time side olt' \
	'  +0.000 state O5 O6 cause deactivate_onu_id side olt' \
	'  +2.000 state O6 O5 cause popup side olt' \
	'  +40.000 state O5 O6 cause los side line' \
	'  +41.000 ploam ds type 0x03 onu_id 0x0d count 1 over_ms 0' \
	'  +52.040 state O6 O5 cause popup side olt' > "$PFX/proc/odi_gpon/drops"
drop_status 0 0
qemu-mips-static -L "$PFX" "$BIN" "$PPORT" "$HWMON" &
PDAEMON=$!
for _ in $(seq 40); do
	curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$PPORT/api/schema" && break
	sleep 0.25
done
pstatus() { curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status"; }
up_s() { printf '%s.50 1.00\n' "$1" > "$PFX/proc/uptime"; }
no_member() { # no last_drop in an answer that does have the driver members
	local r
	r=$(pstatus)
	case $r in *last_drop*) r="yes: $r" ;; *'"o5_ms"'*) r=no ;; esac
	echo "$r"
}
check "no exit from O5 is no drop, whatever the record says" yes "$(err "$(pstatus)" '"last_drop":"none"')"
drop_status 3 3
check "the last exit of the last record, with the time until O5 again" yes \
	"$(err "$(pstatus)" '"last_drop":{"at":"740","cause":"los","back_ms":"12040"}')"
printf '%s\n' 'drops 4 kept 1 pre_ms 60000 post_ms 120000' \
	'drop 4 at_ms 990000 age_s 10 to O6 cause los side line events 1 lost 0 more 0 collecting' \
	'  +0.000 state O5 O6 cause los side line' > "$PFX/proc/odi_gpon/drops"
check "the record is not read again while the totals stand" yes "$(err "$(pstatus)" '"at":"740"')"
drop_status 4 3
check "a new exit within 15 s is not read, and the older drop is not shown" no "$(no_member)"
up_s 1014
check "nor one second short of 15 s" no "$(no_member)"
up_s 1015
check "then it is read, with no further change; not back has no back_ms" yes \
	"$(err "$(pstatus)" '"last_drop":{"at":"1005","cause":"los"}')"
echo 'in_state_s 7' >> "$PFX/proc/odi_gpon/status"
check "in O5 the time there comes from the same reading of the status" yes \
	"$(err "$(pstatus)" '"last_drop":{"at":"1005","cause":"los","o5_s":"7"}')"
printf '%s\n' 'state 6 (O6)' 'onu_state_ms O5 6752' 'onu_transitions O5 O6 4' \
	'onu_transitions O6 O5 3' 'in_state_s 7' > "$PFX/proc/odi_gpon/status"
check "and out of O5 it is not given" yes "$(err "$(pstatus)" '"last_drop":{"at":"1005","cause":"los"}')"
printf '%s\n' '  +3.000 state O6 O5 cause popup side olt' >> "$PFX/proc/odi_gpon/drops"
drop_status 4 4
check "the line back too soon: the same drop is still the last one" yes \
	"$(err "$(pstatus)" '"last_drop":{"at":"1005","cause":"los"}')"
up_s 1030
check "and later the record is read again for it, with no new exit" yes \
	"$(err "$(pstatus)" '"last_drop":{"at":"1020","cause":"los","back_ms":"3000"}')"
# A full record lost the lines of a later exit: the one read is not the last.
printf '%s\n' 'drops 6 kept 1 pre_ms 60000 post_ms 120000' \
	'drop 4 at_ms 990000 age_s 10 to O6 cause los side line events 384 lost 9 more 2 done' \
	'  +0.000 state O5 O6 cause los side line' \
	'  +1.000 state O6 O5 cause popup side olt' \
	'  +2.000 state O5 O6 cause los side line' > "$PFX/proc/odi_gpon/drops"
up_s 1045
drop_status 6 6
check "an exit the record lost gives again, and no back_ms" yes \
	"$(err "$(pstatus)" '"last_drop":{"at":"1037","cause":"los","again":"1"}')"
# A fibre pulled by hand, as recorded on a stick: the OLT gives up first.
printf '%s\n' 'drops 7 kept 1 pre_ms 60000 post_ms 120000' \
	'drop 7 at_ms 1040000 age_s 20 to O2 cause deactivate_onu_id side olt events 9 lost 0 more 0 done' \
	'  +0.000 state O5 O2 cause deactivate_onu_id side olt' \
	'  +2.596 los on state O2' \
	'  +2.596 state O2 O1 cause los side line' \
	'  +14.812 state O1 O2 cause los_cleared side line' \
	'  +18.772 state O4 O5 cause ranging_time side olt' > "$PFX/proc/odi_gpon/drops"
up_s 1060
drop_status 7 7
check "the light lost after the OLT gave up is named too" yes \
	"$(err "$(pstatus)" '"last_drop":{"at":"1040","cause":"deactivate_onu_id","then":"los","back_ms":"18772"}')"
# What a stick with no drop yet has: these 43 bytes.
printf 'drops 0 kept 0 pre_ms 60000 post_ms 120000\n\n' > "$PFX/proc/odi_gpon/drops"
up_s 1075
drop_status 7 6
check "an empty record with an exit counted gives no member" no "$(no_member)"
rm "$PFX/proc/odi_gpon/drops"
up_s 1090
drop_status 8 7
check "a record that cannot be read gives no member, not an old one" no "$(no_member)"
# A return that cannot be read drops what was read before, also until 15 s pass.
printf '%s\n' 'drops 8 kept 1 pre_ms 60000 post_ms 120000' \
	'drop 8 at_ms 1095000 age_s 10 to O6 cause los side line events 1 lost 0 more 0 collecting' \
	'  +0.000 state O5 O6 cause los side line' > "$PFX/proc/odi_gpon/drops"
up_s 1105
check "a readable record again" yes "$(err "$(pstatus)" '"last_drop":{"at":"1095","cause":"los"}')"
rm "$PFX/proc/odi_gpon/drops"
up_s 1120
drop_status 8 8
check "the read for a return fails: no member" no "$(no_member)"
check "nor on the next poll, with nothing kept from before" no "$(no_member)"
kill $PDAEMON; wait $PDAEMON 2>/dev/null || true
# A confd just started reads at once, however short the uptime.
printf '%s\n' 'drops 8 kept 1 pre_ms 60000 post_ms 120000' \
	'drop 8 at_ms 3000 age_s 6 to O6 cause los side line events 1 lost 0 more 0 collecting' \
	'  +0.000 state O5 O6 cause los side line' > "$PFX/proc/odi_gpon/drops"
up_s 9
qemu-mips-static -L "$PFX" "$BIN" "$PPORT" "$HWMON" &
PDAEMON=$!
for _ in $(seq 40); do
	curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$PPORT/api/schema" && break
	sleep 0.25
done
check "the first read after a start does not wait" yes "$(err "$(pstatus)" '"last_drop":{"at":"3","cause":"los"}')"
kill $PDAEMON; wait $PDAEMON 2>/dev/null || true
rm "$PFX/proc/odi_gpon/drops"
rm "$PFX/proc/uptime"
printf 'previous boot: %0300d reason=x\n' 0 > "$PFX/proc/odi_ramlog_prev"
qemu-mips-static -L "$PFX" "$BIN" "$PPORT" "$HWMON" &
PDAEMON=$!
for _ in $(seq 40); do
	curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$PPORT/api/schema" && break
	sleep 0.25
done
# Plain grep, no json module: the python3 in the CI image has none. The cut
# keeps 200 of the 300 zeros and the string is still closed before the next
# member or the end of the object.
check "a longer line is cut to 200 bytes and the string stays closed" yes \
	"$(err "$(curl -s -u "$AUTH" "http://127.0.0.1:$PPORT/api/status" | grep -oE '"prev_boot":"0+"[,}]')" \
		"\"prev_boot\":\"$(printf '%0200d' 0)\"")"
kill $PDAEMON; wait $PDAEMON 2>/dev/null || true
rm -rf "$PFX"

echo "== the whole flash download"
# /proc/mtd and the read-only nodes come from a -L prefix, as for the previous
# boot above. The node numbers are out of flash order on purpose, the aliases
# and a second k0 are there to be ignored, and the writable nodes hold other
# bytes, so a read of one shows in the sum. The third argument cuts the bound on
# the sending child to 8 s.
FPFX=/tmp/flash-root
FPORT=$((PORT + 2))
F="http://127.0.0.1:$FPORT/api/flash-backup"
rm -rf "$FPFX"; mkdir -p "$FPFX/proc" "$FPFX/dev"
PARTS='3 boot 00040000
5 env 00002000
4 env2 00002000
0 config 0003c000
9 k0 0014c000
10 r0 00274000
1 k1 0014c000
2 r1 00274000'
{
	echo 'dev:    size   erasesize  name'
	echo "$PARTS" | while read -r n name size; do printf 'mtd%s: %s 00001000 "%s"\n' "$n" "$size" "$name"; done
	printf 'mtd6: 0014c000 00001000 "linux"\nmtd7: 00274000 00001000 "rootfs"\n'
	printf 'mtd8: 00001000 00001000 "Partition_008"\nmtd11: 00001000 00001000 "k0"\n'
} > /tmp/flash.mtd
cp /tmp/flash.mtd "$FPFX/proc/mtd"
: > /tmp/flash.want
while read -r n name size; do
	head -c $((0x$size)) /dev/urandom > "$FPFX/dev/mtd${n}ro"
	head -c $((0x$size)) /dev/urandom > "$FPFX/dev/mtd$n"
	cat "$FPFX/dev/mtd${n}ro" >> /tmp/flash.want
done <<P
$PARTS
P
head -c 4096 /dev/urandom > "$FPFX/dev/mtd11ro"
flashd() {
	qemu-mips-static -L "$FPFX" "$BIN" "$FPORT" "$HWMON" 8 &
	FDAEMON=$!
	for _ in $(seq 40); do
		curl -fsS -u "$AUTH" -o /dev/null "http://127.0.0.1:$FPORT/api/schema" && break
		sleep 0.25
	done
}
# The pid of the child of the daemon, empty when it has none.
child() {
	for st in /proc/[0-9]*/stat; do
		awk -v p="$FDAEMON" '{ pid = $1; sub(/^.*\) /, "") } $2 == p && $1 != "Z" { print pid }' "$st" 2>/dev/null || true
	done | head -n 1
}
# A client that asks for the download, takes a little and then nothing.
stall() {
	rm -f /tmp/flash.stalled
	python3 - "$FPORT" "$AUTH" <<'PY' &
import base64, socket, sys, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
s.connect(("127.0.0.1", int(sys.argv[1])))
a = base64.b64encode(sys.argv[2].encode()).decode()
s.sendall(("GET /api/flash-backup HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Basic %s\r\n\r\n" % a).encode())
s.recv(64)
open("/tmp/flash.stalled", "w").close()
time.sleep(40)
PY
	STALL=$!
	for _ in $(seq 40); do [ -e /tmp/flash.stalled ] && break; sleep 0.25; done
}
flashd
rm -f /tmp/flash.got
hdr=$(curl -s -u "$AUTH" -D - -o /tmp/flash.got "$F" | tr -d '\r')
check "flash backup: served" yes "$(err "$hdr" 'HTTP/1.1 200 OK')"
check "  as a download" yes "$(err "$hdr" 'Content-Disposition: attachment; filename="odi-flash-backup.bin"')"
check "  of the sum of the eight partitions" yes "$(err "$hdr" 'Content-Length: 8388608')"
check "  in flash order, by name, from the read-only nodes" "$(md5sum < /tmp/flash.want)" "$(md5sum < /tmp/flash.got)"
check "  and again, the first one being done" 200 "$(code -u "$AUTH" "$F")"
check "  it needs the credential" 401 "$(code "$F")"
check "  and is a GET only" 405 "$(code -u "$AUTH" -X POST "$F")"
check "  nor from another site" 403 "$(code -u "$AUTH" -H 'Sec-Fetch-Site: cross-site' "$F")"
mv /etc/config/confd.auth /etc/config/confd.auth.kept
check "  refused under the built-in password" 403 "$(code -u admin:admin "$F")"
printf 'login=default\n' > /var/run/safe-mode
printf 'admin:admin' > /etc/config/confd.auth
check "  and on a safe-mode boot that opens it" 403 "$(code -u admin:admin "$F")"
rm -f /var/run/safe-mode
mv /etc/config/confd.auth.kept /etc/config/confd.auth
# A node shorter than /proc/mtd says stands for a read that fails midway: curl
# exit 18 is a body short of its Content-Length.
cp "$FPFX/dev/mtd1ro" /tmp/flash.node
head -c 4096 /tmp/flash.node > "$FPFX/dev/mtd1ro"
rc=0; curl -s -u "$AUTH" -o /tmp/flash.got "$F" || rc=$?
check "a read that ends early cuts the answer short of its length" 18 "$rc"
check "  after what was read" yes "$([ "$(wc -c < /tmp/flash.got)" -lt 8388608 ] && echo yes || echo no)"
rm -f "$FPFX/dev/mtd1ro"
check "a node that cannot be opened is a 500, before any 200" 500 "$(code -u "$AUTH" "$F")"
check "  that names the partition" yes "$(err "$(curl -s -u "$AUTH" "$F")" 'read-only node of partition k1')"
cp /tmp/flash.node "$FPFX/dev/mtd1ro"
grep -v '"env2"' /tmp/flash.mtd > "$FPFX/proc/mtd"
check "a partition missing from /proc/mtd is a 500" 500 "$(code -u "$AUTH" "$F")"
check "  that names it" yes "$(err "$(curl -s -u "$AUTH" "$F")" 'no partition named env2')"
cp /tmp/flash.mtd "$FPFX/proc/mtd"
printf 'running %s 1\n' "$$" > /tmp/fwu.state
check "refused while a firmware write runs" 409 "$(code -u "$AUTH" "$F")"
rm -f /tmp/fwu.state
stall
C=$(child)
check "a stalled download does not hold the server" 200 \
	"$(code --max-time 3 -u "$AUTH" "http://127.0.0.1:$FPORT/api/schema")"
check "  one download at a time" 409 "$(code --max-time 3 -u "$AUTH" "$F")"
check "  no firmware write meanwhile" yes \
	"$(err "$(curl -s --max-time 3 -u "$AUTH" -X POST -d 'action=write&partition=1' "http://127.0.0.1:$FPORT/api/firmware")" 'a flash backup is downloading')"
check "  the sending child runs at nice 19" 19 "$(awk '{ sub(/^.*\) /, ""); print $17 }' "/proc/$C/stat")"
# The send timeout of the socket is 15 s: gone before that is the alarm.
sleep 10
check "  and is ended by its own bound" gone "$([ -n "$(child)" ] && echo alive || echo gone)"
check "  after which another is served" 200 "$(code -u "$AUTH" "$F")"
kill $STALL 2>/dev/null || true; wait $STALL 2>/dev/null || true
stall
C=$(child)
kill $FDAEMON; wait $FDAEMON 2>/dev/null || true
flashd
check "confd starts again while the child of the old one still sends" 200 \
	"$(code --max-time 3 -u "$AUTH" "http://127.0.0.1:$FPORT/api/schema")"
kill $STALL "$C" 2>/dev/null || true; wait $STALL 2>/dev/null || true
kill $FDAEMON; wait $FDAEMON 2>/dev/null || true
rm -rf "$FPFX" /tmp/flash.mtd /tmp/flash.want /tmp/flash.got /tmp/flash.node /tmp/flash.stalled

echo "== an idle client must not take the server down"
# Single-threaded and serial, so a peer that connects and never sends used to
# block every other request indefinitely -- a port scanner holding a socket, or
# a client whose network dropped between connect and send. SO_RCVTIMEO bounds
# it. This deliberately waits out that timeout, which is why it is the slowest
# check here.
python3 -c 'import socket,sys,time
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
time.sleep(30)' "$PORT" &
IDLE=$!
sleep 1
if curl -fsS --max-time 25 -u "$AUTH" -o /dev/null "http://127.0.0.1:$PORT/api/schema"; then
	r=served
else
	r=blocked
fi
kill $IDLE 2>/dev/null || true
check "the server recovers from a peer that never sends" served "$r"

echo
if [ "$fail" -gt 0 ]; then
	echo "$fail failed, $pass passed"
	exit 1
fi
echo "$pass checks passed"
