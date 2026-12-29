/*
 * The MIB side: what the schema says about a key, whether a value is allowed,
 * how a write is made and read back, and how the config files become JSON.
 */

#include "confd.h"
#include "buffers.h"
#include "mib.h"

/*
 * Four decimal octets, 0-255, separated by dots, none with a leading zero
 * (busybox ifconfig reads 010 as octal: 192.168.010.1 is 192.168.8.1).
 */
static int quad(const char *v, unsigned long o[4])
{
	unsigned long i = 0, n, digits;

	for (n = 0; n < 4; n++) {
		o[n] = 0;
		digits = 0;
		while (v[i] >= '0' && v[i] <= '9') {
			if (digits && !o[n])
				return 0;          /* leading zero */
			o[n] = o[n] * 10 + (unsigned long)(v[i] - '0');
			digits++;
			i++;
			if (digits > 3 || o[n] > 255)
				return 0;
		}
		if (!digits)
			return 0;
		if (n < 3) {
			if (v[i] != '.')
				return 0;
			i++;
		}
	}
	return !v[i];
}


/*
 * Text the store and the readers can take: printable ASCII, at most `max`
 * characters, and none of the three characters `flash set` refuses (a quote,
 * < and &, which would end or break the XML attribute the value lands in).
 * Control characters and bytes above 0x7e are refused: nothing on the device
 * shows or reads them, and a tab or CR in the XML is what no parser here
 * promises to survive. Empty is fine; the caller decides whether a key may be
 * empty.
 */
static int printable_ok(const char *v, unsigned long max)
{
	unsigned long i;

	for (i = 0; v[i]; i++) {
		unsigned char c = (unsigned char)v[i];

		if (i >= max || c < 0x20 || c > 0x7e || c == '"' || c == '<' || c == '&')
			return 0;
	}
	return 1;
}

/*
 * One number of RTK_DEVINFO_SPECVER at v + *i, as omcid reads it: decimal of
 * up to maxdig digits, or 0x and 1 to 4 hex digits; at most max. Advances *i
 * past it. 0 when there is none or it is out of range.
 */
static int fwdop_num(const char *v, unsigned long *i, unsigned long maxdig,
		     unsigned long max, unsigned long *out)
{
	unsigned long x = 0, d = 0, j = *i;

	if (v[j] == '0' && (v[j + 1] == 'x' || v[j + 1] == 'X')) {
		for (j += 2;; j++) {
			char c = v[j];
			int h = c >= '0' && c <= '9' ? c - '0' :
				c >= 'a' && c <= 'f' ? c - 'a' + 10 :
				c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;

			if (h < 0)
				break;
			if (++d > 4)
				return 0;
			x = x * 16 + (unsigned long)h;
		}
	} else {
		for (; v[j] >= '0' && v[j] <= '9'; j++) {
			if (++d > maxdig)
				return 0;
			x = x * 10 + (unsigned long)(v[j] - '0');
		}
	}
	if (!d || x > max)
		return 0;
	*i = j;
	*out = x;
	return 1;
}

/*
 * The first `len` bytes of `s` as an IPv4 literal (quad rules), as a number in
 * *out. 0 when they are not one. The host part of a hostport value, and each
 * entry of DNS_SERVERS, go through here, so that the server rules and the type
 * check cannot read an address two ways.
 */
int ipv4_literal(const char *s, unsigned long len, unsigned long *out)
{
	char buf[16];
	unsigned long o[4], i;

	if (!len || len >= sizeof(buf))
		return 0;
	for (i = 0; i < len; i++)
		buf[i] = s[i];
	buf[len] = 0;
	if (!quad(buf, o))
		return 0;
	*out = (o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3];
	return 1;
}

/*
 * DNS_SERVERS: one to three IPv4 literals separated by single spaces, none
 * twice (uClibc reads at most three nameservers). Empty is allowed here; it
 * clears the key and the caller decides whether a key may be cleared. Returns
 * the number of entries, or -1; the addresses go to `out` (3 slots) when it is
 * not NULL.
 */
int dns_list_parse(const char *v, unsigned long *out)
{
	unsigned long n = 0, i = 0, k;
	unsigned long a[3];

	if (!v[0])
		return 0;
	for (;;) {
		unsigned long s = i, x;

		while (v[i] && v[i] != ' ')
			i++;
		if (n >= 3 || !ipv4_literal(v + s, i - s, &x))
			return -1;
		for (k = 0; k < n; k++)
			if (a[k] == x)
				return -1;
		a[n++] = x;
		if (!v[i])
			break;
		i++;                        /* one space, then an entry */
	}
	for (k = 0; k < n && out; k++)
		out[k] = a[k];
	return (int)n;
}

/*
 * OMCI_MCAST_VID (odi-oss omcid, cfgstore.c, mcast_vid_load): decimal digits
 * only, 1 to 7 characters, the value 2 to 4094; leading zeros count as
 * nothing (0210 is 210). Empty is allowed here and means off (the key is
 * removed); the caller decides whether the key may be cleared. Returns the
 * VID (0 for off), or -1.
 */
long mcast_vid_parse(const char *v)
{
	unsigned long n = 0, i;

	if (!v[0])
		return 0;
	for (i = 0; v[i]; i++) {
		if (v[i] < '0' || v[i] > '9' || i >= 7)
			return -1;
		n = n * 10 + (unsigned long)(v[i] - '0');
	}
	return n >= 2 && n <= 4094 ? (long)n : -1;
}

/*
 * MGMT_VLAN, the VID of the management VLAN (odi-oss network.sh, vlan_parse):
 * a whole number 2 to 4094 with no leading zero, or 0 for off. Empty is allowed
 * here and means off too (the key is removed); the caller decides whether the
 * key may be cleared. Returns the VID (0 for off), or -1.
 */
long mgmt_vid_parse(const char *v)
{
	unsigned long n = 0, i;

	if (!v[0] || (v[0] == '0' && !v[1]))
		return 0;
	if (v[0] < '1' || v[0] > '9')
		return -1;
	for (i = 0; v[i]; i++) {
		if (v[i] < '0' || v[i] > '9' || i >= 4)
			return -1;
		n = n * 10 + (unsigned long)(v[i] - '0');
	}
	return n >= 2 && n <= 4094 ? (long)n : -1;
}

/*
 * Whether `vid` is in `list`, as the switch driver prints the VLANs of the OLT
 * services: VIDs and ranges separated by commas ("2,100-110"), a newline at the
 * end. An entry that is not digits (and one dash) is skipped, as network.sh
 * skips it, so a list that cannot be read refuses nothing.
 */
int vid_in_list(const char *list, unsigned long vid)
{
	unsigned long i = 0;

	while (list[i]) {
		unsigned long lo = 0, hi = 0, nd = 0;
		int dash = 0, bad = 0;

		for (; list[i] && list[i] != ','; i++) {
			if (list[i] >= '0' && list[i] <= '9') {
				unsigned long *p = dash ? &hi : &lo;

				if (++nd > 5)
					bad = 1;
				else
					*p = *p * 10 + (unsigned long)(list[i] - '0');
			} else if (list[i] == '-' && !dash && nd) {
				dash = 1;
				nd = 0;
			} else if (list[i] != '\n' && list[i] != '\r' && list[i] != ' ') {
				bad = 1;
			}
		}
		if (list[i] == ',')
			i++;
		if (bad || !nd)
			continue;
		if (!dash)
			hi = lo;
		if (vid >= lo && vid <= hi)
			return 1;
	}
	return 0;
}

/* Whether the OLT provisions `vid` for a service, as the switch driver last
 * heard. 0 when it has no list (an image without the guard, or nothing said
 * yet). */
int mgmt_vid_in_service(unsigned long vid)
{
	char b[2048];
	long n = read_file(MGMT_SERVICE_VIDS_PATH, b, sizeof(b));

	if (n <= 0)
		return 0;
	b[n] = 0;
	return vid_in_list(b, vid);
}

/* The VID the switch driver keeps out because a service holds it, 0 for none
 * (and for an image without the guard). It is the VID the stored MGMT_VLAN
 * already holds, so network.sh does not refuse it either (vlan_parse). */
unsigned long mgmt_vlan_clash_vid(void)
{
	char b[16];
	long n = read_file(MGMT_VLAN_CLASH_PATH, b, sizeof(b));
	unsigned long i, v = 0;

	for (i = 0; n > 0 && i < (unsigned long)n && b[i] >= '0' && b[i] <= '9' && i < 5; i++)
		v = v * 10 + (unsigned long)(b[i] - '0');
	return v;
}

/*
 * MGMT_VLAN_ADDR, the stick address on the management VLAN, a.b.c.d/len: the
 * quad rules, first octet 1 to 223 and not 127, the length 8 to 30 with no
 * leading zero, and a host address of its network (neither the network nor the
 * broadcast address), as network.sh valid_host judges it. Empty is allowed
 * (returns 0 with nothing set); returns 1 with the address and the length in
 * *addr and *len, or -1.
 */
int mgmt_cidr_parse(const char *v, unsigned long *addr, unsigned long *len)
{
	unsigned long i = 0, o1, l = 0, mask, a;

	if (!v[0])
		return 0;
	while (v[i] && v[i] != '/')
		i++;
	if (!v[i] || i >= 16)
		return -1;
	if (!ipv4_literal(v, i, &a))
		return -1;
	o1 = a >> 24;
	if (o1 < 1 || o1 > 223 || o1 == 127)
		return -1;
	i++;
	if (v[i] < '1' || v[i] > '9')
		return -1;
	for (; v[i]; i++) {
		if (v[i] < '0' || v[i] > '9' || l > 99)
			return -1;
		l = l * 10 + (unsigned long)(v[i] - '0');
	}
	if (l < 8 || l > 30)
		return -1;
	mask = (0xffffffffUL << (32 - l)) & 0xffffffffUL;
	if (!(a & ~mask & 0xffffffffUL) || (a | mask) == 0xffffffffUL)
		return -1;
	if (addr)
		*addr = a;
	if (len)
		*len = l;
	return 1;
}

/*
 * LAN_ROUTES, the static routes of the management interface (odi-oss
 * mgmt-addr.sh and network.sh): up to LAN_ROUTES_MAX entries separated by a
 * comma (one space may follow it), each "DEST via GW". DEST is the word
 * default or a CIDR a.b.c.d/len, len 0 to 32, host bits zero; GW is an IPv4
 * address. The firmware turns the whole key off on anything else or on a
 * DEST named twice, so it is refused here. The default route and 0.0.0.0/0
 * are the same DEST and count as a duplicate of each other (stricter than
 * the firmware needs to be, never looser). Empty means no routes.
 *
 * Returns the number of entries, or -1. When the arrays are not NULL they
 * get the destination, prefix length and gateway of each entry as numbers, so the
 * caller can judge the gateways against the management subnets.
 */
int lan_routes_parse(const char *v, unsigned long *dest, unsigned long *plen,
		     unsigned long *gw)
{
	unsigned long d[LAN_ROUTES_MAX], l[LAN_ROUTES_MAX], g[LAN_ROUTES_MAX];
	unsigned long n = 0, i = 0, k;

	if (!v[0])
		return 0;
	for (;;) {
		char tok[24];
		unsigned long o[4], len = 0, t = 0, mask;

		if (n >= LAN_ROUTES_MAX)
			return -1;
		/* DEST up to the space before "via". */
		while (v[i] && v[i] != ' ' && t < sizeof(tok) - 1)
			tok[t++] = v[i++];
		tok[t] = 0;
		if (v[i] != ' ')
			return -1;
		if (seq(tok, "default")) {
			d[n] = 0, l[n] = 0;
		} else {
			unsigned long s = 0, digits = 0;

			while (tok[s] && tok[s] != '/')
				s++;
			if (tok[s] != '/')
				return -1;
			tok[s++] = 0;
			if (!quad(tok, o))
				return -1;
			for (; tok[s]; s++) {
				if (tok[s] < '0' || tok[s] > '9' || ++digits > 2 ||
				    (digits > 1 && !len))
					return -1;
				len = len * 10 + (unsigned long)(tok[s] - '0');
			}
			if (!digits || len > 32)
				return -1;
			d[n] = (o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3];
			mask = len ? (0xffffffffUL << (32 - len)) & 0xffffffffUL : 0;
			if (d[n] & ~mask & 0xffffffffUL)
				return -1;          /* host bits set */
			l[n] = len;
		}
		/* " via ", exactly. */
		if (v[i + 1] != 'v' || v[i + 2] != 'i' || v[i + 3] != 'a' ||
		    v[i + 4] != ' ')
			return -1;
		i += 5;
		t = 0;
		while (v[i] && v[i] != ',' && t < sizeof(tok) - 1)
			tok[t++] = v[i++];
		tok[t] = 0;
		if (!quad(tok, o))
			return -1;
		g[n] = (o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3];
		for (k = 0; k < n; k++)
			if (d[k] == d[n] && l[k] == l[n])
				return -1;
		n++;
		if (!v[i])
			break;
		i++;                        /* the comma */
		if (v[i] == ' ')
			i++;
	}
	for (k = 0; k < n && dest; k++)
		dest[k] = d[k], plen[k] = l[k], gw[k] = g[k];
	return (int)n;
}

/*
 * Type-level validation, server side.
 *
 * The browser also checks ranges and option lists from meta.tsv, but that is a
 * convenience: anything reachable over HTTP has to be validated here too, since
 * a request need not come from the page.
 */
int type_ok(const char *type, const char *v)
{
	unsigned long i;

	if (seq(type, "int")) {
		/* Decimal digits, and a value that fits 32 bits (4294967295 is
		 * the largest the stock store holds, OMCI_LOGFILE_MASK). Without
		 * the cap a 400-digit number was written, and the readers that
		 * take a 15-character buffer (omcid cfg_num) read it as absent. */
		unsigned long n = 0, d;

		if (!v[0])
			return 0;
		for (i = 0; v[i]; i++) {
			if (v[i] < '0' || v[i] > '9' || i >= 10)
				return 0;
			d = (unsigned long)(v[i] - '0');
			if (n > (0xffffffffUL - d) / 10)
				return 0;
			n = n * 10 + d;
		}
		return 1;
	}
	if (seq(type, "ipv4")) {
		/* Four decimal numbers 0-255, no leading zeros: busybox reads
		 * 010 as octal, so 192.168.010.1 would be 192.168.8.1. 0.0.0.0
		 * is allowed, it is what the stock DNS keys hold when unset. */
		unsigned long o[4];

		return quad(v, o);
	}
	if (seq(type, "ipv4host") || seq(type, "netmask")) {
		/* What the kernel will take as the address, or as the netmask,
		 * of an interface. network.sh reads these at every boot from a
		 * partition a reflash never touches, and a value the kernel
		 * refuses leaves the stick with no way in: so it is not stored. */
		unsigned long o[4];

		if (!quad(v, o))
			return 0;
		if (seq(type, "ipv4host"))
			/* 1-223 and not 127: no 0/8, loopback, multicast,
			 * reserved or broadcast address. */
			return o[0] >= 1 && o[0] <= 223 && o[0] != 127;
		{
			/* Ones then zeros, between /8 and /30. */
			unsigned long m = (o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3];
			unsigned long inv = ~m & 0xffffffffUL;

			if (inv & (inv + 1))
				return 0;          /* not contiguous */
			return o[0] == 255 && (m & 3) == 0;
		}
	}
	if (seq(type, "mac") || seq(type, "elanmac") || seq(type, "hex32") ||
	    seq(type, "hexascii") || seq(type, "hex20")) {
		unsigned long want = (seq(type, "mac") || seq(type, "elanmac")) ? 12 :
			(seq(type, "hex32") ? 32 : (seq(type, "hex20") ? 20 : 0));

		for (i = 0; v[i]; i++)
			if (hexval(v[i]) < 0)
				return 0;
		if (i % 2)
			return 0;                  /* hex is whole bytes */
		if (seq(type, "mac"))
			return i == want;
		if (seq(type, "elanmac")) {
			/* The MAC of eth0 and the bridge (ELAN_MAC_ADDR only; the
			 * other MAC-shaped keys are plain 12 hex digits): unicast
			 * (the low bit of the first octet clear) and not all
			 * zero. ifconfig refuses anything else, and the driver
			 * default 00:00:00:01:00:02 then stays on every stick. */
			unsigned long z = 0;

			if (i != want || (hexval(v[1]) & 1))
				return 0;
			while (v[z] == '0')
				z++;
			return z != i;
		}
		return want ? (i == want) : 1;
	}
	if (seq(type, "gponsn")) {
		/* The serial number as the kernel gponsn verb takes it: four
		 * characters of vendor id, then eight hex digits
		 * (odi_gpon_parse_sn). Anything else is refused there, and the
		 * ONU then activates with a zero serial. */
		for (i = 0; v[i]; i++) {
			unsigned char c = (unsigned char)v[i];

			if (i < 4) {
				if (c <= 0x20 || c > 0x7e || c == '"' || c == '<' || c == '&')
					return 0;
			} else if (hexval((char)c) < 0) {
				return 0;
			}
		}
		return i == 12;
	}
	if (type[0] == 's' && type[1] == 't' && type[2] == 'r' && type[3] >= '0' && type[3] <= '9') {
		/* strN: printable ASCII, at most N characters, N being the width
		 * of the field the OLT reads the value into. The three characters
		 * flash refuses are refused here first. */
		unsigned long max = 0, k;

		for (k = 3; type[k] >= '0' && type[k] <= '9'; k++)
			max = max * 10 + (unsigned long)(type[k] - '0');
		if (type[k] || !max)
			return 0;
		return printable_ok(v, max);
	}
	if (seq(type, "hostport")) {
		/* host or host:port, the form busybox ntpd -p and syslogd -R
		 * both take: an IPv4 literal or a hostname, letters, digits,
		 * dots and hyphens, then an optional :1-65535. No spaces or
		 * quotes, which is the point: svc-syslogd.sh and svc-ntpd.sh
		 * read this value back out of the store into a command line.
		 * A hostname is labels of 1-63 characters between dots, none
		 * starting or ending with a hyphen; a name made only of digits
		 * and dots must be a whole IPv4 address, because the resolver
		 * would otherwise read it as one (or fail on it, and ntpd
		 * would exit and be respawned for ever). */
		unsigned long hlen = 0, port = 0, pdigits = 0, lab = 0, numeric = 1;
		unsigned long o[4];
		char host[256];

		/* Empty clears the key (odi-oss flash removes it): remote
		 * logging and NTP off. */
		if (!v[0])
			return 1;

		for (i = 0; v[i] && v[i] != ':'; i++) {
			char c = v[i];

			if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			      (c >= '0' && c <= '9') || c == '.' || c == '-'))
				return 0;
			if (c == '.') {
				if (!lab || lab > 63 || v[i - 1] == '-')
					return 0;
				lab = 0;
			} else {
				if (c == '-' && !lab)
					return 0;
				if (c < '0' || c > '9')
					numeric = 0;
				lab++;
			}
			if (hlen >= 253)
				return 0;
			host[hlen++] = c;
		}
		if (!hlen || !lab || lab > 63 || v[i - 1] == '-')
			return 0;
		host[hlen] = 0;
		if (numeric && !quad(host, o))
			return 0;
		if (v[i] == ':') {
			for (i++; v[i]; i++) {
				if (v[i] < '0' || v[i] > '9' || ++pdigits > 5)
					return 0;
				port = port * 10 + (unsigned long)(v[i] - '0');
			}
			return pdigits && port >= 1 && port <= 65535;
		}
		return 1;
	}
	if (seq(type, "ascii14")) {
		/* ONU_HW_VERSION: at most 14 printable ASCII characters, the
		 * width of the ONU-G version attribute. Empty clears the key
		 * (odi-oss flash removes it, and omcid then reports the device
		 * id). The three flash refuses -- a quote, < and & -- are
		 * refused here first. */
		return printable_ok(v, 14);
	}
	if (seq(type, "ascii4")) {
		/* ONU_VENDOR_ID: exactly 4 printable ASCII characters, the
		 * width of the ONU-G vendor id. omcid ignores any other length
		 * whole. Empty clears the key (odi-oss flash removes it, and
		 * omcid then reports the first four characters of the serial
		 * number). The three flash refuses -- a quote, < and & -- are
		 * refused here first. */
		return !v[0] || (printable_ok(v, 4) && slen(v) == 4);
	}
	if (seq(type, "tzstr")) {
		/* POSIX_TZ_STRING, the time zone of the stick (tz.sh writes it to
		 * /etc/TZ). Empty is UTC, the stock default of the key. Otherwise
		 * what tz.sh accepts: at most 64 characters, only letters, digits
		 * and + - , . / :, starting with a zone name of three or more
		 * letters and then an offset (an optional sign and a digit). The
		 * quoted form with angle brackets is refused: flash cannot store
		 * a < in a value. */
		unsigned long n = 0;

		if (!v[0])
			return 1;
		for (i = 0; v[i]; i++) {
			unsigned char c = (unsigned char)v[i];

			if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
			      (c >= '0' && c <= '9') || c == '+' || c == '-' ||
			      c == ',' || c == '.' || c == '/' || c == ':'))
				return 0;
		}
		if (i > 64)
			return 0;
		while ((v[n] >= 'A' && v[n] <= 'Z') || (v[n] >= 'a' && v[n] <= 'z'))
			n++;
		if (n < 3)
			return 0;
		if (v[n] == '+' || v[n] == '-')
			n++;
		return v[n] >= '0' && v[n] <= '9';
	}
	if (seq(type, "fwdop")) {
		/* RTK_DEVINFO_SPECVER, the stock FwdOp override, which odi-oss
		 * omcid reads too: up to 12 entries separated by commas or
		 * spaces, each INSTANCE or INSTANCE:FWDOP (no FWDOP means
		 * 0x02). The class 84 instance is decimal or 0x hex, 0..65535,
		 * the code likewise, 0..255. omcid turns the whole key off on
		 * anything else or on an instance named twice, so it is
		 * refused here. Empty: no override. */
		unsigned long seen[12], n = 0, k, inst, code;

		i = 0;
		while (v[i]) {
			if (v[i] == ',' || v[i] == ' ') {
				i++;
				continue;
			}
			if (n >= 12 || !fwdop_num(v, &i, 5, 65535, &inst))
				return 0;
			if (v[i] == ':') {
				i++;
				if (!fwdop_num(v, &i, 3, 255, &code))
					return 0;
			}
			if (v[i] && v[i] != ',' && v[i] != ' ')
				return 0;
			for (k = 0; k < n; k++)
				if (seen[k] == inst)
					return 0;
			seen[n++] = inst;
		}
		return 1;
	}
	if (seq(type, "routes"))
		return lan_routes_parse(v, 0, 0, 0) >= 0;
	if (seq(type, "ipv4list3"))
		return dns_list_parse(v, 0) >= 0;
	if (seq(type, "vlanid"))
		return mgmt_vid_parse(v) >= 0;
	if (seq(type, "mcastvid"))
		return mcast_vid_parse(v) >= 0;
	if (seq(type, "cidr4host"))
		return mgmt_cidr_parse(v, 0, 0) >= 0;
	if (seq(type, "fixedme")) {
		/* OMCI_FIXED_ME: up to 16 entries separated by commas or
		 * spaces, each CLASS:HEX (any instance of the class) or
		 * CLASS:INSTANCE:ATTR:HEX (one attribute of one entity).
		 * Class decimal 1..65535; instance decimal or 0x hex
		 * 0..65535; attribute decimal 1..16; hex with an optional 0x,
		 * 1 to 25 bytes (an even count of 2..50 digits). A class
		 * cannot be listed twice in the first form, in both forms, or
		 * with the same instance and attribute twice. omcid turns the
		 * whole key off on anything else, so it is refused here.
		 * Empty clears the key. */
		struct { unsigned long cls, inst, attr; } fe[16];
		unsigned long n = 0, k;

		if (!v[0])
			return 1;
		i = 0;
		while (v[i]) {
			unsigned long cls = 0, cd = 0, hd = 0, inst = 0, attr = 0, colons = 0, t;
			int any;

			for (; v[i] >= '0' && v[i] <= '9'; i++) {
				if (++cd > 5)
					return 0;
				cls = cls * 10 + (unsigned long)(v[i] - '0');
			}
			if (!cd || cls < 1 || cls > 65535 || v[i] != ':' || n >= 16)
				return 0;
			i++;
			/* One colon more means INSTANCE:ATTR: come first. */
			for (t = i; v[t] && v[t] != ',' && v[t] != ' '; t++)
				if (v[t] == ':')
					colons++;
			if (colons != 0 && colons != 2)
				return 0;
			any = colons == 0;
			if (!any) {
				unsigned long id = 0;

				if (v[i] == '0' && (v[i + 1] == 'x' || v[i + 1] == 'X')) {
					for (i += 2; hexval(v[i]) >= 0; i++) {
						if (++id > 4)
							return 0;
						inst = inst * 16 + (unsigned long)hexval(v[i]);
					}
				} else {
					for (; v[i] >= '0' && v[i] <= '9'; i++) {
						if (++id > 5)
							return 0;
						inst = inst * 10 + (unsigned long)(v[i] - '0');
					}
				}
				if (!id || inst > 65535 || v[i] != ':')
					return 0;
				for (id = 0, i++; v[i] >= '0' && v[i] <= '9'; i++) {
					if (++id > 2)
						return 0;
					attr = attr * 10 + (unsigned long)(v[i] - '0');
				}
				if (!id || attr < 1 || attr > 16 || v[i] != ':')
					return 0;
				i++;
			}
			if (v[i] == '0' && (v[i + 1] == 'x' || v[i + 1] == 'X'))
				i += 2;
			for (; hexval(v[i]) >= 0; i++)
				hd++;
			if (hd < 2 || hd > 50 || hd % 2)
				return 0;
			for (k = 0; k < n; k++) {
				if (fe[k].cls != cls)
					continue;
				if (any || !fe[k].attr ||
				    (fe[k].inst == inst && fe[k].attr == attr))
					return 0;
			}
			fe[n].cls = cls;
			fe[n].inst = inst;
			fe[n].attr = any ? 0 : attr;
			n++;
			if (!v[i])
				break;
			if (v[i] != ',' && v[i] != ' ')
				return 0;
			while (v[i] == ',' || v[i] == ' ')
				i++;
			if (!v[i])
				return 0;              /* trailing separator */
		}
		return n > 0;
	}
	if (seq(type, "string")) {
		/* A stock text key. The longest value on the stock store is 191
		 * characters, all printable ASCII. 255 leaves room and stays well
		 * inside what the daemon reads in one piece. */
		return printable_ok(v, 255);
	}

	/*
	 * An unrecognised type is refused, not waved through.
	 *
	 * This used to `return 1` for anything it did not know, which meant a
	 * typo in the schema's type column -- `itn` for `int` -- silently
	 * disabled validation for that key while every other check still
	 * passed. Failing closed turns that into a visible refusal instead.
	 * scripts/check-schema.py validates the column against this same set,
	 * so the two cannot drift apart unnoticed.
	 */
	return 0;
}

/*
 * Never writable, whatever the schema says.
 *
 * A wrong SerDes mode takes out telnet, ssh, this UI and the exporter
 * simultaneously, because every one of them arrives over that link. What is
 * left is a serial console behind soldered UART pads. The schema marks these
 * too; this list exists so that a bad schema edit cannot be the only thing
 * standing between a typo and a bricked stick.
 */
int refused_key(const char *k)
{
	return seq(k, "LAN_SDS_MODE") || seq(k, "LAN_SPEED_MODE") ||
	       seq(k, "FIBER_MODE");
}

/*
 * Look a key up in the schema, copying the columns the write path needs.
 *
 * `address` matters more than it looks. A table row is displayed as
 * SW_PORT_TBL[1].PVID, which is this project's own notation, while xmlconfig
 * wants SW_PORT_TBL.1.PVID. Handing the display form to `flash set` does not
 * fail — it resolves to a DIFFERENT entry, writes that, and exits 0 echoing
 * the wrong key. Silently writing the wrong setting while reporting success is
 * the worst failure available here, so the address column exists to make the
 * two forms impossible to confuse.
 */
int schema_lookup(const char *buf, const char *name,
			 char *addr, unsigned long dcap,
			 char *type, unsigned long tcap,
			 char *writable, unsigned long wcap,
			 char *apply, unsigned long acap)
{
	unsigned long i = 0;

	addr[0] = 0;
	type[0] = 0;
	writable[0] = 0;
	apply[0] = 0;
	while (buf[i]) {
		unsigned long ls = i, le = i, p, c, fs;

		while (buf[le] && buf[le] != '\n')
			le++;
		if (buf[ls] == '#' || ls == le)
			goto next;

		/* column 0 is the name */
		p = ls;
		while (p < le && buf[p] != '\t')
			p++;
		{
			unsigned long n = 0;

			while (name[n] && ls + n < p && name[n] == buf[ls + n])
				n++;
			if (name[n] || ls + n != p)
				goto next;
		}
		/*
		 * Every column through 6 must be present.
		 *
		 * The out-params were zeroed on entry, so a truncated row used
		 * to leave writable and type as "" -- and "" is neither "never"
		 * nor "identity", which made the key writable, and made type_ok
		 * return 1 for anything. A malformed row became the most
		 * permissive row in the file. It matters because confd prefers
		 * /etc/config/confd/keys.tsv, edited live on the device, which
		 * `make check` never sees.
		 */
		for (c = 1; c <= 6; c++) {
			if (p >= le)
				return 0;
			p++;
			fs = p;
			while (p < le && buf[p] != '\t')
				p++;
			if (c == 2) {
				unsigned long n = 0;

				while (fs + n < p && n + 1 < dcap)
					addr[n] = buf[fs + n], n++;
				addr[n] = 0;
			} else if (c == 4) {
				unsigned long n = 0;

				while (fs + n < p && n + 1 < tcap)
					type[n] = buf[fs + n], n++;
				type[n] = 0;
			} else if (c == 5) {
				unsigned long n = 0;

				while (fs + n < p && n + 1 < acap)
					apply[n] = buf[fs + n], n++;
				apply[n] = 0;
			} else if (c == 6) {
				unsigned long n = 0;

				while (fs + n < p && n + 1 < wcap)
					writable[n] = buf[fs + n], n++;
				writable[n] = 0;
			}
		}
		return 1;
next:
		i = (buf[le] == '\n') ? le + 1 : le;
	}
	return 0;
}

/*
 * Column `col` of the row whose first column is `name`. Same shape as
 * schema_lookup, but for the files where only one field is wanted.
 *
 * A row shorter than `col` yields an empty string and 0, so a caller cannot
 * mistake "the file does not say" for "the file says nothing applies".
 */
int tsv_field(const char *buf, const char *name, unsigned long col,
		     char *out, unsigned long cap)
{
	unsigned long i = 0;

	out[0] = 0;
	while (buf[i]) {
		unsigned long ls = i, le = i, p, c, fs, n = 0;

		while (buf[le] && buf[le] != '\n')
			le++;
		if (buf[ls] == '#' || ls == le)
			goto next;

		p = ls;
		while (p < le && buf[p] != '\t')
			p++;
		while (name[n] && ls + n < p && name[n] == buf[ls + n])
			n++;
		if (name[n] || ls + n != p)
			goto next;

		for (c = 1; c <= col; c++) {
			if (p >= le)
				return 0;      /* short row */
			p++;
			fs = p;
			while (p < le && buf[p] != '\t')
				p++;
			if (c == col) {
				unsigned long k = 0;

				while (fs + k < p && k + 1 < cap)
					out[k] = buf[fs + k], k++;
				out[k] = 0;
				return 1;
			}
		}
		return 0;
next:
		i = (buf[le] == '\n') ? le + 1 : le;
	}
	return 0;
}

/*
 * The range and option-list checks from meta.tsv, enforced server side.
 *
 * The browser applies these too, but that was ALL that applied them: an
 * out-of-range VLAN ID typed into the page was marked invalid in red and then
 * POSTed anyway, because save() never consulted the marking and the daemon had
 * no notion of a range at all. A VLAN ID of 99999 is a valid integer and was
 * written to flash as one.
 *
 * Returns 0 and fills `why` when the value is not acceptable.
 */
int meta_ok(const char *name, const char *v, const char **why)
{
	char field[512];

	*why = 0;

	if (tsv_field(META_BUF, name, 3, field, sizeof(field)) && field[0]) {
		unsigned long i = 0;
		int found = 0;

		/* options are value=label pairs joined by '|'. Only the value
		 * half is compared; the label is for the page. */
		while (field[i] && !found) {
			unsigned long vs = i, k = 0;

			while (field[i] && field[i] != '=' && field[i] != '|')
				i++;
			if (field[i] == '=') {
				while (vs + k < i && v[k] && v[k] == field[vs + k])
					k++;
				if (vs + k == i && !v[k])
					found = 1;
			}
			while (field[i] && field[i] != '|')
				i++;
			if (field[i] == '|')
				i++;
		}
		if (!found) {
			*why = "not one of the values this key accepts";
			return 0;
		}
	}

	if (tsv_field(META_BUF, name, 5, field, sizeof(field)) && field[0]) {
		unsigned long i = 0, lo = 0, hi = 0, n = 0;

		while (field[i] >= '0' && field[i] <= '9')
			lo = lo * 10 + (unsigned long)(field[i++] - '0');
		if (field[i] != '-')
			return 1;              /* malformed range: check-schema.py catches it */
		i++;
		while (field[i] >= '0' && field[i] <= '9')
			hi = hi * 10 + (unsigned long)(field[i++] - '0');
		if (field[i])
			return 1;

		/* Reached only for a key whose type already proved it decimal. */
		for (i = 0; v[i]; i++) {
			if (v[i] < '0' || v[i] > '9')
				return 1;
			n = n * 10 + (unsigned long)(v[i] - '0');
			if (n > 0xffffff)
				break;
		}
		if (n < lo || n > hi) {
			*why = "outside the range this key accepts";
			return 0;
		}
	}
	return 1;
}

static int key_line(const char *s, const char *key);

/*
 * The stored value of a key, by `flash get` (the same call safe-mode.sh makes).
 * 0 when the key is absent or empty, or the call fails.
 *
 * stdout and stderr share the buffer, so a failed call can print a line that
 * holds an = of its own. The exit status must be 0 and the first line must
 * start with "KEY=", the way write_key reads its own echo; anything else is
 * not a value.
 */
int read_key(const char *addr, char *out, unsigned long cap)
{
	char *argv[4];
	char buf[512];
	unsigned long i = 0, vs, n = 0, k;
	long got, code;

	out[0] = 0;
	argv[0] = "flash";
	argv[1] = "get";
	argv[2] = (char *)addr;
	argv[3] = 0;
	got = run_to_buf_ex(FLASH_PATH, argv, buf, sizeof(buf), &code, FLASH_TIMEOUT_MS);
	if (got <= 0 || code != 0 || !key_line(buf, addr))
		return 0;
	while (buf[i] == '\n' || buf[i] == '\r')
		i++;
	for (k = 0; addr[k]; k++)
		i++;
	vs = ++i;                       /* past the = key_line found */
	while (buf[i] && buf[i] != '\n' && buf[i] != '\r')
		i++;
	while (vs + n < i && n + 1 < cap)
		out[n] = buf[vs + n], n++;
	out[n] = 0;
	return n > 0;
}

/*
 * Whether this image has a key at all: `flash get` prints "KEY=" for one it
 * has, set or not, and "GET fail." with exit 1 for a name it does not know.
 * -1 when the call itself did not end that way, so nothing is known.
 */
int key_known(const char *addr)
{
	char *argv[4];
	char buf[512];
	long got, code;

	argv[0] = "flash";
	argv[1] = "get";
	argv[2] = (char *)addr;
	argv[3] = 0;
	got = run_to_buf_ex(FLASH_PATH, argv, buf, sizeof(buf), &code, FLASH_TIMEOUT_MS);
	if (got > 0 && code == 0)
		return key_line(buf, addr);
	return got > 0 && code == 1 && spre(buf, "GET fail") ? 0 : -1;
}

/*
 * The value of an odi-only key straight from the file `flash` keeps them in
 * (ODI_CONF_PATH, plain KEY=value lines), with no child process: for the
 * routes that need no session and so must not wait on `flash`. The first line
 * that starts with "KEY=" wins, as in `flash get`. 0 when the file or the key
 * is absent or empty. A file longer than the buffer is read as far as it goes,
 * and a line cut by the end of the buffer is not used, so a key past 8 KB
 * reads as absent (the file holds about thirty short keys). confd serves one
 * request at a time, so the static buffer is not shared.
 */
int read_odi_key(const char *key, char *out, unsigned long cap)
{
	static char file[8192];
	unsigned long i = 0, kl = 0, n = 0;
	long got;

	out[0] = 0;
	got = read_file(ODI_CONF_PATH, file, sizeof(file));
	if (got <= 0)
		return 0;
	while (key[kl])
		kl++;
	while (file[i]) {
		unsigned long ls = i, le = i, k = 0;

		while (file[le] && file[le] != '\n')
			le++;
		if (!file[le] && (unsigned long)got + 1 >= sizeof(file))
			break;          /* cut by the buffer: not a whole line */
		while (k < kl && ls + k < le && file[ls + k] == key[k])
			k++;
		if (k == kl && ls + kl < le && file[ls + kl] == '=') {
			unsigned long vs = ls + kl + 1;

			if (le > vs && file[le - 1] == '\r')
				le--;
			while (vs + n < le && n + 1 < cap)
				out[n] = file[vs + n], n++;
			out[n] = 0;
			return n > 0;
		}
		i = file[le] ? le + 1 : le;
	}
	return 0;
}

/*
 * An address against its netmask: the network address (host bits all zero)
 * and the broadcast address (all one) cannot be a host's. The kernel takes
 * them, so type_ok cannot see it, and network.sh refuses them at boot, falling
 * back to 192.168.1.1/24. The web page makes the same check in
 * web/validate.js (hostMaskProblem); the three must agree.
 *
 * Returns 0 only when both parse as an address and a netmask and the address is
 * one of the two; an unusable netmask is its own refusal, not this one's.
 */
int host_in_mask_ok(const char *ip, const char *mask)
{
	unsigned long a[4], m[4], host_zero = 1, host_ones = 1, k;

	if (!type_ok("ipv4host", ip) || !type_ok("netmask", mask) ||
	    !quad(ip, a) || !quad(mask, m))
		return 1;
	for (k = 0; k < 4; k++) {
		unsigned long h = a[k] & (255 - m[k]);

		if (h)
			host_zero = 0;
		if (h != 255 - m[k])
			host_ones = 0;
	}
	return !host_zero && !host_ones;
}

/*
 * Write one key and read it back.
 *
 * `flash set` is used rather than driving xmlconfig directly because it also
 * decides whether the value belongs in the CS or the HS file, which is not
 * something to reimplement. Exactly three arguments matter: with more, flash
 * treats them as a list to hex-encode and concatenate. Values reach execve as
 * one argv element with no shell in between, so a space or a quote in a value
 * is data rather than syntax.
 *
 * The read-back is the point. The stock `flash set` cannot clear a key at all
 * — its set branch is guarded by [ "$3" != "" ], so an empty value falls
 * through to the usage text and exits 1 while looking like it worked. The
 * odi-oss flash stores an empty value for a stock key, and removes an
 * odi-only one.
 *
 * Returns 1 when the read-back matches, 0 when it holds another value (in
 * out), and -1 when there is no read-back. In that case out holds the reason:
 * the first line flash printed when it failed (stdout and stderr share the
 * buffer, so "flash: no such key: GPON_SN" arrives here), or a short sentence
 * when flash timed out, could not be started or said nothing usable. out is a
 * string on every path.
 */
static void copy_line(char *out, unsigned long cap, const char *s)
{
	unsigned long n = 0;

	if (!cap)
		return;
	while (*s == '\n' || *s == '\r')
		s++;
	while (s[n] && s[n] != '\n' && s[n] != '\r' && n + 1 < cap) {
		out[n] = s[n];
		n++;
	}
	out[n] = 0;
}

/* Whether the first line of s starts with "key=". */
static int key_line(const char *s, const char *key)
{
	while (*s == '\n' || *s == '\r')
		s++;
	while (*key && *s == *key)
		s++, key++;
	return !*key && *s == '=';
}

int write_key(const char *addr, const char *value, char *out, unsigned long cap)
{
	char *argv[5];
	char buf[VALUE_MAX + 256];
	unsigned long i = 0, vs;
	long got, code;

	if (cap)
		out[0] = 0;
	argv[0] = "flash";
	argv[1] = "set";
	argv[2] = (char *)addr;
	argv[3] = (char *)value;
	argv[4] = 0;

	got = run_to_buf_ex(FLASH_PATH, argv, buf, sizeof(buf), &code, FLASH_TIMEOUT_MS);
	if (got == -2) {
		copy_line(out, cap, "flash set timed out");
		return -1;
	}
	if (got < 0 || code == 127) {
		/* 127 is run_to_buf_ex's own "execve failed". */
		copy_line(out, cap, "flash set could not be started");
		return -1;
	}

	/* A failed set says why on its first line, and that line can hold an
	 * = of its own. It is passed on as the reason unless it really is
	 * KEY=value for this key. */
	if (code != 0 && !key_line(buf, addr)) {
		copy_line(out, cap, buf);
		if (!out[0])
			copy_line(out, cap, "flash set failed and printed nothing");
		return -1;
	}

	/* flash echoes "KEY=value" from its own xmlconfig -g when it is done. */
	while (buf[i] && buf[i] != '=')
		i++;
	if (!buf[i]) {
		copy_line(out, cap, "flash set gave no read-back");
		return -1;
	}
	vs = ++i;
	while (buf[i] && buf[i] != '\n' && buf[i] != '\r')
		i++;
	{
		unsigned long n = 0;

		while (vs + n < i && n + 1 < cap)
			out[n] = buf[vs + n], n++;
		out[n] = 0;
	}
	return seq(out, value);
}

/*
 * Restart the OMCI stack so a change takes effect without a reboot.
 *
 * PATH is not optional: omci_app shells out to `flash` itself and inherits it,
 * and without /etc/scripts it reads a zero MAC and exits with
 * "GPON mac_check fail", taking the ONU off the line. runomci.sh also calls
 * runigmp.sh, which noisily fails to re-insmod a loaded module and to start a
 * second igmpd; neither is an error worth reporting.
 */
int apply_omci(void)
{
	static char *const argv[] = { "sh", 0 };
	static const char script[] =
		"PATH=$PATH:/etc/scripts\n"
		"kill $(pidof omci_app) 2>/dev/null\n"
		"i=0; while [ $i -lt 15 ] && pidof omci_app >/dev/null 2>&1; do sleep 1; i=$((i+1)); done\n"
		"trap '' HUP\n"
		"( /etc/runomci.sh >/dev/null 2>&1 & )\n"
		"sleep 3\n"
		"pidof omci_app >/dev/null 2>&1 && echo APPLIED || echo FAILED\n";
	char buf[256];
	unsigned long i;

	if (run_script_to_buf("/bin/sh", argv, script, buf, sizeof(buf),
			      APPLY_TIMEOUT_MS) <= 0)
		return 0;
	for (i = 0; buf[i]; i++)
		if (spre(buf + i, "APPLIED"))
			return 1;
	return 0;
}

/*
 * `flash all cs` and `flash all hs` — two forks for every value on the device.
 * Reading them key by key would be 184 forks at ~30 ms each, which is a five
 * second page load; the cost of a fork here is the process, not the work.
 *
 * -1 when a dump fails, -2 when the two do not fit in `values`. Never a part:
 * run_to_buf keeps what fits and discards the rest, so a full buffer means the
 * store was cut, and the hs store -- the identity keys, which /api/backup
 * exists to save -- is the half that goes. A dump that fills the buffer to the
 * last byte exactly is counted as cut too; it cannot be told apart.
 *
 * `strict` is for /api/backup, which says the file holds both stores: each
 * dump must then exit 0 and print something. Without it an hs dump may fail
 * or be empty and the cs values are still served, with whatever flash said
 * in place of the hs store (stderr comes down the same pipe), so the page
 * opens on a stick whose hs store is gone. That is not a backup.
 */
long load_values(int strict)
{
	static char *const cs[] = { "flash", "all", "cs", 0 };
	static char *const hs[] = { "flash", "all", "hs", 0 };
	long a, b, code = -1;

	a = run_to_buf_ex(FLASH_PATH, cs, values, sizeof(values), &code,
			  FLASH_TIMEOUT_MS);
	if (a <= 0 || (strict && code != 0))
		return -1;
	if ((unsigned long)a + 1 >= sizeof(values))
		return -2;
	b = run_to_buf_ex(FLASH_PATH, hs, values + a, sizeof(values) - (unsigned long)a,
			  &code, FLASH_TIMEOUT_MS);
	if (b < 0 || (strict && (b == 0 || code != 0)))
		return -1;
	if ((unsigned long)(a + b) + 1 >= sizeof(values))
		return -2;
	return a + b;
}

/*
 * Emit {"NAME":"value",...} from `flash all` XML.
 *
 * Table rows are keyed as TBL[index].Field so they are addressable and match
 * what gen-schema.py writes, since the browser joins the two by name.
 */
void emit_values_json(int fd, const char *buf)
{
	emit_values_json_hiding(fd, buf, 0, 0);
}

/*
 * The same, with the values of the named scalar keys left empty: the key is
 * still listed so the page finds the field, but what it holds is not sent.
 * With a list to hide, so are all table rows but those of SW_PORT_TBL, the one
 * table the page shows: a stock store has the MAC and the PPPoE login in others.
 */
void emit_values_json_hiding(int fd, const char *buf, const char *const *hide,
			     unsigned long nhide)
{
	unsigned long i = 0;
	int first = 1;
	char table[64];
	char index[8];

	table[0] = 0;
	index[0] = 0;

	put_fd(fd, "{");
	while (buf[i]) {
		unsigned long ls = i, le = i;

		while (buf[le] && buf[le] != '\n')
			le++;

		/* Skip indentation before matching. `flash all` indents with
		 * spaces and /etc/config_default*.xml with tabs, and matching
		 * literal prefixes meant the defaults file parsed as zero
		 * values — an empty answer that looked like "no defaults" rather
		 * than a parse failure. */
		while (ls < le && (buf[ls] == ' ' || buf[ls] == '\t'))
			ls++;

		/* A table Dir ends here. The store never nests Dirs (max depth 1
		 * in every flash all dump and config xml on file), so closing one
		 * simply leaves table context. Without this, a scalar printed after
		 * the last table block -- the odi-only keys flash all appends before
		 * </Config> -- was read as a value of that table, had no index, and
		 * was dropped. */
		if (spre(buf + ls, "</Dir>")) {
			table[0] = 0;
			index[0] = 0;
			goto next;
		}

		if (spre(buf + ls, "<Dir Name=\"")) {
			unsigned long p = ls, n = 0;

			while (p < le && buf[p] != '"')
				p++;
			p++;
			while (p < le && buf[p] != '"' && n + 1 < sizeof(table))
				table[n++] = buf[p++];
			table[n] = 0;
			index[0] = 0;
			if (seq(table, "MIB_TABLE") || seq(table, "HW_MIB_TABLE"))
				table[0] = 0;
			/* <!--index=N--> on the same line */
			for (p = ls; p + 8 < le; p++) {
				if (spre(buf + p, "index=")) {
					unsigned long m = 0;

					p += 6;
					while (p < le && buf[p] >= '0' && buf[p] <= '9' &&
					       m + 1 < sizeof(index))
						index[m++] = buf[p++];
					index[m] = 0;
					break;
				}
			}
			goto next;
		}

		if (spre(buf + ls, "<Value Name=\"")) {
			unsigned long p = ls, ks, ke, vs, ve;

			while (p < le && buf[p] != '"')
				p++;
			ks = ++p;
			while (p < le && buf[p] != '"')
				p++;
			ke = p;
			p++;
			while (p < le && buf[p] != '"')
				p++;
			vs = ++p;
			while (p < le && buf[p] != '"')
				p++;
			ve = p;
			if (ke <= ks || ve < vs)
				goto next;

			/*
			 * A value inside a table Dir that carries no index has
			 * no addressable form -- TBL..Field is not a thing
			 * xmlconfig accepts -- so it is dropped rather than
			 * emitted bare. Emitted bare it would collide with a
			 * real scalar of the same name, and the four
			 * implementations of this parser disagreed about it:
			 * gen-schema.py dropped it and the other three did not.
			 */
			if (table[0] && !index[0])
				goto next;

			if (!first)
				put_fd(fd, ",");
			first = 0;
			put_fd(fd, "\"");
			if (table[0] && index[0]) {
				put_json_cstr(fd, table);
				put_fd(fd, "[");
				put_json_cstr(fd, index);
				put_fd(fd, "].");
			}
			put_json_str(fd, buf + ks, ke - ks);
			put_fd(fd, "\":\"");
			if (table[0]) {
				if (nhide && !seq(table, "SW_PORT_TBL"))
					vs = ve;
			} else {
				unsigned long h;

				for (h = 0; h < nhide; h++)
					if (slen(hide[h]) == ke - ks &&
					    spre(buf + ks, hide[h]))
						break;
				if (h < nhide)
					vs = ve;
			}
			put_json_str(fd, buf + vs, ve - vs);
			put_fd(fd, "\"");
		}
next:
		i = (buf[le] == '\n') ? le + 1 : le;
	}
	put_fd(fd, "}");
}

/*
 * A TSV as JSON rows, given the column names. Comment lines and the header are
 * skipped, so the files stay readable and self-documenting on disk.
 */
void emit_tsv_json(int fd, const char *buf, const char **col, unsigned long ncol)
{
	unsigned long i = 0;
	int first = 1;

	put_fd(fd, "[");
	while (buf[i]) {
		unsigned long ls = i, le = i, p, c;

		while (buf[le] && buf[le] != '\n')
			le++;

		if (buf[ls] == '#' || ls == le || spre(buf + ls, "name\t"))
			goto next;   /* comment, blank line, or the header */

		if (!first)
			put_fd(fd, ",");
		first = 0;
		put_fd(fd, "{");
		p = ls;
		for (c = 0; c < ncol; c++) {
			unsigned long fs = p;

			while (p < le && buf[p] != '\t')
				p++;
			if (c)
				put_fd(fd, ",");
			put_fd(fd, "\"");
			put_fd(fd, col[c]);
			put_fd(fd, "\":\"");
			put_json_str(fd, buf + fs, p - fs);
			put_fd(fd, "\"");
			if (p < le)
				p++;
		}
		put_fd(fd, "}");
next:
		i = (buf[le] == '\n') ? le + 1 : le;
	}
	put_fd(fd, "]");
}
