/*
 * The files of the config partition in the settings backup.
 *
 * The two config stores go into the backup as `flash all` prints them
 * (routes.c). Everything else worth keeping on the partition goes before them,
 * as one XML comment per file, base64 inside, so a page that predates it, and
 * anything that reads the flash output, skips it:
 *
 *     <!-- odi-file name=europa.data mode=600 size=1024 sha256=<hex>
 *     <base64, 76 characters a line>
 *     -->
 *
 * and `<!-- odi-end files=N -->` closes them, so a cut one is seen as cut.
 * docs/API.md has the format.
 *
 * Restoring goes the other way one file at a time: the page sends the bytes,
 * and this daemon writes them only for a name in `restorable` below. The name
 * from the request is compared and never used to build a path.
 */

#include "confd.h"
#include "buffers.h"
#include "http.h"
#include "sha256.h"
#include "cfgfiles.h"

#define __NR_statfs     4099
#define __NR_mkdir      4039
#define __NR_getdents64 4219

#define CFG_DIR   SWITCH_DIR
#define KEYS_DIR  "dropbear.d/"
#define NAME_MAX_ 64u

/* A restore of one file has this long to arrive. */
#define CFG_BODY_DEADLINE_MS 10000

/* What confd itself reads of each (routes.c): a longer file would be one its
 * own pages refuse. */
#define KEYS_FILE_MAX   4094u
#define HOSTS_FILE_MAX  1022u
#define IDENT_FILE_MAX  4096u
#define SWITCH_FILE_MAX 16u
/* dropbear ed25519 private key: string "ssh-ed25519", then a string of the
 * 32 secret and 32 public bytes. */
#define HOSTKEY_LEN     83u

unsigned long cfg_reserve_kb = CFG_RESERVE_KB;

enum kind { K_CALIB, K_HOSTKEY, K_KEYS, K_IDENT, K_HOSTS, K_SWITCH };

static const struct restorable {
	const char *name;
	const char *path;
	enum kind kind;
	unsigned long max;
	long mode;
} restorable[] = {
#define ROW(n, k, max, mode) { n, CFG_DIR n, k, max, mode }
	/* The laser calibration files of the stock firmware (odi-oss
	 * diag-bundle.sh, CALIB_FILES). */
	ROW("rtl-3320-backup.bin", K_CALIB, CFG_FILE_MAX, 0600),
	ROW("bosa_calibrate.bin", K_CALIB, CFG_FILE_MAX, 0600),
	ROW("europa.data", K_CALIB, CFG_FILE_MAX, 0600),
	ROW("rtl8290b.data", K_CALIB, CFG_FILE_MAX, 0600),
	ROW("dropbear.d/ed25519", K_HOSTKEY, HOSTKEY_LEN, 0600),
	ROW("dropbear.d/authorized_keys", K_KEYS, KEYS_FILE_MAX, 0600),
	ROW("identity.orig", K_IDENT, IDENT_FILE_MAX, 0600),
	ROW("confd.hosts", K_HOSTS, HOSTS_FILE_MAX, 0644),
	ROW("confd.setup", K_SWITCH, SWITCH_FILE_MAX, 0644),
	ROW("update-check.off", K_SWITCH, SWITCH_FILE_MAX, 0644),
	ROW("login-pon-state.on", K_SWITCH, SWITCH_FILE_MAX, 0644),
#undef ROW
};

/*
 * Files on the partition that a backup leaves out: the two stores (they are in
 * it as text), the identity switch (the odi-switch line), and what a boot
 * writes about itself. A temporary copy, `x.new` or `x.tmp.123`, is left out
 * too, see transient().
 */
static const char *const excluded[] = {
	"lastgood.xml", "lastgood_hs.xml", SWITCH_OMCI_IDENTITY,
	"boot-count", "boot-wdt", "safe-mode", "config-reseeded",
	"odi-reregister", "trial-diag.txt", "breadcrumbs",
	"crash-log.gz", "crash-log.saved",
};

static int has_part(const char *s, const char *part)
{
	for (; *s; s++)
		if (spre(s, part))
			return 1;
	return 0;
}

static int transient(const char *name)
{
	return has_part(name, ".new") || has_part(name, ".tmp");
}

/* A name that may be written into the backup: no byte that ends a comment or
 * a line, and no longer than NAME_MAX_. */
static int plain_name(const char *s)
{
	unsigned long i;

	for (i = 0; s[i]; i++) {
		char c = s[i];

		if (i >= NAME_MAX_)
			return 0;
		if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
		      (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-'))
			return 0;
	}
	return i != 0;
}

static const struct restorable *find(const char *name)
{
	unsigned long i;

	for (i = 0; i < sizeof(restorable) / sizeof(restorable[0]); i++)
		if (seq(name, restorable[i].name))
			return &restorable[i];
	return 0;
}

static void hex_of(const void *p, unsigned long n, char out[2 * SHA256_LEN + 1])
{
	static const char digits[] = "0123456789abcdef";
	unsigned char sum[SHA256_LEN];
	struct sha256 s;
	unsigned long i;

	sha256_init(&s);
	sha256_update(&s, p, n);
	sha256_final(&s, sum);
	for (i = 0; i < SHA256_LEN; i++) {
		out[2 * i] = digits[sum[i] >> 4];
		out[2 * i + 1] = digits[sum[i] & 15];
	}
	out[2 * SHA256_LEN] = 0;
}

static void put_base64(int fd, const unsigned char *p, unsigned long n)
{
	static const char set[] =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	char line[80];
	unsigned long i, o = 0;

	for (i = 0; i < n; i += 3) {
		unsigned long left = n - i;
		unsigned long v = (unsigned long)p[i] << 16;

		if (left > 1)
			v |= (unsigned long)p[i + 1] << 8;
		if (left > 2)
			v |= p[i + 2];
		line[o++] = set[(v >> 18) & 63];
		line[o++] = set[(v >> 12) & 63];
		line[o++] = left > 1 ? set[(v >> 6) & 63] : '=';
		line[o++] = left > 2 ? set[v & 63] : '=';
		if (o >= 76 || left <= 3) {
			line[o++] = '\n';
			write_all(fd, line, o);
			o = 0;
		}
	}
}

struct walk {
	unsigned long files, total;
};

static void skipped(int conn, const char *dir, const char *name, const char *why)
{
	put_fd(conn, "<!-- odi-file-skipped name=");
	put_fd(conn, dir);
	put_fd(conn, name);
	put_fd(conn, " reason=");
	put_fd(conn, why);
	put_fd(conn, " -->\n");
}

static void emit_one(int conn, const char *dir, const char *name, struct walk *w)
{
	char path[128], hex[2 * SHA256_LEN + 1];
	const struct restorable *r;
	unsigned long n = 0, i;
	long got, mode;
	const char *parts[3];
	unsigned long k;

	parts[0] = CFG_DIR;
	parts[1] = dir;
	parts[2] = name;
	for (k = 0; k < 3; k++)
		for (i = 0; parts[k][i] && n + 1 < sizeof(path); i++)
			path[n++] = parts[k][i];
	path[n] = 0;

	if (w->files >= CFG_COUNT_MAX) {
		skipped(conn, dir, name, "count");
		return;
	}
	/* One byte more than is taken, so a longer file is seen as longer. */
	got = read_file(path, filebuf, CFG_FILE_MAX + 2);
	if (got < 0) {
		skipped(conn, dir, name, "unreadable");
		return;
	}
	if ((unsigned long)got > CFG_FILE_MAX ||
	    w->total + (unsigned long)got > CFG_TOTAL_MAX) {
		skipped(conn, dir, name, "size");
		return;
	}
	r = find(path + slen(CFG_DIR));
	mode = r ? r->mode : file_mode(path);
	if (mode < 0)
		mode = 0600;
	hex_of(filebuf, (unsigned long)got, hex);
	w->files++;
	w->total += (unsigned long)got;

	put_fd(conn, "<!-- odi-file name=");
	put_fd(conn, path + slen(CFG_DIR));
	put_fd(conn, " mode=");
	{
		char oct[5];

		oct[0] = (char)('0' + ((mode >> 6) & 7));
		oct[1] = (char)('0' + ((mode >> 3) & 7));
		oct[2] = (char)('0' + (mode & 7));
		oct[3] = 0;
		put_fd(conn, oct);
	}
	put_fd(conn, " size=");
	put_u32_fd(conn, (unsigned long)got);
	put_fd(conn, " sha256=");
	put_fd(conn, hex);
	put_fd(conn, "\n");
	put_base64(conn, (const unsigned char *)filebuf, (unsigned long)got);
	put_fd(conn, "-->\n");
}

/* The files that go in first, so that stray files cannot use up the limits
 * before them: what a restore writes, the password and the odi-oss settings. */
static int wanted(const char *dir, const char *name)
{
	char rel[NAME_MAX_ + 16];
	unsigned long n = 0, i;

	for (i = 0; dir[i] && n + 1 < sizeof(rel); i++)
		rel[n++] = dir[i];
	for (i = 0; name[i] && n + 1 < sizeof(rel); i++)
		rel[n++] = name[i];
	rel[n] = 0;
	return find(rel) || seq(rel, "confd.auth") || seq(rel, "odi.conf");
}

/*
 * The regular files of one directory, `dir` being "" or a subdirectory with
 * its slash. Anything else (a link, a directory) is not followed. Called with
 * first = 1 for the wanted() files and with 0 for all the others.
 */
static void walk_dir(int conn, const char *dir, int first, struct walk *w)
{
	char path[64], ents[1024] __attribute__((aligned(8)));
	unsigned long n = 0, i;
	long fd, got;

	for (i = 0; CFG_DIR[i]; i++)
		path[n++] = CFG_DIR[i];
	for (i = 0; dir[i]; i++)
		path[n++] = dir[i];
	path[n] = 0;
	fd = syscall3(__NR_open, (long)path, O_RDONLY, 0);
	if (fd < 0)
		return;
	while ((got = syscall3(__NR_getdents64, fd, (long)ents, sizeof(ents))) > 0) {
		long at = 0;

		while (at < got) {
			/* struct linux_dirent64: ino, off, reclen, type, name */
			const char *d = ents + at;
			unsigned short reclen = *(const unsigned short *)(const void *)(d + 16);
			unsigned char type = (unsigned char)d[18];
			const char *name = d + 19;
			unsigned long k;
			int out = 0;

			at += reclen;
			if (type != 8)		/* DT_REG */
				continue;
			/* The stock firmware marks a formatted partition with an
			 * empty file named after its kernel version line, far too
			 * long for a backup, and makes it again when it is gone. */
			if (!dir[0] && spre(name, ".cfgfs_ok_"))
				continue;
			if (!plain_name(name)) {
				if (!first)
					skipped(conn, dir, "?", "name");
				continue;
			}
			if (transient(name))
				continue;
			if (!dir[0])
				for (k = 0; k < sizeof(excluded) / sizeof(excluded[0]); k++)
					if (seq(name, excluded[k]))
						out = 1;
			if (!out && wanted(dir, name) == first)
				emit_one(conn, dir, name, w);
		}
	}
	syscall3(__NR_close, fd, 0, 0);
}

void cfgfiles_emit(int conn)
{
	struct walk w = { 0, 0 };

	int first;

	for (first = 1; first >= 0; first--) {
		walk_dir(conn, "", first, &w);
		walk_dir(conn, KEYS_DIR, first, &w);
	}
	put_fd(conn, "<!-- odi-end files=");
	put_u32_fd(conn, w.files);
	put_fd(conn, " -->\n");
}

static void refuse(int conn, const char *status_line, const char *why)
{
	respond(conn, status_line, "application/json", 0);
	put_fd(conn, "{\"ok\":false,\"error\":\"");
	put_fd(conn, why);
	put_fd(conn, "\"}");
}

/* Whether a text file holds a line that starts with `start`. */
static int has_line(const char *text, const char *start)
{
	const char *p = text;

	while (*p) {
		if (spre(p, start))
			return 1;
		while (*p && *p != '\n')
			p++;
		if (*p)
			p++;
	}
	return 0;
}

/* Every entry of a confd.hosts must be a name the page itself would add: a
 * wildcard or an address there would undo the DNS rebinding check. */
static const char *hosts_refusal(const char *text)
{
	const char *p = text;
	unsigned long names = 0, lines = 0;

	while (*p) {
		char name[HOST_NAME_MAX + 2];
		unsigned long n = 0;
		int comment = *p == '#';

		while (*p && *p != '\n' && *p != '\r') {
			char c = *p++;

			if (c >= 'A' && c <= 'Z')
				c = (char)(c - 'A' + 'a');
			if (n + 1 < sizeof(name))
				name[n++] = c;
		}
		name[n] = 0;
		while (*p == '\n' || *p == '\r')
			p++;
		if (n && !comment && host_name_refusal(name))
			return "the file holds an entry that is not a host name";
		/* What /api/hosts lists: beyond either it refuses the file. */
		lines += n != 0;
		names += n && !comment;
		if (names > HOSTS_MAX_NAMES || lines > HOSTS_MAX_LINES)
			return "the file holds more names or lines than the page takes";
	}
	return 0;
}

/* NULL when the bytes are fit to be that file. `p` is NUL-terminated. */
static const char *content_refusal(const struct restorable *r, const char *p,
				   unsigned long n)
{
	static const char magic[] = "\0\0\0\013ssh-ed25519\0\0\0\100";
	unsigned long i;

	if (r->kind == K_SWITCH)
		return 0;
	if (!n)
		return "the file is empty";
	if (r->kind == K_CALIB)
		return 0;
	if (r->kind == K_HOSTKEY) {
		if (n != HOSTKEY_LEN)
			return "not an ed25519 host key";
		for (i = 0; i < sizeof(magic) - 1; i++)
			if (p[i] != magic[i])
				return "not an ed25519 host key";
		return 0;
	}
	if (slen(p) != n)
		return "not a text file";
	if (r->kind == K_IDENT &&
	    !(has_line(p, "image=") &&
	      (has_line(p, "cs GPON_SN=") || has_line(p, "hs GPON_SN="))))
		return "not an identity snapshot";
	if (r->kind == K_HOSTS)
		return hosts_refusal(p);
	return 0;
}

/* Whether the file at `path` holds exactly these bytes. */
static int holds(const char *path, const char *buf, unsigned long len)
{
	char chunk[512];
	unsigned long at = 0, i;
	long fd = syscall3(__NR_open, (long)path, O_RDONLY, 0), n = 0;
	int same = 1;

	if (fd < 0)
		return 0;
	while (same && (n = syscall3(__NR_read, fd, (long)chunk, sizeof(chunk))) > 0) {
		if (at + (unsigned long)n > len)
			same = 0;
		for (i = 0; same && i < (unsigned long)n; i++)
			same = chunk[i] == buf[at + i];
		at += (unsigned long)n;
	}
	syscall3(__NR_close, fd, 0, 0);
	/* n is not 0 after a read error: a folder in the place of an empty file
	 * read as holding it. */
	return same && n == 0 && at == len;
}

/* The temporary name a write uses. */
static void temp_name(const char *path, char tmp[128])
{
	unsigned long n = 0;

	while (path[n] && n + 5 < 128) {
		tmp[n] = path[n];
		n++;
	}
	tmp[n++] = '.'; tmp[n++] = 'n'; tmp[n++] = 'e'; tmp[n++] = 'w'; tmp[n] = 0;
}

/*
 * Write one file so that a power cut leaves the old one or the new one: a
 * temporary name beside it, fsync, read back and compare, rename over.
 */
static int place(const char *path, const char *buf, unsigned long len, long mode)
{
	char tmp[128];
	long fd, w, ok;

	temp_name(path, tmp);
	fd = syscall3(__NR_open, (long)tmp, O_WRONLY | O_CREAT | O_EXCL, mode);
	if (fd < 0)
		return 0;
	w = write_all((int)fd, buf, len);
	ok = w >= 0 && (unsigned long)w == len &&
	     syscall3(__NR_fsync, fd, 0, 0) >= 0 &&
	     syscall3(__NR_chmod, (long)tmp, mode, 0) >= 0;
	syscall3(__NR_close, fd, 0, 0);
	if (ok && holds(tmp, buf, len) &&
	    syscall3(__NR_rename, (long)tmp, (long)path, 0) >= 0)
		return 1;
	syscall3(__NR_unlink, (long)tmp, 0, 0);
	return 0;
}

/* Free space of the config partition in KB, as its filesystem reports it, or
 * 0 when it does not. struct statfs of MIPS o32: type, bsize, frsize, blocks,
 * bfree, files, ffree, bavail, each a long. */
static unsigned long free_kb(void)
{
	unsigned long st[32];

	if (syscall3(__NR_statfs, (long)CFG_DIR, (long)st, 0) < 0)
		return 0;
	return st[1] >= 1024 ? st[7] * (st[1] / 1024) : st[7] / (1024 / (st[1] ? st[1] : 1024));
}

void cfgfiles_restore(int conn, const char *query, const char *body,
		      unsigned long have, unsigned long want)
{
	char name[NAME_MAX_ + 32], sha[2 * SHA256_LEN + 8], confirm[16];
	char now[2 * SHA256_LEN + 1];
	const struct restorable *r;
	const char *why;
	unsigned long i, t0;

	if (refuse_unless_set(conn, 1))
		return;
	if (!form_get(query, "name", name, sizeof(name)) || !(r = find(name))) {
		refuse(conn, "400 Bad Request", "not a file this page restores");
		return;
	}
	if (!form_get(query, "sha256", sha, sizeof(sha)) || slen(sha) != 2 * SHA256_LEN) {
		refuse(conn, "400 Bad Request", "sha256 of the file is required");
		return;
	}
	if (r->kind == K_CALIB &&
	    !(form_get(query, "confirm", confirm, sizeof(confirm)) &&
	      seq(confirm, "calibration"))) {
		refuse(conn, "400 Bad Request", "resend with confirm=calibration");
		return;
	}
	if (want > r->max) {
		refuse(conn, "413 Payload Too Large", "the file is too large for this name");
		return;
	}

	/* The whole file, before anything on flash is touched. */
	if (have > want)
		have = want;
	for (i = 0; i < have; i++)
		filebuf[i] = body[i];
	t0 = mono_ms();
	while (have < want) {
		long left = CFG_BODY_DEADLINE_MS - (long)(mono_ms() - t0), got;

		if (left <= 0 || !wait_readable(conn, left))
			break;
		got = syscall3(__NR_read, conn, (long)(filebuf + have), want - have);
		if (got <= 0)
			break;
		have += (unsigned long)got;
	}
	if (have != want) {
		refuse(conn, "400 Bad Request", "the file did not arrive whole; nothing was written");
		return;
	}
	filebuf[want] = 0;
	hex_of(filebuf, want, now);
	if (!seq(now, sha)) {
		refuse(conn, "400 Bad Request", "the file does not match its sha256; nothing was written");
		return;
	}
	why = content_refusal(r, filebuf, want);
	if (why) {
		refuse(conn, "400 Bad Request", why);
		return;
	}

	/* What a power cut left of an earlier write of this name: it goes first,
	 * so it does not count against the free space. */
	{
		char tmp[128];

		temp_name(r->path, tmp);
		syscall3(__NR_unlink, (long)tmp, 0, 0);
	}
	if (holds(r->path, filebuf, want) && file_mode(r->path) == r->mode) {
		respond(conn, "200 OK", "application/json", 0);
		put_fd(conn, "{\"ok\":true,\"changed\":false}");
		return;
	}
	if (free_kb() < cfg_reserve_kb + (want + 1023) / 1024) {
		refuse(conn, "507 Insufficient Storage",
		       "not enough free space on the config partition; nothing was written");
		return;
	}
	if (r->kind == K_HOSTKEY || r->kind == K_KEYS)
		/* Fails when the directory is already there, which is fine. */
		syscall3(__NR_mkdir, (long)CFG_DIR KEYS_DIR, 0755, 0);
	if (!place(r->path, filebuf, want, r->mode)) {
		refuse(conn, "500 Internal Server Error",
		       "the file could not be written; what was there is unchanged");
		return;
	}
	respond(conn, "200 OK", "application/json", 0);
	put_fd(conn, "{\"ok\":true,\"changed\":true}");
}
