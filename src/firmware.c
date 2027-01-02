/*
 * Boot selection and the firmware view.
 */

#include "confd.h"
#include "http.h"
#include "firmware.h"
#include "buffers.h"
#include "mib.h"
#include "uimage.h"

/*
 * Boot selection.
 *
 * U-Boot keeps a one-shot trial slot, and using it is the difference between an
 * experiment and a site visit. Setting sw_tryactive boots a partition ONCE with
 * the watchdog armed; if the image does not come up, the next boot returns to
 * whatever sw_commit names, unattended. A trial that boots fine still reverts on
 * the following reboot, so keeping an image is a separate deliberate act.
 *
 * The obvious-looking alternative — writing sw_commit straight away — makes an
 * unproven image permanent before it has booted even once, and is what every
 * runbook for this device used to say.
 *
 * sw_active is U-Boot's own record of what it last booted. It is written by the
 * bootloader on every boot and is never set here.
 */
/* How much of the flasher's output /api/firmware carries: enough for the
 * last dozen lines, which say where it is and whether it failed. */
#define FWU_LOG_TAIL 1600

const char *confd_exe = "";

/*
 * What each slot actually holds, read off its kernel partition.
 *
 * U-Boot sw_version<p> is only what the last updater chose to record there:
 * odi-oss fwu.sh records nothing unless asked, and the stock one records
 * whatever its tarball says. On a live stick it named an odi-oss build for
 * the slot holding the stock firmware. The uImage header in k<p> is written
 * by the flash itself, so it cannot drift from the image: its name field
 * ("Linux Kernel Image" on the stock base, "Linux Kernel Image 6.18" on
 * odi-oss) and its build time are what the page judges a slot by.
 *
 * 64 bytes, read with read(2) from the mtd character device: no child, no
 * wait on another process, nothing to bound. The partition index comes from
 * /proc/mtd by name, never assumed.
 */
static int mtd_index(const char *mtds, const char *name)
{
	unsigned long i = 0;

	while (mtds[i]) {
		unsigned long ls = i, q;

		while (mtds[i] && mtds[i] != '\n')
			i++;
		/* mtd4: 00148000 00010000 "k0" */
		if (spre(mtds + ls, "mtd")) {
			for (q = ls; q < i && mtds[q] != '"'; q++)
				;
			if (q < i && spre(mtds + q + 1, name)
			    && mtds[q + 1 + str_len(name)] == '"') {
				int n = 0;

				for (q = ls + 3; mtds[q] >= '0' && mtds[q] <= '9'; q++)
					n = n * 10 + (mtds[q] - '0');
				return n;
			}
		}
		if (mtds[i] == '\n')
			i++;
	}
	return -1;
}

/* The size of the partition `name`, in bytes, from the same /proc/mtd text
 * (hex, the second field), or 0. */
static unsigned long mtd_size(const char *mtds, const char *name)
{
	unsigned long i = 0;

	while (mtds[i]) {
		unsigned long ls = i, q;

		while (mtds[i] && mtds[i] != '\n')
			i++;
		if (spre(mtds + ls, "mtd")) {
			for (q = ls; q < i && mtds[q] != '"'; q++)
				;
			if (q < i && spre(mtds + q + 1, name)
			    && mtds[q + 1 + str_len(name)] == '"') {
				unsigned long v = 0;

				for (q = ls; q < i && mtds[q] != ':'; q++)
					;
				for (q++; q < i && mtds[q] == ' '; q++)
					;
				for (; q < i; q++) {
					char c = mtds[q];

					if (c >= '0' && c <= '9')
						v = v * 16 + (unsigned long)(c - '0');
					else if (c >= 'a' && c <= 'f')
						v = v * 16 + (unsigned long)(c - 'a') + 10;
					else
						break;
				}
				return v;
			}
		}
		if (mtds[i] == '\n')
			i++;
	}
	return 0;
}

/*
 * 1 when the kernel partition k<p> holds a uImage that U-Boot would boot: the
 * magic, the header CRC and the data CRC all hold (what bootm checks first).
 * An erased slot, one whose flash was cut short (the flasher writes the kernel
 * last, so a short write leaves it incomplete) and one holding something that
 * is not a uImage all fail. Reads the kernel partition once, through filebuf,
 * 64 KB at a time, with no child process; about 1.3 MB, a fraction of a second.
 */
int slot_kernel_ok(char p)
{
	char part[3] = { 'k', p, 0 };
	char dev[16] = "/dev/mtd";
	char mtds[1024];
	unsigned long n = 8, size, left, cap;
	unsigned int crc = 0, want;
	long fd, got;
	int idx;

	if (read_file("/proc/mtd", mtds, sizeof(mtds)) <= 0)
		return 0;
	idx = mtd_index(mtds, part);
	cap = mtd_size(mtds, part);
	if (idx < 0 || idx > 99 || !cap)
		return 0;
	if (idx >= 10)
		dev[n++] = (char)('0' + idx / 10);
	dev[n++] = (char)('0' + idx % 10);
	dev[n] = 0;
	fd = syscall3(__NR_open, (long)dev, O_RDONLY, 0);
	if (fd < 0)
		return 0;
	/* The header: read(2) on an mtd character device may return less. */
	for (n = 0; n < UIMAGE_HDR_LEN;) {
		got = syscall3(__NR_read, fd, (long)(filebuf + n), (long)(UIMAGE_HDR_LEN - n));
		if (got <= 0) {
			syscall3(__NR_close, fd, 0, 0);
			return 0;
		}
		n += (unsigned long)got;
	}
	size = uimage_header_ok((const unsigned char *)filebuf, cap);
	want = uimage_be32((const unsigned char *)filebuf + 24);
	if (!size) {
		syscall3(__NR_close, fd, 0, 0);
		return 0;
	}
	for (left = size; left;) {
		unsigned long chunk = left < sizeof(filebuf) ? left : sizeof(filebuf);

		got = syscall3(__NR_read, fd, (long)filebuf, (long)chunk);
		if (got <= 0) {
			syscall3(__NR_close, fd, 0, 0);
			return 0;
		}
		crc = uimage_crc32(crc, (const unsigned char *)filebuf, (unsigned long)got);
		left -= (unsigned long)got;
	}
	syscall3(__NR_close, fd, 0, 0);
	return crc == want;
}

/*
 * The whole flash as one file, for GET /api/flash-backup.
 *
 * The partitions are the eight that are real regions of the flash, in flash
 * order, each found by name in /proc/mtd (the first match): the other entries
 * are aliases of the running slot and 4 KiB placeholders. Each is read from
 * its read-only node, so the file is byte for byte what the ssh recipe of
 * odi-oss (docs/FLASHING.md) reads. Nothing is staged: /tmp is RAM.
 *
 * A child does the sending. The server is serial and the download lasts as
 * long as the client takes, so sent from the server itself it would hold every
 * other request, or need a bound so short that a slow link never finishes.
 * One child at a time, at the lowest priority so that omcid and the rest get
 * the CPU first, and killed by its own alarm after flash_backup_max_s.
 *
 * Everything that can be refused is refused before the 200: the eight nodes
 * are all open by then. After it, a read that fails or ends early can only
 * close the connection, short of the Content-Length that was announced, and
 * the client sees a failed download.
 */
static const char *const flash_part[] = {
	"boot", "env", "env2", "config", "k0", "r0", "k1", "r1"
};
#define FLASH_PARTS (sizeof(flash_part) / sizeof(flash_part[0]))

unsigned long flash_backup_max_s = FLASH_BACKUP_MAX_S;
static long flash_pid;

int flash_backup_running(void)
{
	long st = 0;

	/* 0 is "still running". Its pid is "just ended"; an error is "already
	 * reaped", by reap_leftovers(). */
	if (flash_pid && syscall3(__NR_waitpid, flash_pid, (long)&st, WNOHANG) != 0)
		flash_pid = 0;
	return flash_pid != 0;
}

static void flash_refuse(int fd, const char *status_line, const char *why,
			 const char *name)
{
	respond(fd, status_line, "text/plain", 0);
	put_fd(fd, why);
	put_fd(fd, name);
	put_fd(fd, "\n");
}

static void flash_close(const long *in, unsigned long n)
{
	while (n)
		syscall3(__NR_close, in[--n], 0, 0);
}

/* The child: header, then each partition up to its size in /proc/mtd. */
static void flash_send(int fd, const long *in, const unsigned long *size,
		       unsigned long total)
{
	static const char head[] =
		"Content-Disposition: attachment; filename=\"odi-flash-backup.bin\"\r\n"
		"Content-Length: ";
	char extra[sizeof(head) + 14];
	char dec[10];
	unsigned long i, n = 0, d = 0, left = total;

	while (head[n]) {
		extra[n] = head[n];
		n++;
	}
	do {
		dec[d++] = (char)('0' + left % 10);
		left /= 10;
	} while (left);
	while (d)
		extra[n++] = dec[--d];
	extra[n++] = '\r';
	extra[n++] = '\n';
	extra[n] = 0;
	respond(fd, "200 OK", "application/octet-stream", extra);

	for (i = 0; i < FLASH_PARTS; i++) {
		for (left = size[i]; left;) {
			unsigned long want = left < FLASH_BACKUP_CHUNK ? left : FLASH_BACKUP_CHUNK;
			long got = syscall3(__NR_read, in[i], (long)filebuf, (long)want);

			if (got <= 0) {
				put_fd(2, "confd: flash backup cut, a read of the flash failed\n");
				return;
			}
			if (write_all(fd, filebuf, (unsigned long)got) != got)
				return;	/* the client went away, or stopped reading */
			left -= (unsigned long)got;
		}
	}
}

void emit_flash_backup(int fd)
{
	char mtds[4096];
	unsigned long size[FLASH_PARTS], total = 0, i;
	long in[FLASH_PARTS], pid, k;

	if (flash_backup_running()) {
		flash_refuse(fd, "409 Conflict", "a flash backup is already downloading; "
			     "wait for it to end", "");
		return;
	}
	/* A write changes a slot under the read. */
	if (fwu_running()) {
		flash_refuse(fd, "409 Conflict", "a firmware write is running; take the "
			     "flash backup once it has finished", "");
		return;
	}
	if (read_file("/proc/mtd", mtds, sizeof(mtds)) <= 0) {
		flash_refuse(fd, "500 Internal Server Error", "cannot read /proc/mtd", "");
		return;
	}
	for (i = 0; i < FLASH_PARTS; i++) {
		char dev[20] = "/dev/mtd";
		unsigned long n = 8;
		int idx = mtd_index(mtds, flash_part[i]);

		size[i] = mtd_size(mtds, flash_part[i]);
		if (idx < 0 || idx > 99 || !size[i]) {
			flash_close(in, i);
			flash_refuse(fd, "500 Internal Server Error",
				     "no backup: /proc/mtd has no partition named ", flash_part[i]);
			return;
		}
		if (idx >= 10)
			dev[n++] = (char)('0' + idx / 10);
		dev[n++] = (char)('0' + idx % 10);
		dev[n++] = 'r';
		dev[n++] = 'o';
		dev[n] = 0;
		in[i] = syscall3(__NR_open, (long)dev, O_RDONLY, 0);
		if (in[i] < 0) {
			flash_close(in, i);
			flash_refuse(fd, "500 Internal Server Error",
				     "no backup: cannot open the read-only node of partition ",
				     flash_part[i]);
			return;
		}
		total += size[i];
	}

	/* Nothing may be left in the output buffer for both sides to send. */
	out_flush();
	pid = syscall3(__NR_fork, 0, 0, 0);
	if (pid == 0) {
		/* Only the client and the nodes stay open: the listening socket
		 * held here would keep the port taken after confd is stopped. */
		for (k = 3; k < 64; k++) {
			for (i = 0; i < FLASH_PARTS && in[i] != k; i++)
				;
			if (i == FLASH_PARTS && k != fd)
				syscall3(__NR_close, k, 0, 0);
		}
		/* A request can hold the password, see main.c. */
		memset(req, 0, sizeof(req));
		syscall3(__NR_setpriority, 0, 0, FLASH_BACKUP_NICE);
		/* SIGALRM, left at its default, ends the process. */
		syscall3(__NR_alarm, (long)flash_backup_max_s, 0, 0);
		flash_send(fd, in, size, total);
		out_flush();
		syscall3(__NR_exit, 0, 0, 0);
	}
	flash_close(in, FLASH_PARTS);
	if (pid < 0) {
		flash_refuse(fd, "503 Service Unavailable",
			     "no backup: could not start the process that sends it", "");
		return;
	}
	flash_pid = pid;
}

static void emit_slot(int fd, const char *mtds, char p)
{
	char part[3] = { 'k', p, 0 };
	char dev[16] = "/dev/mtd";
	unsigned char h[65];
	int idx = mtd_index(mtds, part);
	unsigned long n = 8, k;
	unsigned long t;

	put_fd(fd, "\"");
	write_all(fd, &p, 1);
	put_fd(fd, "\":{");
	if (idx < 0 || idx > 99)
		goto done;
	if (idx >= 10)
		dev[n++] = (char)('0' + idx / 10);
	dev[n++] = (char)('0' + idx % 10);
	dev[n] = 0;
	if (read_file(dev, (char *)h, sizeof(h)) != 64)
		goto done;
	/* IH_MAGIC, big-endian: anything else is not a uImage, and saying
	 * nothing is more honest than a guess. */
	if (h[0] != 0x27 || h[1] != 0x05 || h[2] != 0x19 || h[3] != 0x56)
		goto done;
	t = ((unsigned long)h[8] << 24) | ((unsigned long)h[9] << 16)
	  | ((unsigned long)h[10] << 8) | h[11];
	for (k = 32; k < 64 && h[k] >= 0x20 && h[k] < 0x7f; k++)
		;
	put_fd(fd, "\"kernel\":\"");
	put_json_str(fd, (const char *)h + 32, k - 32);
	put_fd(fd, "\",\"built\":");
	{
		char num[12];
		unsigned long m = 0;

		if (!t)
			num[m++] = '0';
		while (t) {
			num[m++] = (char)('0' + t % 10);
			t /= 10;
		}
		while (m)
			write_all(fd, &num[--m], 1);
	}
done:
	put_fd(fd, "}");
}

/*
 * Whether an `nv fallback` answer is one to go by. Three are:
 *   - exit 0 (a value, a dump, or the key not set in that copy), when it
 *     fit the buffer: a full one may have cut what the caller looks for;
 *   - exit 1 with the exact line odi-oss nv prints for no valid second
 *     copy;
 *   - exit 1 with the usage text of an nv without the verb, whose first
 *     line is "Usage: nv getenv [parameter_name]". That says nothing about
 *     a second copy, only that this nv cannot tell, and the write it then
 *     allows is the one a stick without the verb always had.
 * Anything else (no answer in time, killed by a signal, exit 3 for a
 * copy odi-oss nv could not read in full, another status or other words)
 * is no knowing, not "no fallback copy".
 */
static int nv_fallback_known(long got, long code, const char *buf, unsigned long cap)
{
	/* A NUL in the answer hides what follows it from every test below. */
	if (got < 0 || (unsigned long)got != str_len(buf))
		return 0;
	if (code == 0)
		return (unsigned long)got + 1 < cap;
	if (code != 1)
		return 0;
	return seq(buf, "nv: no valid second copy of the environment\n") ||
	       spre(buf, "Usage: nv getenv [parameter_name]\n");
}

/*
 * Whether a full `nv fallback` dump that exited 0 is one, in the shape odi-oss
 * nv prints it: its header line for the copy, then whole name=value lines, then
 * one empty line and nothing after it, with no NUL anywhere; and at most one
 * sw_commit, which names slot 0 or 1. Anything else is no knowing what that
 * copy says, as on the write route, which asks for sw_commit alone (nv_read).
 */
static int nv_fallback_dump_ok(const char *buf, long got)
{
	unsigned long i = 24;            /* past "Fallback environment: N\n" */
	int commits = 0;

	if (got < 0 || (unsigned long)got != str_len(buf))
		return 0;
	if (!spre(buf, "Fallback environment: 1\n") && !spre(buf, "Fallback environment: 2\n"))
		return 0;
	for (;;) {
		unsigned long le = i, eq = i;

		while (buf[le] && buf[le] != '\n')
			le++;
		if (buf[le] != '\n')
			return 0;                /* a last line without its end */
		if (le == i)
			return buf[le + 1] == 0;     /* the empty line ends it */
		while (eq < le && buf[eq] != '=')
			eq++;
		if (eq == i || eq == le)
			return 0;                /* not name=value */
		if (spre(buf + i, "sw_commit=") &&
		    (++commits > 1 || le != i + 11 || (buf[i + 10] != '0' && buf[i + 10] != '1')))
			return 0;
		i = le + 1;
	}
}

/* The sw_* lines of an `nv getenv` / `nv fallback` dump, as JSON members. */
static void emit_sw_pairs(int fd, const char *buf)
{
	unsigned long i = 0;
	int first = 1;

	while (buf[i]) {
		unsigned long ls = i, le = i, eq;

		while (buf[le] && buf[le] != '\n')
			le++;
		if (!spre(buf + ls, "sw_"))
			goto next;
		eq = ls;
		while (eq < le && buf[eq] != '=')
			eq++;
		if (eq == le)
			goto next;
		if (!first)
			put_fd(fd, ",");
		first = 0;
		put_fd(fd, "\"");
		put_json_str(fd, buf + ls, eq - ls);
		put_fd(fd, "\":\"");
		put_json_str(fd, buf + eq + 1, le - eq - 1);
		put_fd(fd, "\"");
next:
		i = (buf[le] == '\n') ? le + 1 : le;
	}
}

/*
 * The address in confirm-arp, copied to out, or "" when the content is not a
 * dotted IPv4 address. Blanks around it and a trailing newline are accepted;
 * anything else (a name, a fifth octet, a value over 255, a leading zero,
 * text after the address) is not an address, so the page never shows odd
 * bytes and the JSON needs no escaping.
 */
static void confirm_arp_addr(const char *buf, char *out, unsigned long cap)
{
	unsigned long i = 0, from, n;
	int oct;

	out[0] = 0;
	while (buf[i] == ' ' || buf[i] == '\t')
		i++;
	from = i;
	for (oct = 0; oct < 4; oct++) {
		unsigned long start = i, v = 0;

		while (buf[i] >= '0' && buf[i] <= '9' && i - start < 4) {
			v = v * 10 + (unsigned long)(buf[i] - '0');
			i++;
		}
		if (i == start || i - start > 3 || v > 255 || (buf[start] == '0' && i - start > 1))
			return;
		if (oct < 3) {
			if (buf[i] != '.')
				return;
			i++;
		}
	}
	n = i - from;
	while (buf[i] == ' ' || buf[i] == '\t' || buf[i] == '\r' || buf[i] == '\n')
		i++;
	if (buf[i] || n + 1 > cap)
		return;
	for (i = 0; i < n; i++)
		out[i] = buf[from + i];
	out[n] = 0;
}

/*
 * The two development files, as plain file reads. dev_confirm_arp is absent
 * when the file is absent, the address when it holds one, and "" when the
 * file exists without a valid address; dev_breadcrumbs is true only when its
 * file exists.
 */
/*
 * What the switch driver says about the management VLAN and the OLT: the VLANs
 * the OLT provisions for a service (a list of VIDs and ranges, "" when none or
 * unknown) and the management VLAN it keeps out because a service holds it
 * (0 for none). The page refuses a VID in the list, and says when the VLAN is
 * suspended. Only digits, commas and dashes are passed on.
 */
static void emit_mgmt_vlan_guard(int fd)
{
	char b[2049];
	long n = read_file(MGMT_SERVICE_VIDS_PATH, b, sizeof(b));
	unsigned long i, k = 0;

	put_fd(fd, ",\"service_vids\":\"");
	for (i = 0; n > 0 && i < (unsigned long)n; i++)
		if ((b[i] >= '0' && b[i] <= '9') || b[i] == ',' || b[i] == '-')
			b[k++] = b[i];
	if (k) {
		b[k] = 0;
		put_fd(fd, b);
	}
	put_fd(fd, "\",\"mgmt_vlan_clash\":");
	put_u32_fd(fd, mgmt_vlan_clash_vid());
}

/*
 * Whether the image has VLAN_MANU_OUTER_VID, which came after most of the keys
 * the page offers. The image does not change under a running confd, so one
 * answer is kept; a `flash` that did not answer is asked again. Left out while
 * not known.
 */
static void emit_outer_vid(int fd)
{
	static int known = -1;

	if (known < 0)
		known = key_known("VLAN_MANU_OUTER_VID");
	if (known >= 0)
		put_fd(fd, known ? ",\"outer_vid\":true" : ",\"outer_vid\":false");
}

/* The same for ODI_OWN_LINE, the switch for the own copy of the line keys. An
 * odi-only key that was never set is in no dump, so the values cannot tell an
 * image with it from one without. */
static void emit_own_line(int fd)
{
	static int known = -1;

	if (known < 0)
		known = key_known("ODI_OWN_LINE");
	if (known >= 0)
		put_fd(fd, known ? ",\"own_line\":true" : ",\"own_line\":false");
}

static void emit_dev_files(int fd)
{
	char raw[64], addr[20];

	if (file_exists(CONFIRM_ARP_PATH)) {
		if (read_file(CONFIRM_ARP_PATH, raw, sizeof(raw)) < 0)
			raw[0] = 0;
		confirm_arp_addr(raw, addr, sizeof(addr));
		put_fd(fd, ",\"dev_confirm_arp\":\"");
		put_fd(fd, addr);
		put_fd(fd, "\"");
	}
	if (file_exists(BREADCRUMBS_PATH))
		put_fd(fd, ",\"dev_breadcrumbs\":true");
}

void emit_firmware_json(int fd)
{
	respond(fd, "200 OK", "application/json", 0);
	emit_firmware_body(fd);
}

/*
 * The largest dump of `nv getenv` or `nv fallback`: odi-oss nv reads an
 * environment of at most 8 KB (ENV_MAX in src/nv/env.h there), its pairs end
 * in a NUL each where the dump has a newline, and the header line and the
 * closing empty line come on top. A buffer of 4 KB held a dump of half that
 * environment, and the sw_* lines after the cut were not shown. Static, so
 * the stack of a request does not carry it.
 */
#define NV_DUMP_MAX (8192 + 64)

/* The object alone, without a response head: /api/init carries it too. */
void emit_firmware_body(int fd)
{
	static char *const argv[] = { "nv", "getenv", 0 };
	static char buf[NV_DUMP_MAX];
	char ver[128];

	put_fd(fd, "{\"running\":\"");
	if (read_file("/etc/version", ver, sizeof(ver)) > 0) {
		unsigned long n = 0;

		while (ver[n] && ver[n] != '\n' && ver[n] != ' ')
			n++;
		put_json_str(fd, ver, n);
	}
	put_fd(fd, "\",\"mem\":\"");
	{
		/* Total RAM, so the upload note can state the real figure rather
		 * than a number baked into the page. */
		char mi[256];
		unsigned long k;

		if (read_file("/proc/meminfo", mi, sizeof(mi)) > 0) {
			for (k = 0; mi[k]; k++) {
				if (!spre(mi + k, "MemTotal:"))
					continue;
				k += 9;
				while (mi[k] == ' ')
					k++;
				{
					unsigned long e = k;

					while (mi[e] && mi[e] != ' ' && mi[e] != '\n')
						e++;
					/* kB -> MB, integer, good enough for a note */
					{
						unsigned long v = 0, q;

						for (q = k; q < e; q++)
							v = v * 10 + (unsigned long)(mi[q] - '0');
						v /= 1024;
						{
							char num[8];
							unsigned long n = 0;

							if (!v)
								num[n++] = '0';
							while (v) {
								num[n++] = (char)('0' + v % 10);
								v /= 10;
							}
							while (n)
								write_all(fd, &num[--n], 1);
						}
					}
				}
				break;
			}
		}
	}
	put_fd(fd, " MB\",\"env\":{");
	{
		/* Only from an nv that exited 0: what one that then failed
		 * printed, exit 3 included, is not the environment. Nor a dump
		 * that filled the buffer: it may have lost lines, and some sw_*
		 * of it shown as the whole would be wrong. */
		long code = -1;
		long got = run_to_buf_ex("/bin/nv", argv, buf, sizeof(buf), &code,
					 NV_TIMEOUT_MS);

		if (got > 0 && code == 0 && (unsigned long)got + 1 < sizeof(buf))
			emit_sw_pairs(fd, buf);
	}
	/*
	 * The OTHER copy of the redundant environment: what U-Boot uses if the
	 * winning copy is ever left invalid, which an interrupted setenv is how
	 * it happens. A plain setenv writes only the winning copy, so a trial
	 * can leave the two disagreeing about sw_commit, and a page that says
	 * "the next reboot returns to slot N" needs both answers. odi-oss nv
	 * prints it for `nv fallback`; the stock nv prints its usage text, which
	 * carries no sw_ line, so this is empty there rather than wrong.
	 */
	put_fd(fd, "},\"fallback\":{");
	{
		static char *const fargv[] = { "nv", "fallback", 0 };
		long code = -1;
		long got = run_to_buf_ex("/bin/nv", fargv, buf, sizeof(buf), &code,
					 NV_TIMEOUT_MS);
		int known = nv_fallback_known(got, code, buf, sizeof(buf)) &&
			    (code != 0 || nv_fallback_dump_ok(buf, got));

		if (known && got > 0 && code == 0)
			emit_sw_pairs(fd, buf);
		/* No knowing what that copy says (no answer in time, a copy
		 * odi-oss nv could not read in full, a dump that filled the
		 * buffer or is not one, any answer that is not one of the
		 * known ones): the page then offers no write, as the write
		 * route refuses one. */
		put_fd(fd, "},\"fallback_unsure\":");
		put_fd(fd, known ? "false" : "true");
	}
	put_fd(fd, ",\"slots\":{");
	{
		char mtds[1024];

		if (read_file("/proc/mtd", mtds, sizeof(mtds)) <= 0)
			mtds[0] = 0;
		emit_slot(fd, mtds, '0');
		put_fd(fd, ",");
		emit_slot(fd, mtds, '1');
	}
	put_fd(fd, "},\"confd\":\"");
	put_json_cstr(fd, BUILD_ID);
	put_fd(fd, "\",\"exe\":\"");
	put_json_cstr(fd, confd_exe);
	put_fd(fd, "\"");

	/*
	 * A background write, if fwu_starter.sh started one: its state line
	 * split into fields, and the end of the flasher's output. The page
	 * polls this while the state says running.
	 */
	{
		char st[96];
		long n = read_file(FWU_STATE, st, sizeof(st));

		/*
		 * A state of running with nothing running any more: the writer may
		 * have finished between the read and the check, so read once more.
		 * If it still says running, no result was recorded (a --foreground
		 * write never does, a killed supervisor cannot): "unknown", not
		 * failed, and the page must not wait for it.
		 */
		int gone = 0;

		if (n > 0 && spre(st, "running ") && !fwu_running()) {
			n = read_file(FWU_STATE, st, sizeof(st));
			gone = n > 0 && spre(st, "running ");
		}
		if (n > 0) {
			unsigned long i = 0, f;
			static const char *field[] = { "state", "pid", "slot", "rc" };

			put_fd(fd, ",\"write\":{");
			for (f = 0; f < 4; f++) {
				unsigned long b;

				while (st[i] == ' ')
					i++;
				b = i;
				while (st[i] && st[i] != ' ' && st[i] != '\n')
					i++;
				if (f)
					put_fd(fd, ",");
				put_fd(fd, "\"");
				put_fd(fd, field[f]);
				put_fd(fd, "\":\"");
				if (!f && gone)
					put_fd(fd, "unknown");
				else
					put_json_str(fd, st + b, i - b);
				put_fd(fd, "\"");
			}
			put_fd(fd, ",\"log\":\"");
			n = read_file(FWU_LOG, filebuf, sizeof(filebuf));
			if (n > 0) {
				/* The tail: the last lines are the ones that say
				 * where it is and whether it failed. */
				unsigned long from = (unsigned long)n > FWU_LOG_TAIL
					? (unsigned long)n - FWU_LOG_TAIL : 0;

				put_json_str(fd, filebuf + from, (unsigned long)n - from);
			}
			put_fd(fd, "\"}");
		}
	}

	/* The switch files this UI may toggle, and the override that makes
	 * LAN_IP_ADDR a dead letter while it exists. */
	put_fd(fd, ",\"switches\":{\"" SWITCH_OMCI_IDENTITY "\":");
	put_fd(fd, file_exists(SWITCH_DIR SWITCH_OMCI_IDENTITY) ? "true" : "false");
	put_fd(fd, ",\"" SWITCH_CONFD_SETUP "\":");
	put_fd(fd, file_exists(SWITCH_DIR SWITCH_CONFD_SETUP) ? "true" : "false");
	put_fd(fd, ",\"" SWITCH_UPDATE_OFF "\":");
	put_fd(fd, file_exists(SWITCH_DIR SWITCH_UPDATE_OFF) ? "true" : "false");
	put_fd(fd, ",\"" SWITCH_PON_STATE "\":");
	put_fd(fd, file_exists(SWITCH_DIR SWITCH_PON_STATE) ? "true" : "false");
	put_fd(fd, "},\"lanip_override\":");
	put_fd(fd, file_exists(LANIP_OVERRIDE) ? "true" : "false");
	/* Whether a partition of a whole-flash file can be written back here. */
	put_fd(fd, ",\"slot_restore\":");
	put_fd(fd, file_exists(FWU_SCRIPT) ? "true" : "false");
	/* Whether this image has the management VLAN: the kernel parameter the
	 * switch driver exports for it. The page offers MGMT_VLAN only then. */
	put_fd(fd, ",\"mgmt_vlan\":");
	put_fd(fd, file_exists(MGMT_VLAN_PARAM) ? "true" : "false");
	emit_mgmt_vlan_guard(fd);
	emit_outer_vid(fd);
	emit_own_line(fd);
	emit_dev_files(fd);

	/* Which credential is in force. A built-in default nobody can see is the
	 * same thing as no password, so this is not decoration: it is what makes
	 * the fallback in confd.h defensible. */
	put_fd(fd, ",\"defaultauth\":");
	put_fd(fd, auth_is_default() ? "true" : "false");
	/* With the default in force the page shows the password form and
	 * nothing else, until a password is saved. On a safe-mode boot the
	 * default stays in force after the save, so the page needs this too
	 * (auth_saved() in http.c). */
	put_fd(fd, ",\"authsaved\":");
	put_fd(fd, auth_saved() ? "true" : "false");
	/* So a password change keeps the name in use. Not under the default
	 * login: a safe-mode boot would tell the saved name to anybody. */
	if (!auth_is_default()) {
		char user[65];

		if (auth_user(user, sizeof(user))) {
			put_fd(fd, ",\"authuser\":\"");
			put_json_cstr(fd, user);
			put_fd(fd, "\"");
		}
	}

	/* The build manifest, as an object. Emitted from the file rather than
	 * parsed into known fields: the build writes key=value lines, and a new
	 * component should appear here without a C change. */
	{
		char man[512];
		long n = read_file(BUILD_MANIFEST, man, sizeof(man));

		put_fd(fd, ",\"build\":{");
		if (n > 0)
			put_kv_members(fd, man);
		put_fd(fd, "}}");
	}
}

/*
 * Whether fwu_starter.sh has a write running. The pid in FWU_STATE is the
 * supervising shell, not the flasher: killing it leaves fwu.sh writing on. What
 * every process of a write shares is the writer lock (fd 9, inherited), so the
 * evidence is: the state says `running <pid>` and that pid is alive, OR the
 * lock is held. The same test the upload and the reboot refuse by, and the
 * status the page polls reports from it, so they cannot disagree.
 */
static int fwu_lock_held(void)
{
	long fd, r;

	/* Opened apart from any holder, so its flock conflicts with theirs; taken
	 * non-blocking and dropped at once. No lock file (an older image): no
	 * evidence either way, and the pid alone has to do. */
	fd = syscall3(__NR_open, (long)FWU_LOCK, O_RDONLY, 0);
	if (fd < 0)
		return 0;
	r = syscall3(__NR_flock, fd, LOCK_EX | LOCK_NB, 0);
	if (r == 0)
		syscall3(__NR_flock, fd, LOCK_UN, 0);
	syscall3(__NR_close, fd, 0, 0);
	return r == -EAGAIN_MIPS;
}

int fwu_running(void)
{
	char st[64];
	unsigned long i = 0, pid = 0;

	if (read_file(FWU_STATE, st, sizeof(st)) > 0 && spre(st, "running ")) {
		for (i = 8; st[i] >= '0' && st[i] <= '9' && i < 8 + 9; i++)
			pid = pid * 10 + (unsigned long)(st[i] - '0');
		/* Signal 0 only tests that the process exists. EPERM would also
		 * mean it does; confd runs as root, so only ESRCH (gone) says no. */
		if (pid && syscall3(__NR_kill, (long)pid, 0, 0) == 0)
			return 1;
	}
	return fwu_lock_held();
}

int nv_set(const char *key, const char *value)
{
	char *argv[5];
	char buf[256];
	long code = -1;

	argv[0] = "nv";
	argv[1] = "setenv";
	argv[2] = (char *)key;
	argv[3] = (char *)value;
	argv[4] = 0;

	/*
	 * The exit code is the whole check here, and this used to test the byte
	 * count instead: `nv setenv` prints nothing on success, and a child that
	 * failed to exec exits 127 printing nothing too. So a missing /bin/nv
	 * answered {"ok":true,"note":"armed"} and the page said the partition
	 * was armed for one boot. sw_tryactive was never written, the reboot
	 * came up on the old image, and the natural conclusion was that the new
	 * image had failed its trial.
	 */
	if (run_to_buf_ex("/bin/nv", argv, buf, sizeof(buf), &code, NV_SET_TIMEOUT_MS) < 0)
		return 0;
	return code == 0;
}

int nv_commit(const char *slot, char *msg, unsigned long cap)
{
	char *argv[4];
	char buf[256];
	long code = -1;
	long got;
	unsigned long i, k = 0;

	argv[0] = "nv";
	argv[1] = "commit";
	argv[2] = (char *)slot;
	argv[3] = 0;

	msg[0] = 0;
	got = run_to_buf_ex("/bin/nv", argv, buf, sizeof(buf), &code, NV_COMMIT_TIMEOUT_MS);
	if (got == -2) {
		str_copy(msg, "nv commit timed out", cap);
		return 0;
	}
	if (got < 0) {
		str_copy(msg, "could not run nv", cap);
		return 0;
	}
	/*
	 * Our nv answers a commit with "nv: commit <slot>: <what happened>" on
	 * every outcome, so that line is what tells a refusal from a nv that
	 * does not know the verb: the stock one prints its usage text and exits
	 * non-zero, which would otherwise read as a refusal on a stick that
	 * cannot do better. Exit 0 alone is success either way.
	 */
	if (code == 0)
		return 1;
	if (!spre(buf, "nv: commit ")) {
		/*
		 * Only the usage text means "no commit verb". Any other
		 * failure (a crash, a bad environment, an empty answer) is a
		 * failed commit, not licence for the caller to write one copy.
		 * The exact stock wording is known only to start with Usage.
		 */
		if (spre(buf, "Usage")) {
			str_copy(msg, "this nv has no commit verb", cap);
			return -1;
		}
		str_copy(msg, "nv commit failed", cap);
		return 0;
	}
	/* The first line, with the "nv: " prefix dropped: it names the reason. */
	for (i = 4; buf[i] && buf[i] != '\n' && k + 1 < cap; i++)
		msg[k++] = buf[i];
	msg[k] = 0;
	return 0;
}

int slot_state_refresh(void)
{
	static char *const argv[] = { "slot-state.sh", 0 };
	char buf[256];
	long code = -1;

	if (run_to_buf_ex(SLOT_STATE_SCRIPT, (char *const *)argv, buf, sizeof(buf), &code,
			  SLOT_STATE_TIMEOUT_MS) < 0)
		return 0;
	return code == 0;
}

/*
 * One U-Boot variable, from `nv <verb> <key>`: getenv for the copy U-Boot
 * uses, fallback for the other one.
 *
 * Only a line that ends in a newline is taken, and a value that does not fit
 * `out` is not taken at all: a value cut after its first digit is not one to
 * decide on. `known`, for fallback, says whether the answer is one to go by
 * (nv_fallback_known); a cut value is not, nor an exit 0 that printed
 * something other than the key: odi-oss nv prints the line of the key, or
 * nothing when the copy does not set it.
 */
static int nv_read(const char *verb, const char *key, char *out, unsigned long cap,
		   int *known)
{
	char *argv[4];
	char buf[1024];
	unsigned long i = 0;
	long code = -1, got;

	argv[0] = "nv";
	argv[1] = (char *)verb;
	argv[2] = (char *)key;
	argv[3] = 0;
	out[0] = 0;
	got = run_to_buf_ex("/bin/nv", argv, buf, sizeof(buf), &code,
			    NV_TIMEOUT_MS);
	if (known)
		*known = nv_fallback_known(got, code, buf, sizeof(buf));
	/* And only from an nv that exited 0: a complete line from one that
	 * then failed is not a value to decide on. For fallback the answer is
	 * the line of the key alone or nothing: a NUL, more lines, or the line
	 * after others is no knowing. */
	if (got <= 0 || code != 0)
		return 0;
	if (known && (unsigned long)got != str_len(buf)) {
		*known = 0;
		return 0;
	}

	while (buf[i]) {
		unsigned long ls = i, le = i, eq, k = 0;

		while (buf[le] && buf[le] != '\n')
			le++;
		eq = ls;
		while (eq < le && buf[eq] != '=')
			eq++;
		if (eq < le && spre(buf + ls, key) && (ls + str_len(key)) == eq) {
			if (buf[le] != '\n' || le - eq > cap ||
			    (known && (ls != 0 || buf[le + 1]))) {
				out[0] = 0;
				if (known)
					*known = 0;
				return 0;
			}
			for (k = 0; eq + 1 + k < le; k++)
				out[k] = buf[eq + 1 + k];
			out[k] = 0;
			return 1;
		}
		i = (buf[le] == '\n') ? le + 1 : le;
	}
	if (known && buf[0])
		*known = 0;
	return 0;
}

/*
 * Read one U-Boot variable.
 *
 * /api/firmware already emits every sw_* for the page, but a route that has to
 * DECIDE on one needs it in C -- and asking the page to send back what it was
 * told would let a caller choose its own answer. `nv getenv <key>`, not the
 * whole environment: a dump longer than the buffer was cut.
 */
int nv_get(const char *key, char *out, unsigned long cap)
{
	return nv_read("getenv", key, out, cap, 0);
}

/*
 * The same variable in the OTHER copy of the redundant environment, the one
 * U-Boot boots by if the winning copy is ever left invalid. Only the odi-oss
 * nv has the verb; one without it prints its usage and exits 1, and an
 * odi-oss nv with no valid second copy says so and exits 1. Both answer 0
 * here: by this answer there is no second copy to go by. -1 for any other
 * answer, which is no knowing: nv did not answer in time, was killed, said
 * that a copy could not be read in full (exit 3), exited 0 with something
 * other than the key, or failed in a way it has no known words for
 * (nv_fallback_known).
 */
int nv_fallback_get(const char *key, char *out, unsigned long cap)
{
	int known, r = nv_read("fallback", key, out, cap, &known);

	return known ? r : -1;
}
